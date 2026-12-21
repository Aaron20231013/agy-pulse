import fs from "node:fs";
import path from "node:path";
import { createLruCache } from "./fs-utils.mjs";
import {
  computeContextUsage,
  decodeArgPath,
  extractTokenCounts,
  getTranscriptPathForConv,
  INSPECT_TAIL_BYTES,
  isCompactionEntry,
  isMainPlannerEntry,
  parseTimestampMs,
  readTranscriptTail,
  resolveModelProfile
} from "./transcript-io.mjs";

const briefCache = createLruCache(24);

function hasHostTruncationNotice(content) {
  const body = String(content || "").replace(/^(?:(?:Created|Completed) At:[^\n]*\n){0,2}/, "");
  const notice = body.replace(/^A pre-tool hook changed the arguments\b[^\r\n]*\r?\n(?:\r?\n)?/, "");
  return notice.startsWith("The tool's output was truncated due to being too long.");
}

export function isIdleSystemNotice(content) {
  const text = String(content || "");
  if (!text.trim()) return false;
  // Never misclassify subagent replies or background task completions as idle wake-ups
  if (/\bsender=(?!system\b)[^\s\]]+/i.test(text)) return false;
  if (/priority=MESSAGE_PRIORITY_HIGH/i.test(text)) return false;
  if (/(?:subagent|background task)\s+(?:completed|finished|failed|exited)/i.test(text)) return false;
  return /\[Notice\]|conversation has been idle|idle for \d+m|All your subagents and background task/i.test(text);
}

function hasPendingUndeliveredIdleNotice(transcriptPath) {
  if (!transcriptPath) return false;
  try {
    const sysGenDir = path.dirname(path.dirname(transcriptPath));
    const dir = path.join(sysGenDir, "messages", "undelivered");
    if (!fs.existsSync(dir)) return false;
    const allFiles = fs.readdirSync(dir);
    if (allFiles.length === 0 || allFiles.length > 8) return false;
    let sawIdle = false;
    for (const f of allFiles) {
      const text = fs.readFileSync(path.join(dir, f), "utf8").slice(0, 4096);
      if (isIdleSystemNotice(text)) sawIdle = true;
      else return false;
    }
    return sawIdle;
  } catch {
    return false;
  }
}

/**
 * Fast inspection used by hooks (pre-tool-use / pre-invocation) without loading pricing/network code:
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
  const hostTruncations = [];

  let prevEditTargets = [];
  for (const e of entries) {
    const step = Number(e?.step_index ?? -1);
    const ts = parseTimestampMs(e?.created_at);
    const type = String(e?.type || "");
    const source = String(e?.source || "");

    // Only count the host's explicit spill notice, never the transcript's own
    // <truncated N bytes> serialization marker or an MCP section hint.
    if (type === "GENERIC" && step >= 0 && hasHostTruncationNotice(e.content)) {
      hostTruncations.push({ step, sourceTsMs: ts });
    }

    if (isCompactionEntry(e)) {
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
      if (isIdleSystemNotice(e?.content)) {
        latestSystemNoticeStep = step;
      } else if (step > latestUserInputStep) {
        latestUserInputStep = step;
      }
    }

    if (type === "PLANNER_RESPONSE" && isMainPlannerEntry(e)) {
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
            const rawArgs = tc?.args && typeof tc.args === "object" ? tc.args : {};
            const tcCwd = decodeArgPath(rawArgs.cwd || "");
            const p = decodeArgPath(
              rawArgs.Path || rawArgs.path || rawArgs.TargetFile || rawArgs.targetFile || rawArgs.AbsolutePath
            );
            if (p) prevEditTargets.push(tcCwd && !path.isAbsolute(p) ? path.resolve(tcCwd, p) : p);
            const rawEdits = Array.isArray(rawArgs.edits)
              ? rawArgs.edits
              : typeof rawArgs.edits === "string"
                ? (() => { try { return JSON.parse(rawArgs.edits); } catch { return []; } })()
                : [];
            if (Array.isArray(rawEdits)) {
              for (const ed of rawEdits) {
                const ep = decodeArgPath(ed?.path);
                if (ep) prevEditTargets.push(tcCwd && !path.isAbsolute(ep) ? path.resolve(tcCwd, ep) : ep);
              }
            }
          }
        }
      }
    } else if (
      (type === "GENERIC" || type === "TOOL_RESPONSE" || type === "TOOL_RESULT" || type === "ERROR_MESSAGE") &&
      prevEditTargets.length > 0
    ) {
      const toolName = String(e?.tool_name || e?.name || "");
      const isEditResponse = !toolName || /(?:edit_file|replace_file|apply_edits|write_file)/i.test(toolName);
      if (!isEditResponse) continue;
      const text = `${String(e?.error || "")}\n${String(e?.content || "")}`;
      const stripped = text.split(/\r?\n\r?\n--- Verify ---/)[0];
      if (/Verification failed after writing \d+ file\(s\)\. Changes remain on disk\./.test(stripped)) continue;
      if (
        String(e?.status || "").toUpperCase() === "ERROR" ||
        /(?:target not found|no match|aborted atomic|could not find|mismatch|edit failed|failed to edit)/i.test(stripped)
      ) {
        const failTs = ts || Date.now();
        for (const p of prevEditTargets) {
          const prevTs = failedEdits.get(p) || 0;
          if (failTs >= prevTs) failedEdits.set(p, failTs);
        }
      }
    }
  }

  const hasPendingUserInput = latestUserInputStep > latestModelStep;
  const hasPendingSystemNotice =
    !hasPendingUserInput &&
    (latestSystemNoticeStep > latestModelStep || hasPendingUndeliveredIdleNotice(transcriptPath));

  return {
    compactionStep,
    compactionAtMs,
    hostTruncations,
    latestContextTokens,
    latestUserInputAtMs,
    latestUserInputStep,
    latestModelStep,
    lastTurnAtMs,
    lastModel,
    hasPendingUserInput,
    hasPendingSystemNotice,
    failedEdits: [...failedEdits.entries()].map(([filePath, failedAtMs]) => ({ path: filePath, failedAtMs }))
  };
}

export function summarizeConversationBrief(convItem, { env = process.env, config = null } = {}) {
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
      windowExceeded: false,
      windowEstimated: false,
      lastUserInputAtMs: Number(convItem?.lastUserInputAtMs || 0),
      status: convItem?.status || ""
    };
  }
  const cacheKey = `${tPath}|${fileStat.mtimeMs}|${fileStat.size}`;
  let brief = briefCache.get(cacheKey);
  if (!brief) {
    const st = inspectTranscriptReadState(tPath, { maxBytes: 96 * 1024 });
    brief = {
      currentContextTokens: st.latestContextTokens,
      lastModel: st.lastModel,
      latestUserInputAtMs: Number(st.latestUserInputAtMs || 0)
    };
    briefCache.set(cacheKey, brief);
  }
  const profile = resolveModelProfile(brief.lastModel, { config, env });
  const { usagePct, windowExceeded, windowEstimated } = computeContextUsage(brief.currentContextTokens, profile);
  return {
    conversationId: convItem?.conversationId || "",
    title: convItem?.title || "",
    workspaceName: convItem?.workspaceName || "",
    isFork: Boolean(convItem?.isFork || convItem?.forkedFromConversationId),
    forkedFromConversationId: convItem?.forkedFromConversationId || "",
    currentContextTokens: brief.currentContextTokens,
    usagePct,
    windowExceeded,
    windowEstimated,
    lastUserInputAtMs: Math.max(Number(convItem?.lastUserInputAtMs || 0), brief.latestUserInputAtMs),
    status: convItem?.status || ""
  };
}
