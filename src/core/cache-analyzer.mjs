import fs from "node:fs";
import { createLruCache, getFileStamp } from "./fs-utils.mjs";
import { computeTurnCostUsd, getPricingCacheStamp, resolveModelPricing } from "./pricing.mjs";
import {
  getAnnotationStampForEnv,
  getSummariesDbStampForEnv,
  listChildConversationIds,
  readConversationMeta
} from "./summary-meta.mjs";
import {
  computeContextUsage,
  DEFAULT_TAIL_BYTES,
  extractTokenCounts,
  findTranscriptForConversation,
  forEachTranscriptLine,
  getTranscriptPathForConv,
  isCompactionEntry,
  isMainPlannerEntry,
  parseExplicitStepIndex,
  parseTimestampMs,
  readTranscriptTail,
  resolveModelProfile
} from "./transcript-io.mjs";
import {
  inspectTranscriptReadState,
  isIdleSystemNotice,
  summarizeConversationBrief
} from "./transcript-state.mjs";

export {
  findTranscriptForConversation,
  getTranscriptPathForConv,
  inspectTranscriptReadState,
  isIdleSystemNotice,
  readTranscriptTail,
  resolveModelProfile,
  summarizeConversationBrief
};

const costCache = createLruCache(16);
const analysisCache = createLruCache(12);

function roundUsd(n) {
  const v = Number(n || 0);
  return Number.isFinite(v) && v > 0 ? Number(v.toFixed(4)) : 0;
}

function getCustomPricingKey(config) {
  return config?.modelPricing && Object.keys(config.modelPricing).length > 0
    ? JSON.stringify(config.modelPricing)
    : "";
}

function getCustomWindowsKey(config) {
  return config?.modelWindows && Object.keys(config.modelWindows).length > 0
    ? JSON.stringify(config.modelWindows)
    : "";
}

function computeTtlClock(lastTurn, lastTurnTs, effectiveTtlSec, nowMs = Date.now()) {
  if (!lastTurn || !(lastTurn.totalInput > 0) || !(lastTurnTs > 0)) {
    return { idleSec: 0, ttlRemainingSec: 0, ttlStatus: "cold" };
  }
  const idleSec = Math.max(0, Math.round((nowMs - lastTurnTs) / 1000));
  const ttlRemainingSec = Math.max(0, effectiveTtlSec - idleSec);
  let ttlStatus = "warm";
  if (ttlRemainingSec <= 0) ttlStatus = "expired";
  else if (ttlRemainingSec <= Math.min(60, Math.round(effectiveTtlSec * 0.2))) ttlStatus = "expiring";
  return { idleSec, ttlRemainingSec, ttlStatus };
}

export function computeDisplayHitTone({ hasCacheSample = false, weightedHitRate = 0, weightedPrefixReuseRate = 0, turnCount = 0 } = {}) {
  if (!hasCacheSample || turnCount <= 0) return "muted";
  const effective = Math.max(Number(weightedHitRate || 0), Number(weightedPrefixReuseRate || 0));
  if (effective >= 0.85) return "jade";
  if (effective >= 0.7) return "amber";
  return "muted";
}

export function computeDotTone({ watermark = "normal", turnCount = 0, ttlStatus = "cold" } = {}) {
  if (watermark === "critical") return "critical";
  if (watermark === "warn") return "warn";
  if (turnCount <= 0 || ttlStatus === "expired" || ttlStatus === "cold") return "muted";
  if (ttlStatus === "expiring") return "warn";
  return "";
}

export function createEmptyAnalysis(cfg = {}) {
  const configuredTtl =
    cfg && Number.isFinite(Number(cfg.cacheTtlSec)) && Number(cfg.cacheTtlSec) >= 30
      ? Math.floor(Number(cfg.cacheTtlSec))
      : null;
  return {
    conversationId: "",
    title: "",
    workspacePath: "",
    workspaceName: "",
    isSubagent: false,
    parentConversationId: "",
    forkedFromConversationId: "",
    forkCreatedAtMs: 0,
    model: "waiting",
    modelProfile: { windowTokens: 512000, warnTokens: 256000, criticalTokens: 409600, defaultTtlSec: 900, source: "fallback", estimated: true },
    turnCount: 0,
    compactionCount: 0,
    sessionStartMs: 0,
    latestUserInputAtMs: 0,
    lastTurnAtMs: 0,
    currentContextTokens: 0,
    peakContextTokens: 0,
    usagePct: 0,
    windowExceeded: false,
    windowEstimated: true,
    watermark: "normal",
    hasCacheSample: false,
    weightedHitRate: 0,
    weightedPrefixReuseRate: 0,
    hitTone: "muted",
    dotTone: "muted",
    lastTurnHitRate: 0,
    lastTurnCachedTokens: 0,
    lastTurnUncachedTokens: 0,
    bustCount: 0,
    bustsByCause: {},
    cacheTtlSec: configuredTtl || 900,
    ttlSource: configuredTtl ? "config" : "auto",
    idleSec: 0,
    ttlRemainingSec: 0,
    ttlStatus: "cold",
    contextComposition: { file: 0, terminal: 0, search: 0, dialogue: 0, other: 0 },
    topContextDeltas: [],
    recentTurns: [],
    subagentBreakdown: [],
    cost: {
      spentUsd: 0,
      mainSpentUsd: 0,
      subagentSpentUsd: 0,
      inheritedSpentUsd: 0,
      directSavedUsd: 0,
      reuseSavedUsd: 0,
      savedTotalUsd: 0,
      cacheDiscountUsd: 0,
      hasFallbackPricing: false,
      remoteFetchPending: false,
      modelsUsedCount: 0
    }
  };
}

/**
 * Computes full-session API cost & cache-hit savings across all turns in transcript.jsonl
 * (including turns before /compact checkpoints and mid-session model switches).
 */
export function computeTranscriptCost(
  transcriptPath,
  { config = {}, dataDir = null, env = process.env, allowRemoteFetch = false, forkBoundaryMs = 0 } = {}
) {
  const safeForkBoundaryMs = Number.isFinite(Number(forkBoundaryMs)) && Number(forkBoundaryMs) > 0 ? Math.floor(Number(forkBoundaryMs)) : 0;
  const empty = {
    spentUsd: 0,
    cacheSavedUsd: 0,
    inheritedSpentUsd: 0,
    inheritedCacheSavedUsd: 0,
    inheritedTurnCount: 0,
    turnCount: 0,
    compactionCount: 0,
    firstEntryTsMs: 0,
    latestModel: "",
    latestContextTokens: 0,
    modelsUsed: [],
    timeline: [],
    hasFallbackPricing: false,
    remoteFetchPending: false
  };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return empty;

  let st;
  try {
    st = fs.statSync(transcriptPath);
  } catch {
    return empty;
  }

  const stamp = getPricingCacheStamp(dataDir, env);
  const customKey = getCustomPricingKey(config);
  const cacheKey = `${transcriptPath}|${st.mtimeMs}|${st.size}|${stamp}|${customKey}|${allowRemoteFetch ? 1 : 0}|${safeForkBoundaryMs}`;
  const cached = costCache.get(cacheKey);
  if (cached && !cached.remoteFetchPending) {
    return cached;
  }

  let spentUsd = 0;
  let cacheSavedUsd = 0;
  let inheritedSpentUsd = 0;
  let inheritedCacheSavedUsd = 0;
  let inheritedTurnCount = 0;
  let turnCount = 0;
  let fullCompactionCount = 0;
  let firstEntryTsMs = 0;
  let pendingManualCompact = false;
  let rollingModel = "";
  let latestContextTokens = 0;
  let hasFallbackPricing = false;
  let remoteFetchPending = false;
  let lastStepKey = null;
  let lastStepSpent = 0;
  let lastStepSaved = 0;
  let lastStepWasInherited = false;
  let lastStepPushedTimeline = false;
  const modelsUsed = new Set();
  const timeline = [];
  const localPricingMemo = new Map();

  const resolveCostForEntry = (model) => {
    let resolved = localPricingMemo.get(model);
    if (!resolved) {
      resolved = resolveModelPricing(model, { config, dataDir, env, allowRemoteFetch });
      localPricingMemo.set(model, resolved);
    }
    if (!resolved.known) hasFallbackPricing = true;
    if (resolved.remoteFetchPending) remoteFetchPending = true;
    return resolved;
  };

  const processLine = (line) => {
    if (!line || line[0] !== "{") return;
    if (!firstEntryTsMs && line.includes("created_at")) {
      const m = /"created_at"\s*:\s*"([^"]+)"/.exec(line);
      if (m) {
        const ts = parseTimestampMs(m[1]);
        if (ts > 0) firstEntryTsMs = ts;
      }
    }
    if (!line.includes("PLANNER_RESPONSE") && !line.includes("CHECKPOINT") && !line.includes("/compact")) return;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (isCompactionEntry(e)) {
      const cpTs = parseTimestampMs(e.created_at);
      const cpInherited = Boolean(safeForkBoundaryMs > 0 && cpTs > 0 && cpTs < safeForkBoundaryMs);
      if (e?.type === "USER_INPUT") {
        // Manual /compact command: record once and deduplicate the immediately following CHECKPOINT
        if (!cpInherited) {
          fullCompactionCount += 1;
          if (cpTs > 0) timeline.push({ type: "CP", tsMs: cpTs });
        }
        pendingManualCompact = true;
        return;
      }
      if (pendingManualCompact) {
        pendingManualCompact = false;
      } else if (!cpInherited) {
        fullCompactionCount += 1;
        if (cpTs > 0) timeline.push({ type: "CP", tsMs: cpTs });
      }
      // Antigravity CHECKPOINT entries carry real summarization token usage; include in spend
      const cpCounts = extractTokenCounts(e);
      if (cpCounts.totalInput > 0 || cpCounts.output > 0) {
        const cpModel = String(e.model || rollingModel || "").trim();
        if (cpModel) {
          rollingModel = cpModel;
          if (!cpInherited) modelsUsed.add(cpModel);
        }
        const resolved = resolveCostForEntry(cpModel);
        const { spentUsd: cpSpent, cacheSavedUsd: cpSaved } = computeTurnCostUsd(
          {
            totalInput: cpCounts.totalInput,
            cachedTokens: cpCounts.cached,
            uncachedTokens: cpCounts.uncached,
            outputTokens: cpCounts.output,
            cacheCreate5m: cpCounts.cacheCreate5m,
            cacheCreate1h: cpCounts.cacheCreate1h
          },
          resolved.pricing
        );
        if (cpInherited) {
          inheritedSpentUsd += cpSpent;
          inheritedCacheSavedUsd += cpSaved;
        } else {
          spentUsd += cpSpent;
          cacheSavedUsd += cpSaved;
        }
      }
      return;
    }
    if (e?.type !== "PLANNER_RESPONSE" || !isMainPlannerEntry(e)) return;
    pendingManualCompact = false;
    const counts = extractTokenCounts(e);
    if (counts.totalInput <= 0 && counts.output <= 0) return;

    const stepNum = parseExplicitStepIndex(e.step_index);
    if (stepNum !== null && stepNum === lastStepKey) {
      if (lastStepWasInherited) {
        inheritedSpentUsd -= lastStepSpent;
        inheritedCacheSavedUsd -= lastStepSaved;
        inheritedTurnCount = Math.max(0, inheritedTurnCount - 1);
      } else {
        spentUsd -= lastStepSpent;
        cacheSavedUsd -= lastStepSaved;
        turnCount = Math.max(0, turnCount - 1);
        if (lastStepPushedTimeline && timeline.length > 0 && timeline[timeline.length - 1].type === "TURN") {
          timeline.pop();
        }
      }
    }

    const turnTs = parseTimestampMs(e.created_at);
    const isInherited = Boolean(safeForkBoundaryMs > 0 && turnTs > 0 && turnTs < safeForkBoundaryMs);
    lastStepPushedTimeline = !isInherited && turnTs > 0;
    if (!isInherited && turnTs > 0) timeline.push({ type: "TURN", tsMs: turnTs });

    if (counts.totalInput > 0) latestContextTokens = counts.totalInput;

    const model = String(e.model || rollingModel || "").trim();
    if (model) {
      rollingModel = model;
      if (!isInherited) modelsUsed.add(model);
    }
    const resolved = resolveCostForEntry(model);

    const { spentUsd: tSpent, cacheSavedUsd: tSaved } = computeTurnCostUsd(
      {
        totalInput: counts.totalInput,
        cachedTokens: counts.cached,
        uncachedTokens: counts.uncached,
        outputTokens: counts.output,
        cacheCreate5m: counts.cacheCreate5m,
        cacheCreate1h: counts.cacheCreate1h
      },
      resolved.pricing
    );
    if (isInherited) {
      inheritedSpentUsd += tSpent;
      inheritedCacheSavedUsd += tSaved;
      inheritedTurnCount += 1;
    } else {
      spentUsd += tSpent;
      cacheSavedUsd += tSaved;
      turnCount += 1;
    }
    lastStepKey = stepNum;
    lastStepSpent = tSpent;
    lastStepSaved = tSaved;
    lastStepWasInherited = isInherited;
  };

  try {
    forEachTranscriptLine(transcriptPath, st.size, processLine);
  } catch {
    return empty;
  }

  const res = {
    spentUsd: roundUsd(spentUsd),
    cacheSavedUsd: roundUsd(cacheSavedUsd),
    inheritedSpentUsd: roundUsd(inheritedSpentUsd),
    inheritedCacheSavedUsd: roundUsd(inheritedCacheSavedUsd),
    inheritedTurnCount,
    turnCount,
    compactionCount: fullCompactionCount,
    firstEntryTsMs,
    latestModel: rollingModel,
    latestContextTokens,
    modelsUsed: [...modelsUsed],
    timeline,
    hasFallbackPricing,
    remoteFetchPending
  };

  costCache.set(cacheKey, res);
  return res;
}

const META_ONLY_TOOLS = new Set(["update_focus", "update_steps"]);

function isMetaOnlyTool(toolName = "") {
  const shortName = String(toolName || "")
    .replace(/^mcp_[^_]+_/, "")
    .trim()
    .toLowerCase();
  return META_ONLY_TOOLS.has(shortName);
}

function filterEffectiveTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  const nonMeta = tools.filter((tc) => !isMetaOnlyTool(tc?.name));
  return nonMeta.length > 0 ? nonMeta : tools;
}

function estimateToolArgWeight(tc) {
  const args = tc?.args;
  if (!args || typeof args !== "object") return 0;
  let total = 0;
  for (const v of Object.values(args)) {
    if (typeof v === "string") total += v.length;
    else if (v != null) {
      try {
        total += JSON.stringify(v).length;
      } catch {}
    }
  }
  return total;
}

const CATEGORY_BLOAT_PRIORITY = { file: 3, terminal: 2, search: 1, other: 0 };

function pickPrimaryBloatTool(tools) {
  const candidates = filterEffectiveTools(tools);
  if (candidates.length === 0) return null;
  let best = candidates[0];
  let bestCatScore = CATEGORY_BLOAT_PRIORITY[classifyToolCategory(best?.name)] ?? 0;
  let bestArgWeight = estimateToolArgWeight(best);
  for (let i = 1; i < candidates.length; i++) {
    const tc = candidates[i];
    const catScore = CATEGORY_BLOAT_PRIORITY[classifyToolCategory(tc?.name)] ?? 0;
    const argWeight = estimateToolArgWeight(tc);
    if (catScore > bestCatScore || (catScore === bestCatScore && argWeight > bestArgWeight)) {
      best = tc;
      bestCatScore = catScore;
      bestArgWeight = argWeight;
    }
  }
  return best;
}

function classifyToolCategory(toolName = "") {
  const n = String(toolName || "").toLowerCase();
  if (!n) return "other";
  if (/(?:read_file|view_file|read_slices|write_file|edit_file|replace_file|write_to_file|apply_edits)/.test(n)) {
    return "file";
  }
  if (/(?:run_command|run_checks|manage_task|command_status|send_command_input)/.test(n)) {
    return "terminal";
  }
  if (/(?:batch_search|grep_search|find_by_name|list_dir|search_web|read_url)/.test(n)) {
    return "search";
  }
  return "other";
}

const TRUNCATED_ARG_SUFFIX_RE = /\r?\n?<truncated\b[^>]*>\s*$/;
const PATH_ARG_KEYS = ["Path", "path", "AbsolutePath", "FilePath", "TargetFile"];
const TEXT_ARG_KEYS = ["toolSummary", "CommandLine", "command", "query"];

function countTrailingBackslashes(str) {
  let count = 0;
  for (let i = str.length - 1; i >= 0 && str[i] === "\\"; i--) count += 1;
  return count;
}

function unquoteTranscriptArg(raw, { decodeWhitespaceEscapes = false } = {}) {
  const rawStr = String(raw || "");
  const wasTruncated = TRUNCATED_ARG_SUFFIX_RE.test(rawStr);
  let s = (wasTruncated ? rawStr.replace(TRUNCATED_ARG_SUFFIX_RE, "") : rawStr).trim();
  if (!s) return "";
  if (!wasTruncated && s.length >= 2 && s.startsWith("\"") && s.endsWith("\"")) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === "string") return parsed.trim();
    } catch {}
  }
  if (s.startsWith("\"")) {
    s = s.slice(1);
    if (!wasTruncated && s.endsWith("\"") && countTrailingBackslashes(s.slice(0, -1)) % 2 === 0) {
      s = s.slice(0, -1);
    }
    if (wasTruncated) {
      const cutUnicode = s.match(/(\\+)u[0-9a-fA-F]{0,3}$/);
      if (cutUnicode && cutUnicode[1].length % 2 === 1) {
        s = s.slice(0, s.length - (cutUnicode[0].length - cutUnicode[1].length + 1));
      } else if (countTrailingBackslashes(s) % 2 === 1) {
        s = s.slice(0, -1);
      }
    }
    s = s.replace(/\\(?:u([0-9a-fA-F]{4})|([nrt"\\/]))/g, (m, hex, ch) => {
      if (hex) return String.fromCharCode(parseInt(hex, 16));
      if (ch === "\"") return "\"";
      if (ch === "\\") return "\\";
      if (ch === "/") return "/";
      if (decodeWhitespaceEscapes && (ch === "n" || ch === "r" || ch === "t")) return " ";
      return m;
    });
  }
  return s.trim();
}

function formatToolCallLabel(tc) {
  if (!tc || !tc.name) return "tool";
  const shortName = String(tc.name).replace(/^mcp_[^_]+_/, "");
  const args = tc.args && typeof tc.args === "object" ? tc.args : {};
  for (const key of PATH_ARG_KEYS) {
    if (!args[key]) continue;
    let argText = unquoteTranscriptArg(args[key]);
    if (!argText) continue;
    if (argText.includes("/") || argText.includes("\\")) {
      const parts = argText.split(/[\\/]/).filter(Boolean);
      if (parts.length > 0) {
        const parent = parts.length >= 2 ? parts[parts.length - 2] : "";
        if (parts.length >= 2 && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parent)) {
          argText = parts[parts.length - 1];
        } else {
          argText = parts.slice(-2).join("/");
        }
      }
    }
    if (argText.length > 28) argText = `${argText.slice(0, 27)}…`;
    if (argText) return `${shortName}(${argText})`;
  }
  for (const key of TEXT_ARG_KEYS) {
    if (!args[key]) continue;
    let argText = unquoteTranscriptArg(args[key], { decodeWhitespaceEscapes: true })
      .replace(/\s+/g, " ")
      .trim();
    if (!argText) continue;
    if (argText.length > 28) argText = `${argText.slice(0, 27)}…`;
    return `${shortName}(${argText})`;
  }
  return shortName;
}

const AUTO_TTL_MAX_SEC = 3600;
const IMPLICIT_TTL_MIN_GAP_SEC = 240;

function estimateAutoTtl(turns, defaultTtlSec) {
  let maxWarmGap = 0;
  let minExpiredGap = Infinity;
  for (const t of turns) {
    if (!Number.isFinite(t.gapSec) || t.gapSec <= 0) continue;
    const reuseOk = Number.isFinite(t.prefixReuseRate) && t.prefixReuseRate >= 0.9;
    if (!t.isBust && (t.hitRate >= 0.8 || reuseOk) && t.gapSec > maxWarmGap) {
      maxWarmGap = t.gapSec;
    }
  }
  for (const t of turns) {
    if (!Number.isFinite(t.gapSec) || t.gapSec <= 0 || !t.isBust) continue;
    // Also recognize implicit cache eviction occurring before defaultTtlSec when the turn
    // suffered a total cache wipe (cr === 0) after an idle gap >= 4 min that exceeds every
    // observed warm gap in the session (never masks short-gap or partial-prefix corruption).
    const isImplicitEarlyExpiry =
      t.bustCause === "prefix_change" &&
      t.cachedTokens === 0 &&
      t.gapSec >= IMPLICIT_TTL_MIN_GAP_SEC &&
      t.gapSec > maxWarmGap;
    if ((t.bustCause === "ttl_expired" || isImplicitEarlyExpiry) && t.gapSec < minExpiredGap) {
      minExpiredGap = t.gapSec;
    }
  }
  if (Number.isFinite(minExpiredGap) && minExpiredGap >= 120) {
    // Overnight / very long idle expirations (> AUTO_TTL_MAX_SEC) only prove eventual expiry;
    // never let them drag the midpoint above the cap or wildly above observed warm gaps.
    if (minExpiredGap > AUTO_TTL_MAX_SEC) {
      return Math.min(AUTO_TTL_MAX_SEC, maxWarmGap > defaultTtlSec ? Math.round(maxWarmGap * 1.15) : defaultTtlSec);
    }
    if (maxWarmGap > 0 && maxWarmGap < minExpiredGap) {
      const upper = Math.min(minExpiredGap, Math.max(defaultTtlSec, Math.round(maxWarmGap * 1.5)));
      return Math.min(AUTO_TTL_MAX_SEC, Math.min(minExpiredGap - 1, Math.round((maxWarmGap + upper) / 2)));
    }
    return Math.min(AUTO_TTL_MAX_SEC, Math.min(minExpiredGap - 1, Math.max(180, Math.round(minExpiredGap * 0.85))));
  }
  if (maxWarmGap > defaultTtlSec) {
    return Math.min(AUTO_TTL_MAX_SEC, Math.round(maxWarmGap * 1.15));
  }
  return defaultTtlSec;
}

export function analyzeTranscriptCache(
  transcriptPath,
  { config = {}, conversationId = "", dataDir = null, env = process.env, includeSubagents = true, allowRemoteFetch = false } = {}
) {
  const fileStamp = getFileStamp(transcriptPath);
  const configuredTtl =
    config && Number.isFinite(Number(config.cacheTtlSec)) && Number(config.cacheTtlSec) >= 30
      ? Math.floor(Number(config.cacheTtlSec))
      : null;
  const pricingStamp = getPricingCacheStamp(dataDir, env);
  const customPricingKey = getCustomPricingKey(config);
  const customWindowsKey = getCustomWindowsKey(config);
  const summariesStamp = conversationId ? getSummariesDbStampForEnv(env) : "";
  const annStamp = conversationId ? getAnnotationStampForEnv(conversationId, env) : "";
  const childIds = includeSubagents && conversationId ? listChildConversationIds(conversationId, { env }) : [];
  let childStampKey = "";
  if (childIds.length > 0) {
    const parts = [];
    for (const cid of childIds) {
      const cp = getTranscriptPathForConv(cid, env);
      const cst = getFileStamp(cp);
      if (cst) parts.push(`${cid}:${cst}`);
    }
    childStampKey = parts.join(",");
  }

  const analysisKey = fileStamp
    ? `${transcriptPath}|${fileStamp}|${conversationId}|${includeSubagents ? 1 : 0}|${allowRemoteFetch ? 1 : 0}|${configuredTtl ?? ""}|${pricingStamp}|${customPricingKey}|${customWindowsKey}|${summariesStamp}|${annStamp}|${childStampKey}`
    : "";
  if (analysisKey) {
    const cached = analysisCache.get(analysisKey);
    if (cached) {
      const clock = computeTtlClock(
        cached.turnCount > 0 && cached.currentContextTokens > 0 ? { totalInput: cached.currentContextTokens } : null,
        cached.lastTurnAtMs,
        cached.cacheTtlSec
      );
      const dotTone = computeDotTone({
        watermark: cached.watermark,
        turnCount: cached.turnCount,
        ttlStatus: clock.ttlStatus
      });
      return { ...cached, ...clock, dotTone };
    }
  }

  const { entries, mtimeMs } = readTranscriptTail(transcriptPath, DEFAULT_TAIL_BYTES);
  const meta = conversationId ? readConversationMeta(conversationId, { env, dataDir, transcriptPath }) : null;
  const forkedFromConversationId = meta?.forkedFromConversationId || "";
  const forkCreatedAtMs = forkedFromConversationId && Number(meta?.createdAtMs || 0) > 0 ? Number(meta.createdAtMs) : 0;

  let compactionCount = 0;
  let lastCheckpointIdx = -1;
  let sessionStartMs = 0;
  let latestUserInputAtMs = 0;
  let fallbackModel = "";

  let sawManualCompact = false;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const ts = parseTimestampMs(e?.created_at);
    if (!sessionStartMs && ts > 0) sessionStartMs = ts;
    if (e?.type === "PLANNER_RESPONSE" && isMainPlannerEntry(e) && e?.model) {
      fallbackModel = String(e.model);
    }
    if (e?.type === "USER_INPUT" && e?.source !== "SYSTEM" && ts > latestUserInputAtMs) {
      latestUserInputAtMs = ts;
    }
    if (isCompactionEntry(e)) {
      if (e?.type === "USER_INPUT") {
        compactionCount += 1;
        sawManualCompact = true;
      } else if (sawManualCompact) {
        sawManualCompact = false;
      } else {
        compactionCount += 1;
      }
      lastCheckpointIdx = i;
    } else if (e?.type === "PLANNER_RESPONSE") {
      sawManualCompact = false;
    }
  }

  const allTurns = [];
  const activeTurns = [];
  let peakContextTokens = 0;
  let latestModel = fallbackModel;
  let prevTurn = null;
  let prevActiveTurn = null;
  let pendingActiveTools = [];
  let sawCheckpointSincePrevTurn = false;
  const categoryChars = { file: 0, terminal: 0, search: 0, dialogue: 0, other: 0 };
  const deltaSamples = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const type = String(e?.type || "");
    const ts = parseTimestampMs(e?.created_at);
    const inActiveWindow = i > lastCheckpointIdx;

    if (isCompactionEntry(e)) {
      sawCheckpointSincePrevTurn = true;
      continue;
    }

    if (inActiveWindow) {
      if (type === "USER_INPUT") {
        categoryChars.dialogue += String(e.content || "").length;
        continue;
      }

      if (type === "GENERIC" || type === "TOOL_RESPONSE" || type === "TOOL_RESULT") {
        const len = String(e.content || "").length;
        const effectiveTools = filterEffectiveTools(pendingActiveTools);
        if (effectiveTools.length > 0) {
          const share = len / effectiveTools.length;
          for (const tc of effectiveTools) {
            categoryChars[classifyToolCategory(tc.name)] += share;
          }
        } else {
          categoryChars.other += len;
        }
        continue;
      }

      if (type === "SYSTEM_MESSAGE") {
        categoryChars.other += String(e.content || "").length;
        continue;
      }
    }

    if (type === "PLANNER_RESPONSE" && isMainPlannerEntry(e)) {
      const counts = extractTokenCounts(e);
      if (counts.totalInput <= 0) continue;

      const explicitStep = parseExplicitStepIndex(e.step_index);
      const stepIdx = explicitStep !== null ? explicitStep : allTurns.length + 1;
      if (prevTurn && explicitStep !== null && prevTurn.stepIndex === stepIdx) {
        const popped = allTurns.pop();
        if (popped?.afterCompaction) sawCheckpointSincePrevTurn = true;
        if (inActiveWindow && activeTurns.length > 0 && activeTurns[activeTurns.length - 1].stepIndex === stepIdx) {
          activeTurns.pop();
          prevActiveTurn = activeTurns[activeTurns.length - 1] || null;
        }
        prevTurn = allTurns[allTurns.length - 1] || null;
      }

      const model = String(e.model || latestModel || "");
      if (inActiveWindow && model) latestModel = model;
      if (inActiveWindow && counts.totalInput > peakContextTokens) peakContextTokens = counts.totalInput;
      if (inActiveWindow) {
        categoryChars.dialogue += String(e.thinking || "").length + String(e.content || "").length;
      }

      const hitRate = counts.totalInput > 0 ? counts.cached / counts.totalInput : 0;
      const gapSec = prevTurn && ts > 0 && prevTurn.tsMs > 0 ? Math.max(0, Math.round((ts - prevTurn.tsMs) / 1000)) : 0;
      const afterCompaction = sawCheckpointSincePrevTurn;
      sawCheckpointSincePrevTurn = false;
      const isInheritedTurn = Boolean(forkCreatedAtMs > 0 && ts > 0 && ts < forkCreatedAtMs);
      const isFirstPostForkTurn = Boolean(forkCreatedAtMs > 0 && !isInheritedTurn && prevTurn?.isInherited);
      const isColdStart =
        (allTurns.length === 0 && counts.cached === 0) ||
        (afterCompaction && (counts.cached === 0 || hitRate < 0.7)) ||
        (isFirstPostForkTurn && (counts.cached === 0 || hitRate < 0.7));

      if (inActiveWindow && prevActiveTurn) {
        const growth = counts.totalInput - prevActiveTurn.totalInput;
        if (growth > 500 && pendingActiveTools.length > 0) {
          const primaryTool = pickPrimaryBloatTool(pendingActiveTools) || pendingActiveTools[0];
          const primary = formatToolCallLabel(primaryTool);
          const effectiveCount = filterEffectiveTools(pendingActiveTools).length;
          const suffix = effectiveCount > 1 ? ` +${effectiveCount - 1}` : "";
          const forkPrefix = isInheritedTurn ? "[fork] " : "";
          deltaSamples.push({
            label: `${forkPrefix}${primary}${suffix}`,
            category: classifyToolCategory(primaryTool?.name),
            deltaTokens: growth,
            stepIndex: stepIdx,
            inherited: isInheritedTurn
          });
        }
      }

      const effectiveCallTools = Array.isArray(e.tool_calls) ? filterEffectiveTools(e.tool_calls) : [];
      const summaryTool = pickPrimaryBloatTool(e.tool_calls);

      const turn = {
        stepIndex: stepIdx,
        tsMs: ts,
        model,
        totalInput: counts.totalInput,
        cachedTokens: counts.cached,
        uncachedTokens: counts.uncached,
        outputTokens: counts.output,
        hitRate: Number(hitRate.toFixed(4)),
        prefixReuseRate: Number(hitRate.toFixed(4)),
        gapSec,
        isBust: false,
        bustCause: null,
        isColdStart,
        afterCompaction,
        inActiveWindow,
        isInherited: isInheritedTurn,
        toolSummary: summaryTool
          ? formatToolCallLabel(summaryTool) + (effectiveCallTools.length > 1 ? ` +${effectiveCallTools.length - 1}` : "")
          : ""
      };
      allTurns.push(turn);
      prevTurn = turn;
      if (inActiveWindow) {
        activeTurns.push(turn);
        prevActiveTurn = turn;
        pendingActiveTools = Array.isArray(e.tool_calls) ? e.tool_calls : [];
      }
    }
  }

  const profile = resolveModelProfile(latestModel, { config, env });
  const initialTtl = configuredTtl || profile.defaultTtlSec;
  const matchesTurnPrefix = (cached, targetTotal) =>
    targetTotal >= 4000 &&
    cached >= 4000 &&
    Math.abs(cached - targetTotal) <= Math.max(32, Math.round(targetTotal * 0.001));

  const classifyBusts = (ttlSec) => {
    for (let i = 0; i < allTurns.length; i++) {
      const t = allTurns[i];
      const prev = i > 0 ? allTurns[i - 1] : null;
      t.isBust = false;
      t.bustCause = null;
      t.prefixReuseRate = Number((t.hitRate || 0).toFixed(4));
      if (!prev || t.isColdStart || t.afterCompaction) continue;
      const prefixReuseRate =
        prev.totalInput > 0 ? Math.min(1, t.cachedTokens / prev.totalInput) : t.hitRate;
      t.prefixReuseRate = Number(prefixReuseRate.toFixed(4));
      const lostCached = Math.max(0, prev.totalInput - t.cachedTokens);
      if (prev.totalInput >= 4000 && t.hitRate < 0.7 && prefixReuseRate < 0.7 && lostCached >= 4000) {
        t.isBust = true;
        if (prev.model && t.model && prev.model !== t.model) {
          t.bustCause = "model_switch";
        } else if (t.gapSec > ttlSec) {
          t.bustCause = "ttl_expired";
        } else if (t.totalInput < prev.totalInput * 0.72) {
          t.bustCause = "context_reset";
        } else {
          t.bustCause = "prefix_change";
        }
      }
    }

    // Reclassify `prefix_change` -> `upstream_miss` ONLY with falsifiable replica-drift evidence:
    // either this bust turn itself hits a stale pre-previous turn's totalInput, or a later turn
    // in the same unbroken segment hits a pre-bust turn's totalInput, proving the prefix stayed intact.
    let segStart = 0;
    for (let i = 0; i < allTurns.length; i++) {
      const t = allTurns[i];
      const prev = i > 0 ? allTurns[i - 1] : null;
      if (i === 0 || t.isColdStart || t.afterCompaction || (prev?.model && t.model && prev.model !== t.model)) {
        segStart = i;
      }
      if (!t.isBust || t.bustCause !== "prefix_change" || i <= segStart) continue;

      let provenUpstream = false;
      if (t.cachedTokens >= 4000 && !matchesTurnPrefix(t.cachedTokens, allTurns[i - 1].totalInput)) {
        for (let m = segStart; m <= i - 2; m++) {
          if (matchesTurnPrefix(t.cachedTokens, allTurns[m].totalInput)) {
            provenUpstream = true;
            break;
          }
        }
      }
      if (!provenUpstream) {
        for (let j = i + 1; j < allTurns.length; j++) {
          const later = allTurns[j];
          if (later.isColdStart || later.afterCompaction || (t.model && later.model && later.model !== t.model)) {
            break;
          }
          if (later.cachedTokens < 4000) continue;
          if (matchesTurnPrefix(later.cachedTokens, allTurns[j - 1].totalInput)) continue;
          for (let m = segStart; m < i; m++) {
            const pre = allTurns[m];
            if (
              pre.totalInput < t.totalInput - 32 &&
              pre.totalInput > t.cachedTokens + 32 &&
              matchesTurnPrefix(later.cachedTokens, pre.totalInput)
            ) {
              provenUpstream = true;
              break;
            }
          }
          if (provenUpstream) break;
        }
      }
      if (provenUpstream) {
        t.bustCause = "upstream_miss";
      }
    }
  };

  classifyBusts(initialTtl);
  const effectiveTtlSec = configuredTtl || estimateAutoTtl(allTurns, profile.defaultTtlSec);
  if (effectiveTtlSec !== initialTtl) {
    classifyBusts(effectiveTtlSec);
  }

  const postForkAllTurns = forkCreatedAtMs > 0 ? allTurns.filter((t) => !t.isInherited) : allTurns;
  const spectrumSourceTurns = forkCreatedAtMs > 0 ? postForkAllTurns : allTurns;
  const visibleSpectrumTurns = spectrumSourceTurns.slice(-20);
  const bustsByCause = { ttl_expired: 0, prefix_change: 0, upstream_miss: 0, model_switch: 0, context_reset: 0 };
  let bustCount = 0;
  for (const t of visibleSpectrumTurns) {
    if (t.isBust) {
      bustCount += 1;
      if (t.bustCause) bustsByCause[t.bustCause] = (bustsByCause[t.bustCause] || 0) + 1;
    }
  }

  const lastTurn = activeTurns[activeTurns.length - 1] || null;
  const currentContextTokens = lastTurn ? lastTurn.totalInput : 0;
  const { usagePct, windowExceeded, windowEstimated } = computeContextUsage(currentContextTokens, profile);

  let watermark = "normal";
  if (currentContextTokens >= profile.criticalTokens) watermark = "critical";
  else if (currentContextTokens >= profile.warnTokens) watermark = "warn";

  // Weighted hit rate & prefix reuse rate:
  // - Non-forked sessions exclude turn 0 (initial cold start) when multiple turns exist.
  // - Forked sessions scope turns/metrics strictly to post-fork turns; a first post-fork turn
  //   is included in rateTurns only when it actually hits warm cache (not a cold start).
  const postForkActiveTurns = forkCreatedAtMs > 0 ? activeTurns.filter((t) => !t.isInherited) : activeTurns;
  const metricTurns = forkCreatedAtMs > 0 ? postForkActiveTurns : activeTurns;
  const hasInheritedActive = forkCreatedAtMs > 0 && activeTurns.some((t) => t.isInherited);
  const firstPostForkWarm = hasInheritedActive && metricTurns.length > 0 && !metricTurns[0].isColdStart;
  const hasCacheSample = firstPostForkWarm
    ? true
    : metricTurns.length > 1 || (metricTurns.length === 1 && metricTurns[0].cachedTokens > 0 && !metricTurns[0].isColdStart);
  let sumCached = 0;
  let sumTotal = 0;
  let sumReuseWeighted = 0;
  let sumReuseDenom = 0;
  const rateTurns = firstPostForkWarm
    ? metricTurns
    : metricTurns.length > 1
      ? metricTurns.slice(1)
      : hasCacheSample
        ? metricTurns
        : [];
  for (let i = 0; i < rateTurns.length; i++) {
    const t = rateTurns[i];
    sumCached += t.cachedTokens;
    sumTotal += t.totalInput;
    const w = t.totalInput > 0 ? t.totalInput : 1;
    sumReuseWeighted += (t.prefixReuseRate ?? t.hitRate) * w;
    sumReuseDenom += w;
  }
  const weightedHitRate = sumTotal > 0 ? Number((sumCached / sumTotal).toFixed(4)) : 0;
  const weightedPrefixReuseRate = sumReuseDenom > 0 ? Number((sumReuseWeighted / sumReuseDenom).toFixed(4)) : weightedHitRate;
  const lastMetricTurn = metricTurns[metricTurns.length - 1] || null;
  const lastTurnHitRate = lastMetricTurn ? lastMetricTurn.hitRate : 0;

  const lastTurnTs = lastMetricTurn ? lastMetricTurn.tsMs || mtimeMs || 0 : 0;
  const { idleSec, ttlRemainingSec, ttlStatus } = computeTtlClock(lastMetricTurn, lastTurnTs, effectiveTtlSec);
  const effectiveTurnCount = metricTurns.length;
  const hitTone = computeDisplayHitTone({
    hasCacheSample,
    weightedHitRate,
    weightedPrefixReuseRate,
    turnCount: effectiveTurnCount
  });
  const dotTone = computeDotTone({ watermark, turnCount: effectiveTurnCount, ttlStatus });

  const totalChars = Object.values(categoryChars).reduce((a, b) => a + b, 0);
  const contextComposition = {
    file: totalChars > 0 ? Math.round((categoryChars.file / totalChars) * 100) : 0,
    terminal: totalChars > 0 ? Math.round((categoryChars.terminal / totalChars) * 100) : 0,
    search: totalChars > 0 ? Math.round((categoryChars.search / totalChars) * 100) : 0,
    dialogue: totalChars > 0 ? Math.round((categoryChars.dialogue / totalChars) * 100) : 0,
    other: 0
  };
  if (totalChars > 0) {
    const sum4 = contextComposition.file + contextComposition.terminal + contextComposition.search + contextComposition.dialogue;
    contextComposition.other = Math.max(0, 100 - sum4);
  }

  const topContextDeltas = deltaSamples
    .sort((a, b) => b.deltaTokens - a.deltaTokens)
    .slice(0, 3);

  const recentTurns = visibleSpectrumTurns.map((t) => ({
    stepIndex: t.stepIndex,
    tsMs: t.tsMs,
    model: t.model,
    totalInput: t.totalInput,
    cachedTokens: t.cachedTokens,
    uncachedTokens: t.uncachedTokens,
    hitRate: t.hitRate,
    prefixReuseRate: t.prefixReuseRate,
    gapSec: t.gapSec,
    isBust: t.isBust,
    bustCause: t.bustCause,
    isColdStart: Boolean(t.isColdStart),
    afterCompaction: Boolean(t.afterCompaction),
    toolSummary: t.toolSummary
  }));

  const mainCost = computeTranscriptCost(transcriptPath, {
    config,
    dataDir,
    env,
    allowRemoteFetch,
    forkBoundaryMs: forkCreatedAtMs
  });
  let subagentSpentUsd = 0;
  let subagentCacheSavedUsd = 0;
  let hasFallbackPricing = mainCost.hasFallbackPricing;
  let remoteFetchPending = mainCost.remoteFetchPending;
  const modelsUsed = new Set(mainCost.modelsUsed);

  const subagentBreakdown = [];
  const childTimelines = {};
  if (childIds.length > 0) {
    for (const cid of childIds) {
      const childPath = getTranscriptPathForConv(cid, env);
      if (!childPath || !fs.existsSync(childPath)) continue;
      const childCost = computeTranscriptCost(childPath, { config, dataDir, env, allowRemoteFetch });
      childTimelines[cid] = childCost.timeline;
      subagentSpentUsd += childCost.spentUsd;
      subagentCacheSavedUsd += childCost.cacheSavedUsd;
      if (childCost.hasFallbackPricing) hasFallbackPricing = true;
      if (childCost.remoteFetchPending) remoteFetchPending = true;
      for (const m of childCost.modelsUsed) modelsUsed.add(m);

      if (subagentBreakdown.length < 8) {
        const childMeta = readConversationMeta(cid, { env, transcriptPath: childPath });
        subagentBreakdown.push({
          conversationId: cid,
          title: childMeta.title || cid.slice(0, 8),
          latestContextTokens: childCost.latestContextTokens,
          spentUsd: childCost.spentUsd,
          status: childMeta.status || ""
        });
      }
    }
  }

  const totalSpentUsd = roundUsd(mainCost.spentUsd + subagentSpentUsd);
  const totalCacheSavedUsd = roundUsd(mainCost.cacheSavedUsd + subagentCacheSavedUsd);

  const result = {
    conversationId: conversationId || "",
    title: meta?.title || "",
    workspacePath: meta?.workspacePath || "",
    workspaceName: meta?.workspaceName || "",
    isSubagent: Boolean(meta?.isSubagent),
    parentConversationId: meta?.parentConversationId || "",
    forkedFromConversationId,
    forkCreatedAtMs,
    model: latestModel || mainCost.latestModel || "unknown",
    modelProfile: profile,
    turnCount: effectiveTurnCount,
    compactionCount: forkCreatedAtMs > 0 ? Number(mainCost.compactionCount || 0) : Math.max(compactionCount, Number(mainCost.compactionCount || 0)),
    sessionStartMs: forkCreatedAtMs || mainCost.firstEntryTsMs || sessionStartMs,
    latestUserInputAtMs: Math.max(latestUserInputAtMs, Number(meta?.lastUserInputAtMs || 0)),
    lastTurnAtMs: lastTurnTs,
    currentContextTokens,
    peakContextTokens,
    usagePct,
    windowExceeded,
    windowEstimated,
    watermark,
    hasCacheSample,
    weightedHitRate,
    weightedPrefixReuseRate,
    hitTone,
    dotTone,
    lastTurnHitRate,
    lastTurnCachedTokens: lastMetricTurn ? lastMetricTurn.cachedTokens : 0,
    lastTurnUncachedTokens: lastMetricTurn ? lastMetricTurn.uncachedTokens : 0,
    bustCount,
    bustsByCause,
    cacheTtlSec: effectiveTtlSec,
    ttlSource: configuredTtl ? "config" : "auto",
    idleSec,
    ttlRemainingSec,
    ttlStatus,
    contextComposition,
    topContextDeltas,
    recentTurns,
    subagentBreakdown,
    cost: {
      spentUsd: totalSpentUsd,
      mainSpentUsd: mainCost.spentUsd,
      subagentSpentUsd: roundUsd(subagentSpentUsd),
      inheritedSpentUsd: roundUsd(mainCost.inheritedSpentUsd || 0),
      cacheDiscountUsd: totalCacheSavedUsd,
      hasFallbackPricing,
      remoteFetchPending,
      modelsUsedCount: modelsUsed.size
    },
    _costTimeline: mainCost.timeline,
    _childTimelines: childTimelines,
    _childIds: childIds
  };

  if (analysisKey && !remoteFetchPending && !meta?.hadDbError) {
    analysisCache.set(analysisKey, result);
  }
  return result;
}
