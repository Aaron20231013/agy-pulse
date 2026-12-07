import fs from "node:fs";
import path from "node:path";
import { computeTurnCostUsd, getPricingCacheStamp, resolveModelPricing } from "./pricing.mjs";
import {
  getSummariesDbStampForEnv,
  listChildConversationIds,
  readConversationMeta,
  resolveAntigravityRoot
} from "./summary-meta.mjs";

const DEFAULT_TAIL_BYTES = 1536 * 1024;
const INSPECT_TAIL_BYTES = 384 * 1024;
const MAX_FULL_COST_BYTES = 64 * 1024 * 1024;
const COST_CHUNK_BYTES = 256 * 1024;
const COST_CACHE_MAX = 16;
const BRIEF_CACHE_MAX = 24;
const ANALYSIS_CACHE_MAX = 12;
const costCache = new Map();
const briefCache = new Map();
const analysisCache = new Map();

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxSize) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, value);
}

function computeTtlClock(lastTurn, lastTurnTs, effectiveTtlSec, nowMs = Date.now()) {
  const idleSec = lastTurnTs > 0 ? Math.max(0, Math.round((nowMs - lastTurnTs) / 1000)) : 0;
  const ttlRemainingSec = Math.max(0, effectiveTtlSec - idleSec);
  let ttlStatus = "cold";
  if (lastTurn && lastTurn.totalInput > 0) {
    if (ttlRemainingSec <= 0) ttlStatus = "expired";
    else if (ttlRemainingSec <= Math.min(60, Math.round(effectiveTtlSec * 0.2))) ttlStatus = "expiring";
    else ttlStatus = "warm";
  }
  return { idleSec, ttlRemainingSec, ttlStatus };
}

function roundUsd(n) {
  const v = Number(n || 0);
  return Number.isFinite(v) && v > 0 ? Number(v.toFixed(4)) : 0;
}

export function resolveModelProfile(modelName = "") {
  const m = String(modelName || "").trim().toLowerCase();
  if (!m) {
    return {
      model: "unknown",
      windowTokens: 200000,
      warnTokens: 120000,
      criticalTokens: 160000,
      defaultTtlSec: 900
    };
  }
  if (/gemini-4|neon/.test(m)) {
    return {
      model: modelName,
      windowTokens: 512000,
      warnTokens: 256000,
      criticalTokens: 409600,
      defaultTtlSec: 900
    };
  }
  if (/gemini-2\.5|gemini-3/.test(m)) {
    return {
      model: modelName,
      windowTokens: 1000000,
      warnTokens: 250000,
      criticalTokens: 500000,
      defaultTtlSec: 900
    };
  }
  if (/claude/.test(m)) {
    const is1m = /1m|sonnet-4/.test(m) && /1m/.test(m);
    const win = is1m ? 1000000 : 200000;
    return {
      model: modelName,
      windowTokens: win,
      warnTokens: Math.round(win * 0.6),
      criticalTokens: Math.round(win * 0.8),
      defaultTtlSec: 900
    };
  }
  return {
    model: modelName,
    windowTokens: 200000,
    warnTokens: 120000,
    criticalTokens: 160000,
    defaultTtlSec: 900
  };
}

export function getTranscriptPathForConv(convId, env = process.env) {
  const id = String(convId || "").trim();
  if (!id) return "";
  const root = resolveAntigravityRoot(env);
  return path.join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
}

export function findTranscriptForConversation(convId = "", { exactOnly = false, env = process.env } = {}) {
  const root = resolveAntigravityRoot(env);
  const brainDir = path.join(root, "brain");

  if (convId && typeof convId === "string" && convId.trim()) {
    const exact = getTranscriptPathForConv(convId.trim(), env);
    if (fs.existsSync(exact)) {
      return { conversationId: convId.trim(), transcriptPath: exact };
    }
    if (exactOnly) return null;
  } else if (exactOnly) {
    return null;
  }

  if (!fs.existsSync(brainDir)) return null;
  let best = null;
  try {
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const tPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = fs.statSync(tPath);
        if (!best || st.mtimeMs > best.mtimeMs) {
          best = { conversationId: ent.name, transcriptPath: tPath, mtimeMs: st.mtimeMs };
        }
      } catch {}
    }
  } catch {}
  return best ? { conversationId: best.conversationId, transcriptPath: best.transcriptPath } : null;
}

export function readTranscriptTail(transcriptPath, maxBytes = DEFAULT_TAIL_BYTES) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { entries: [], fileSize: 0, mtimeMs: 0, partial: false };
  }
  const st = fs.statSync(transcriptPath);
  const start = Math.max(0, st.size - maxBytes);
  const length = st.size - start;
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(transcriptPath, "r");
  try {
    fs.readSync(fd, buf, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  let text = buf.toString("utf8");
  const partial = start > 0;
  if (partial) {
    const firstNl = text.indexOf("\n");
    text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || line[0] !== "{") continue;
    try {
      entries.push(JSON.parse(line));
    } catch {}
  }
  return { entries, fileSize: st.size, mtimeMs: st.mtimeMs, partial };
}

function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function extractTokenCounts(entry) {
  const u = entry?.usage || entry?.usageMetadata || entry;
  const cached = Number(
    u?.cache_read_tokens ?? u?.cached_tokens ?? u?.cachedContentTokenCount ?? 0
  );
  const safeCached = Number.isFinite(cached) && cached >= 0 ? cached : 0;

  let safeUncached = 0;
  if (u?.input_tokens !== undefined) {
    // Antigravity / Anthropic transcript format: input_tokens is uncached input
    const raw = Number(u.input_tokens);
    safeUncached = Number.isFinite(raw) && raw >= 0 ? raw : 0;
  } else {
    // OpenAI / Gemini usageMetadata: prompt_tokens / promptTokenCount already includes cached tokens
    const rawTotal = Number(u?.prompt_tokens ?? u?.promptTokenCount ?? 0);
    const safeTotal = Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : 0;
    safeUncached = Math.max(0, safeTotal - safeCached);
  }

  const output = Number(
    u?.output_tokens ?? u?.completion_tokens ?? u?.candidatesTokenCount ?? 0
  );
  const safeOutput = Number.isFinite(output) && output >= 0 ? output : 0;
  return {
    uncached: safeUncached,
    cached: safeCached,
    totalInput: safeUncached + safeCached,
    output: safeOutput
  };
}

/**
 * Computes full-session API cost & cache-hit savings across all turns in transcript.jsonl
 * (including turns before /compact checkpoints and mid-session model switches).
 */
export function computeTranscriptCost(
  transcriptPath,
  { config = {}, dataDir = null, env = process.env, allowRemoteFetch = false } = {}
) {
  const empty = {
    spentUsd: 0,
    cacheSavedUsd: 0,
    turnCount: 0,
    latestModel: "",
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
  const customKey =
    config?.modelPricing && Object.keys(config.modelPricing).length > 0
      ? JSON.stringify(config.modelPricing)
      : "";
  const cacheKey = `${transcriptPath}|${st.mtimeMs}|${st.size}|${stamp}|${customKey}|${allowRemoteFetch ? 1 : 0}`;
  const cached = costCache.get(cacheKey);
  if (cached && !cached.remoteFetchPending) {
    return cached;
  }

  let spentUsd = 0;
  let cacheSavedUsd = 0;
  let turnCount = 0;
  let rollingModel = "";
  let hasFallbackPricing = false;
  let remoteFetchPending = false;
  const modelsUsed = new Set();
  const timeline = [];

  const processLine = (line) => {
    if (!line || line[0] !== "{" || (!line.includes("PLANNER_RESPONSE") && !line.includes("CHECKPOINT"))) return;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (e?.type === "CHECKPOINT") {
      const cpTs = parseTimestampMs(e.created_at);
      if (cpTs > 0) timeline.push({ type: "CP", tsMs: cpTs });
      return;
    }
    if (e?.type !== "PLANNER_RESPONSE") return;
    const counts = extractTokenCounts(e);
    if (counts.totalInput <= 0 && counts.output <= 0) return;

    const turnTs = parseTimestampMs(e.created_at);
    if (turnTs > 0) timeline.push({ type: "TURN", tsMs: turnTs });

    const model = String(e.model || rollingModel || "").trim();
    if (model) {
      rollingModel = model;
      modelsUsed.add(model);
    }
    const resolved = resolveModelPricing(model, { config, dataDir, env, allowRemoteFetch });
    if (!resolved.known) hasFallbackPricing = true;
    if (resolved.remoteFetchPending) remoteFetchPending = true;

    const { spentUsd: tSpent, cacheSavedUsd: tSaved } = computeTurnCostUsd(
      {
        totalInput: counts.totalInput,
        cachedTokens: counts.cached,
        uncachedTokens: counts.uncached,
        outputTokens: counts.output
      },
      resolved.pricing
    );
    spentUsd += tSpent;
    cacheSavedUsd += tSaved;
    turnCount += 1;
  };

  try {
    const start = Math.max(0, st.size - MAX_FULL_COST_BYTES);
    const totalToRead = st.size - start;
    if (totalToRead > 0) {
      const buf = Buffer.allocUnsafe(Math.min(COST_CHUNK_BYTES, totalToRead));
      const decoder = new TextDecoder("utf-8");
      let pos = start;
      let skipFirstPartial = start > 0;
      let carry = "";
      const fd = fs.openSync(transcriptPath, "r");
      try {
        while (pos < st.size) {
          const toRead = Math.min(buf.length, st.size - pos);
          const n = fs.readSync(fd, buf, 0, toRead, pos);
          if (n <= 0) break;
          pos += n;
          const chunk = decoder.decode(n === buf.length ? buf : buf.subarray(0, n), { stream: pos < st.size });
          let combined = carry + chunk;
          if (skipFirstPartial) {
            const nl = combined.indexOf("\n");
            if (nl < 0) {
              carry = "";
              continue;
            }
            combined = combined.slice(nl + 1);
            skipFirstPartial = false;
          }
          let lineStart = 0;
          while (true) {
            const nl = combined.indexOf("\n", lineStart);
            if (nl < 0) {
              carry = combined.slice(lineStart);
              break;
            }
            const rawLine = combined.slice(lineStart, nl);
            lineStart = nl + 1;
            processLine(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
          }
        }
        const finalLine = carry + decoder.decode();
        if (!skipFirstPartial && finalLine) {
          processLine(finalLine.endsWith("\r") ? finalLine.slice(0, -1) : finalLine);
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    return empty;
  }

  const res = {
    spentUsd: roundUsd(spentUsd),
    cacheSavedUsd: roundUsd(cacheSavedUsd),
    turnCount,
    latestModel: rollingModel,
    modelsUsed: [...modelsUsed],
    timeline,
    hasFallbackPricing,
    remoteFetchPending
  };

  lruSet(costCache, cacheKey, res, COST_CACHE_MAX);
  return res;
}

export function summarizeConversationBrief(convItem, { env = process.env } = {}) {
  const tPath = convItem?.transcriptPath || getTranscriptPathForConv(convItem?.conversationId || "", env);
  let fileStat = null;
  if (tPath) {
    try {
      fileStat = fs.statSync(tPath);
    } catch {}
  }
  if (!fileStat) {
    return {
      conversationId: convItem?.conversationId || "",
      title: convItem?.title || "",
      workspaceName: convItem?.workspaceName || "",
      currentContextTokens: 0,
      usagePct: 0,
      lastUserInputAtMs: Number(convItem?.lastUserInputAtMs || 0),
      status: convItem?.status || ""
    };
  }
  const cacheKey = `${tPath}|${fileStat.mtimeMs}|${fileStat.size}`;
  let brief = briefCache.get(cacheKey);
  if (!brief) {
    const st = inspectTranscriptReadState(tPath, { maxBytes: 96 * 1024 });
    const profile = resolveModelProfile(st.lastModel);
    const usagePct =
      profile.windowTokens > 0
        ? Math.min(100, Number(((st.latestContextTokens / profile.windowTokens) * 100).toFixed(1)))
        : 0;
    brief = {
      currentContextTokens: st.latestContextTokens,
      usagePct,
      latestUserInputAtMs: Number(st.latestUserInputAtMs || 0)
    };
    lruSet(briefCache, cacheKey, brief, BRIEF_CACHE_MAX);
  }
  return {
    conversationId: convItem?.conversationId || "",
    title: convItem?.title || "",
    workspaceName: convItem?.workspaceName || "",
    currentContextTokens: brief.currentContextTokens,
    usagePct: brief.usagePct,
    lastUserInputAtMs: Math.max(Number(convItem?.lastUserInputAtMs || 0), brief.latestUserInputAtMs),
    status: convItem?.status || ""
  };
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

function formatToolCallLabel(tc) {
  if (!tc || !tc.name) return "tool";
  const shortName = String(tc.name).replace(/^mcp_[^_]+_/, "");
  const args = tc.args && typeof tc.args === "object" ? tc.args : {};
  const rawArg =
    args.Path ||
    args.path ||
    args.TargetFile ||
    args.CommandLine ||
    args.command ||
    args.query ||
    args.toolSummary ||
    "";
  let argText = String(rawArg || "").replace(/^"|"$/g, "").trim();
  if (argText.includes("/") || argText.includes("\\")) {
    const parts = argText.split(/[\\/]/).filter(Boolean);
    argText = parts.slice(-2).join("/");
  }
  if (argText.length > 28) argText = `${argText.slice(0, 27)}…`;
  return argText ? `${shortName}(${argText})` : shortName;
}

/**
 * Fast inspection used by hooks (pre-tool-use / pre-invocation) to check:
 * - latest compaction checkpoint step_index
 * - latest context token count
 * - recent failed edit paths
 * - latest genuine user input timestamp (ignoring SYSTEM messages)
 */
export function inspectTranscriptReadState(transcriptPath, { maxBytes = INSPECT_TAIL_BYTES } = {}) {
  const { entries } = readTranscriptTail(transcriptPath, maxBytes);
  let compactionStep = -1;
  let compactionAtMs = 0;
  let latestContextTokens = 0;
  let latestUserInputAtMs = 0;
  let latestUserInputStep = -1;
  let latestSystemNoticeStep = -1;
  let latestModelStep = -1;
  let lastTurnAtMs = 0;
  let lastModel = "";
  const failedEdits = new Map();

  let prevEditTargets = [];
  for (const e of entries) {
    const step = Number(e?.step_index ?? -1);
    const ts = parseTimestampMs(e?.created_at);
    const type = String(e?.type || "");
    const source = String(e?.source || "");

    if (type === "CHECKPOINT") {
      if (step >= compactionStep) {
        compactionStep = step;
        compactionAtMs = ts;
      }
      prevEditTargets = [];
      failedEdits.clear();
    }

    if (type === "USER_INPUT" && source !== "SYSTEM") {
      if (ts >= latestUserInputAtMs) {
        latestUserInputAtMs = ts;
        latestUserInputStep = step;
      }
    }

    if (type === "SYSTEM_MESSAGE" && step > latestSystemNoticeStep) {
      latestSystemNoticeStep = step;
    }

    if (type === "PLANNER_RESPONSE") {
      const counts = extractTokenCounts(e);
      if (counts.totalInput > 0) {
        latestContextTokens = counts.totalInput;
      }
      if (step > latestModelStep) latestModelStep = step;
      if (ts > lastTurnAtMs) lastTurnAtMs = ts;
      if (e.model) lastModel = String(e.model);

      prevEditTargets = [];
      if (Array.isArray(e.tool_calls)) {
        for (const tc of e.tool_calls) {
          const name = String(tc?.name || "");
          if (/(?:edit_file|replace_file|apply_edits|write_file)/i.test(name)) {
            const p = tc?.args?.Path || tc?.args?.path || tc?.args?.TargetFile;
            if (typeof p === "string" && p.trim()) {
              prevEditTargets.push(p.replace(/^"|"$/g, "").trim());
            }
            if (Array.isArray(tc?.args?.edits)) {
              for (const ed of tc.args.edits) {
                if (typeof ed?.path === "string" && ed.path.trim()) {
                  prevEditTargets.push(ed.path.replace(/^"|"$/g, "").trim());
                }
              }
            }
          }
        }
      }
    } else if (type === "GENERIC" && prevEditTargets.length > 0) {
      const text = String(e?.content || "");
      if (/(?:not found|failed|no match|error:|mismatch|could not find|aborted atomic)/i.test(text)) {
        const failTs = ts || Date.now();
        for (const p of prevEditTargets) {
          const prevTs = failedEdits.get(p) || 0;
          if (failTs >= prevTs) failedEdits.set(p, failTs);
        }
      }
    }
  }

  return {
    compactionStep,
    compactionAtMs,
    latestContextTokens,
    latestUserInputAtMs,
    latestUserInputStep,
    latestModelStep,
    lastTurnAtMs,
    lastModel,
    hasPendingUserInput: latestUserInputStep > latestModelStep,
    hasPendingSystemNotice: latestSystemNoticeStep > latestModelStep,
    failedEdits: [...failedEdits.entries()].map(([filePath, failedAtMs]) => ({ path: filePath, failedAtMs }))
  };
}

function estimateAutoTtl(turns, defaultTtlSec) {
  let maxWarmGap = 0;
  let minExpiredGap = Infinity;
  for (const t of turns) {
    if (!Number.isFinite(t.gapSec) || t.gapSec <= 0) continue;
    if (!t.isBust && t.hitRate >= 0.75 && t.cachedTokens >= 4000) {
      if (t.gapSec > maxWarmGap && t.gapSec <= 3600) {
        maxWarmGap = t.gapSec;
      }
    } else if (t.isBust && t.bustCause === "ttl_expired") {
      if (t.gapSec < minExpiredGap) {
        minExpiredGap = t.gapSec;
      }
    }
  }
  let est = defaultTtlSec;
  if (maxWarmGap > est) {
    est = Math.min(3600, Math.ceil(maxWarmGap / 60) * 60);
  }
  if (Number.isFinite(minExpiredGap) && minExpiredGap >= 60 && minExpiredGap < est) {
    est = Math.max(60, Math.floor(minExpiredGap / 30) * 30);
  }
  return est;
}

export function analyzeTranscriptCache(
  transcriptPath,
  { config = {}, conversationId = "", env = process.env, dataDir = null, includeSubagents = true, allowRemoteFetch = false } = {}
) {
  let fileStat = null;
  if (transcriptPath) {
    try {
      fileStat = fs.statSync(transcriptPath);
    } catch {}
  }

  const configuredTtl =
    config && Number.isFinite(Number(config.cacheTtlSec)) && Number(config.cacheTtlSec) >= 30
      ? Math.floor(Number(config.cacheTtlSec))
      : null;
  const pricingStamp = getPricingCacheStamp(dataDir, env);
  const customPricingKey =
    config?.modelPricing && Object.keys(config.modelPricing).length > 0
      ? JSON.stringify(config.modelPricing)
      : "";
  const summariesStamp = conversationId ? getSummariesDbStampForEnv(env) : "";
  const childIds = includeSubagents && conversationId ? listChildConversationIds(conversationId, { env }) : [];
  let childStampKey = "";
  if (childIds.length > 0) {
    const parts = [];
    for (const cid of childIds) {
      const cp = getTranscriptPathForConv(cid, env);
      try {
        const cst = fs.statSync(cp);
        parts.push(`${cid}:${cst.mtimeMs}:${cst.size}`);
      } catch {}
    }
    childStampKey = parts.join(",");
  }

  const analysisKey = fileStat
    ? `${transcriptPath}|${fileStat.mtimeMs}|${fileStat.size}|${conversationId}|${includeSubagents ? 1 : 0}|${allowRemoteFetch ? 1 : 0}|${configuredTtl ?? ""}|${pricingStamp}|${customPricingKey}|${summariesStamp}|${childStampKey}`
    : "";
  if (analysisKey) {
    const cached = analysisCache.get(analysisKey);
    if (cached) {
      const clock = computeTtlClock(
        cached.currentContextTokens > 0 ? { totalInput: cached.currentContextTokens } : null,
        cached.lastTurnAtMs,
        cached.cacheTtlSec
      );
      return { ...cached, ...clock };
    }
  }

  const { entries, mtimeMs } = readTranscriptTail(transcriptPath, DEFAULT_TAIL_BYTES);
  const meta = conversationId ? readConversationMeta(conversationId, { env, transcriptPath }) : null;

  let compactionCount = 0;
  let lastCheckpointIdx = -1;
  let sessionStartMs = 0;
  let latestUserInputAtMs = 0;
  let fallbackModel = "";

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const ts = parseTimestampMs(e?.created_at);
    if (!sessionStartMs && ts > 0) sessionStartMs = ts;
    if (e?.type === "PLANNER_RESPONSE" && e?.model) {
      fallbackModel = String(e.model);
    }
    if (e?.type === "USER_INPUT" && e?.source !== "SYSTEM" && ts > latestUserInputAtMs) {
      latestUserInputAtMs = ts;
    }
    if (e?.type === "CHECKPOINT") {
      compactionCount += 1;
      lastCheckpointIdx = i;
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

    if (type === "CHECKPOINT") {
      sawCheckpointSincePrevTurn = true;
      continue;
    }

    if (inActiveWindow) {
      if (type === "USER_INPUT") {
        categoryChars.dialogue += String(e.content || "").length;
        continue;
      }

      if (type === "GENERIC") {
        const len = String(e.content || "").length;
        if (pendingActiveTools.length > 0) {
          const share = len / pendingActiveTools.length;
          for (const tc of pendingActiveTools) {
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

    if (type === "PLANNER_RESPONSE") {
      const counts = extractTokenCounts(e);
      if (counts.totalInput <= 0) continue;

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
      const isColdStart =
        (allTurns.length === 0 && counts.cached === 0) ||
        (afterCompaction && (counts.cached === 0 || hitRate < 0.7));

      // Attribute growth since previous active-window turn to pendingActiveTools
      if (inActiveWindow && prevActiveTurn) {
        const growth = counts.totalInput - prevActiveTurn.totalInput;
        if (growth > 500 && pendingActiveTools.length > 0) {
          const primary = formatToolCallLabel(pendingActiveTools[0]);
          const suffix = pendingActiveTools.length > 1 ? ` +${pendingActiveTools.length - 1}` : "";
          deltaSamples.push({
            label: `${primary}${suffix}`,
            category: classifyToolCategory(pendingActiveTools[0]?.name),
            deltaTokens: growth,
            stepIndex: Number(e.step_index ?? allTurns.length + 1)
          });
        }
      }

      const turn = {
        stepIndex: Number(e.step_index ?? allTurns.length + 1),
        tsMs: ts,
        model,
        totalInput: counts.totalInput,
        cachedTokens: counts.cached,
        uncachedTokens: counts.uncached,
        outputTokens: counts.output,
        hitRate: Number(hitRate.toFixed(4)),
        gapSec,
        isBust: false,
        bustCause: null,
        isColdStart,
        afterCompaction,
        inActiveWindow,
        toolSummary: Array.isArray(e.tool_calls) && e.tool_calls.length > 0
          ? formatToolCallLabel(e.tool_calls[0]) + (e.tool_calls.length > 1 ? ` +${e.tool_calls.length - 1}` : "")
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

  const profile = resolveModelProfile(latestModel);

  // First pass classification across all visible turns (skipping cold-start & post-compaction resets)
  const initialTtl = configuredTtl || profile.defaultTtlSec;
  const classifyBusts = (ttlSec) => {
    for (let i = 0; i < allTurns.length; i++) {
      const t = allTurns[i];
      const prev = i > 0 ? allTurns[i - 1] : null;
      t.isBust = false;
      t.bustCause = null;
      if (!prev || t.isColdStart || t.afterCompaction) continue;
      if (prev.totalInput >= 4000 && t.hitRate < 0.7 && t.uncachedTokens >= 4000) {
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
  };

  classifyBusts(initialTtl);
  const effectiveTtlSec = configuredTtl || estimateAutoTtl(allTurns, profile.defaultTtlSec);
  classifyBusts(effectiveTtlSec);

  const visibleSpectrumTurns = allTurns.slice(-20);
  const bustsByCause = { ttl_expired: 0, prefix_change: 0, model_switch: 0, context_reset: 0 };
  let bustCount = 0;
  for (const t of visibleSpectrumTurns) {
    if (t.isBust) {
      bustCount += 1;
      if (t.bustCause) bustsByCause[t.bustCause] = (bustsByCause[t.bustCause] || 0) + 1;
    }
  }

  const lastTurn = activeTurns[activeTurns.length - 1] || null;
  const currentContextTokens = lastTurn ? lastTurn.totalInput : 0;
  const usagePct = profile.windowTokens > 0 ? Math.min(100, Number(((currentContextTokens / profile.windowTokens) * 100).toFixed(1))) : 0;

  let watermark = "normal";
  if (currentContextTokens >= profile.criticalTokens) watermark = "critical";
  else if (currentContextTokens >= profile.warnTokens) watermark = "warn";

  // Weighted hit rate excluding turn 0 (cold start) when multiple turns exist in the active window
  const hasCacheSample = activeTurns.length > 1 || (activeTurns.length === 1 && activeTurns[0].cachedTokens > 0);
  let sumCached = 0;
  let sumTotal = 0;
  const rateTurns = activeTurns.length > 1 ? activeTurns.slice(1) : activeTurns;
  for (const t of rateTurns) {
    sumCached += t.cachedTokens;
    sumTotal += t.totalInput;
  }
  const weightedHitRate = sumTotal > 0 ? Number((sumCached / sumTotal).toFixed(4)) : 0;
  const lastTurnHitRate = lastTurn ? lastTurn.hitRate : 0;

  const lastTurnTs = lastTurn?.tsMs || mtimeMs || 0;
  const { idleSec, ttlRemainingSec, ttlStatus } = computeTtlClock(lastTurn, lastTurnTs, effectiveTtlSec);

  // Normalize context composition percentages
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
    gapSec: t.gapSec,
    isBust: t.isBust,
    bustCause: t.bustCause,
    isColdStart: Boolean(t.isColdStart),
    afterCompaction: Boolean(t.afterCompaction),
    toolSummary: t.toolSummary
  }));

  const mainCost = computeTranscriptCost(transcriptPath, { config, dataDir, env, allowRemoteFetch });
  let subagentSpentUsd = 0;
  let subagentCacheSavedUsd = 0;
  let hasFallbackPricing = mainCost.hasFallbackPricing;
  let remoteFetchPending = mainCost.remoteFetchPending;
  const modelsUsed = new Set(mainCost.modelsUsed);

  let subagentBreakdown = [];
  if (childIds.length > 0) {
    for (const cid of childIds) {
      const childPath = getTranscriptPathForConv(cid, env);
      if (!fs.existsSync(childPath)) continue;
      const childCost = computeTranscriptCost(childPath, { config, dataDir, env, allowRemoteFetch });
      subagentSpentUsd += childCost.spentUsd;
      subagentCacheSavedUsd += childCost.cacheSavedUsd;
      if (childCost.hasFallbackPricing) hasFallbackPricing = true;
      if (childCost.remoteFetchPending) remoteFetchPending = true;
      for (const m of childCost.modelsUsed) modelsUsed.add(m);

      if (subagentBreakdown.length < 8) {
        const childMeta = readConversationMeta(cid, { env, transcriptPath: childPath });
        const childState = inspectTranscriptReadState(childPath, { maxBytes: 128 * 1024 });
        subagentBreakdown.push({
          conversationId: cid,
          title: childMeta.title || cid.slice(0, 8),
          latestContextTokens: childState.latestContextTokens,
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
    model: latestModel || mainCost.latestModel || profile.model,
    modelProfile: profile,
    turnCount: activeTurns.length,
    compactionCount,
    hasCacheSample,
    sessionStartMs,
    latestUserInputAtMs,
    lastTurnAtMs: lastTurnTs,
    currentContextTokens,
    peakContextTokens,
    usagePct,
    watermark,
    weightedHitRate,
    lastTurnHitRate,
    lastTurnCachedTokens: lastTurn?.cachedTokens || 0,
    lastTurnUncachedTokens: lastTurn?.uncachedTokens || 0,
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
      directSavedUsd: 0,
      reuseSavedUsd: 0,
      savedTotalUsd: 0,
      cacheDiscountUsd: totalCacheSavedUsd,
      hasFallbackPricing,
      remoteFetchPending,
      modelsUsedCount: modelsUsed.size
    },
    _costTimeline: mainCost.timeline
  };

  if (analysisKey && !remoteFetchPending) {
    lruSet(analysisCache, analysisKey, result, ANALYSIS_CACHE_MAX);
  }
  return result;
}
