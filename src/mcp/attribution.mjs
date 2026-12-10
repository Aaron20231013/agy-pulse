import fs from "node:fs";
import path from "node:path";
import { isPathInsideDir } from "../core/fs-utils.mjs";
import { isSafeConversationId } from "../core/security.mjs";
import { listRecentActiveConversationIds, resolveAntigravityRoots } from "../core/summary-meta.mjs";
import { getTranscriptPathForConv, readTranscriptTail } from "../core/transcript-io.mjs";

const TRANSCRIPT_MATCH_WINDOW_MS = 120 * 1000;
const FALLBACK_SCAN_WINDOW_MS = 30 * 1000;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const MAX_FALLBACK_SCAN_DIRS = 2000;
const MIN_MATCH_SCORE = 8;

export function unwrapTranscriptArg(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {}
  }
  return val;
}

function normalizeShortText(val) {
  if (typeof val !== "string") return "";
  return val.trim().replace(/\s+/g, " ");
}

function normalizeComparePath(val) {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (!trimmed) return "";
  let p = path.isAbsolute(trimmed) ? path.resolve(trimmed) : trimmed.replace(/\\/g, "/");
  if (p.length > 1 && (p.endsWith("/") || p.endsWith("\\"))) {
    const root = path.isAbsolute(trimmed) ? path.parse(p).root : "";
    if (!root || p !== root) p = p.replace(/[\\/]+$/, "");
  }
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function matchesToolName(tcName, toolName) {
  const n = String(tcName || "").trim();
  const target = String(toolName || "").trim();
  if (!n || !target) return false;
  return n === target || n.endsWith(`_${target}`);
}

function extractPrimarySignature(toolName, rawArgs, { unwrap = false } = {}) {
  if (!rawArgs || typeof rawArgs !== "object") return { value: "", truncated: false };
  const readField = (key) => {
    const raw = rawArgs[key];
    if (raw === undefined || raw === null) return { val: undefined, truncated: false };
    if (!unwrap) return { val: raw, truncated: false };
    const parsed = unwrapTranscriptArg(raw);
    if (typeof raw === "string" && typeof parsed === "string") {
      const t = raw.trim();
      if (t.startsWith("[") || t.startsWith("{")) {
        return { val: undefined, truncated: true };
      }
    }
    return { val: parsed, truncated: false };
  };

  if (toolName === "run_checks") {
    const { val, truncated } = readField("commands");
    if (truncated) return { value: "", truncated: true };
    if (Array.isArray(val) && val.length > 0 && typeof val[0]?.command === "string") {
      return { value: normalizeShortText(val[0].command).slice(0, 120), truncated: false };
    }
    return { value: "", truncated: false };
  }

  if (toolName === "batch_search") {
    const { val, truncated } = readField("queries");
    if (truncated) return { value: "", truncated: true };
    if (Array.isArray(val) && val.length > 0 && val[0] && typeof val[0] === "object") {
      const q0 = val[0];
      const pat = normalizeShortText(String(q0.pattern || "")).slice(0, 120);
      const qp = normalizeComparePath(String(q0.path || ""));
      if (pat || qp) return { value: `${pat}|${qp}`, truncated: false };
    }
    return { value: "", truncated: false };
  }

  if (toolName === "read_slices") {
    for (const key of ["lineRanges", "outlines", "slices"]) {
      const { val, truncated } = readField(key);
      if (truncated) return { value: "", truncated: true };
      if (Array.isArray(val) && val.length > 0) {
        const first = val[0];
        if (typeof first === "string" && first.trim()) {
          return { value: `${key}:${normalizeShortText(first).slice(0, 160)}`, truncated: false };
        }
        if (first && typeof first === "object" && typeof first.path === "string" && first.path.trim()) {
          return { value: `${key}:${normalizeComparePath(first.path)}`, truncated: false };
        }
      }
    }
    return { value: "", truncated: false };
  }

  if (toolName === "apply_edits") {
    const { val, truncated } = readField("edits");
    if (truncated) return { value: "", truncated: true };
    if (Array.isArray(val) && val.length > 0 && typeof val[0]?.path === "string") {
      return { value: normalizeComparePath(val[0].path), truncated: false };
    }
    return { value: "", truncated: false };
  }

  return { value: "", truncated: false };
}

function scoreToolCallMatch(tc, toolName, toolArgs) {
  if (!matchesToolName(tc?.name, toolName)) return 0;
  const tcArgs = tc?.args && typeof tc.args === "object" ? tc.args : {};
  let score = 0;

  const reqSummary = normalizeShortText(toolArgs?.toolSummary);
  const tcSummary = normalizeShortText(unwrapTranscriptArg(tcArgs.toolSummary));
  if (reqSummary && tcSummary) {
    if (reqSummary !== tcSummary) return 0;
    score += 10;
  }

  const reqCwd = normalizeComparePath(toolArgs?.cwd);
  const tcCwd = normalizeComparePath(unwrapTranscriptArg(tcArgs.cwd));
  if (reqCwd && tcCwd) {
    if (reqCwd !== tcCwd) return 0;
    score += 4;
  }

  const reqSig = extractPrimarySignature(toolName, toolArgs, { unwrap: false });
  const tcSig = extractPrimarySignature(toolName, tcArgs, { unwrap: true });
  if (reqSig.value && !tcSig.truncated && tcSig.value) {
    if (reqSig.value !== tcSig.value) return 0;
    score += 8;
  }

  return score >= MIN_MATCH_SCORE ? score : 0;
}

function inspectTranscriptForCall(convId, transcriptPath, toolName, toolArgs, { nowMs, maxAgeMs }) {
  let st;
  try {
    st = fs.statSync(transcriptPath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size <= 0) return null;
  if (nowMs - st.mtimeMs > maxAgeMs) return null;

  let entries;
  try {
    entries = readTranscriptTail(transcriptPath, TRANSCRIPT_TAIL_BYTES).entries;
  } catch {
    return null;
  }
  if (!Array.isArray(entries) || entries.length === 0) return null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    const type = String(entry.type || "");
    const source = String(entry.source || "");
    if (type === "USER_INPUT" || source === "USER" || source === "USER_EXPLICIT") {
      return null;
    }
    if (type !== "PLANNER_RESPONSE") continue;
    const status = String(entry.status || "").toUpperCase();
    if (status === "CANCELED" || status === "CANCELLED") continue;

    // Only inspect the latest active PLANNER_RESPONSE so finished idle turns never match.
    if (!Array.isArray(entry.tool_calls) || entry.tool_calls.length === 0) return null;

    let bestScore = 0;
    for (const tc of entry.tool_calls) {
      const s = scoreToolCallMatch(tc, toolName, toolArgs);
      if (s > bestScore) bestScore = s;
    }
    if (bestScore >= MIN_MATCH_SCORE) {
      return {
        sessionId: convId,
        model: String(entry.model || "").trim(),
        score: bestScore,
        mtimeMs: st.mtimeMs
      };
    }
    return null;
  }
  return null;
}

function pickBetterMatch(cur, next, preferredSessionId) {
  if (!next) return cur;
  if (!cur) return next;
  if (next.score !== cur.score) return next.score > cur.score ? next : cur;
  if (next.mtimeMs !== cur.mtimeMs) return next.mtimeMs > cur.mtimeMs ? next : cur;
  const curPref = preferredSessionId && cur.sessionId === preferredSessionId ? 1 : 0;
  const nextPref = preferredSessionId && next.sessionId === preferredSessionId ? 1 : 0;
  return nextPref > curPref ? next : cur;
}

/**
 * Matches an incoming MCP tools/call request to the exact calling Antigravity conversation
 * (main session or subagent) by inspecting recently modified transcripts whose latest active
 * PLANNER_RESPONSE contains the matching tool_call. Falls back cleanly to null on any miss.
 */
export function matchTranscriptCallerForMcpCall(
  toolName,
  toolArgs = {},
  { candidateIds = [], preferredSessionId = "", env = process.env, nowMs = Date.now() } = {}
) {
  if (!toolName || !toolArgs || typeof toolArgs !== "object") return null;

  const checked = new Set();
  const tier1Ids = [];
  const enqueue = (id) => {
    const clean = String(id || "").trim();
    if (!clean || checked.has(clean) || !isSafeConversationId(clean)) return;
    checked.add(clean);
    tier1Ids.push(clean);
  };

  for (const id of listRecentActiveConversationIds({ limit: 20, env })) enqueue(id);
  for (const id of candidateIds) enqueue(id);

  let best = null;
  for (const id of tier1Ids) {
    const tPath = getTranscriptPathForConv(id, env);
    if (!tPath) continue;
    const hit = inspectTranscriptForCall(id, tPath, toolName, toolArgs, {
      nowMs,
      maxAgeMs: TRANSCRIPT_MATCH_WINDOW_MS
    });
    best = pickBetterMatch(best, hit, preferredSessionId);
  }
  if (best) return best;

  // Tier 2 fallback: catch brand-new subagents not yet flushed to conversation_summaries.db
  // and isolated environments where conversation_summaries.db is absent.
  let scanned = 0;
  for (const root of resolveAntigravityRoots(env)) {
    if (scanned >= MAX_FALLBACK_SCAN_DIRS) break;
    const brainDir = path.join(root, "brain");
    try {
      if (!fs.existsSync(brainDir)) continue;
      const entries = fs.readdirSync(brainDir, { withFileTypes: true });
      for (const ent of entries) {
        if (scanned >= MAX_FALLBACK_SCAN_DIRS) break;
        if (!ent.isDirectory() || checked.has(ent.name) || !isSafeConversationId(ent.name)) continue;
        checked.add(ent.name);
        scanned += 1;
        const tPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
        if (!isPathInsideDir(brainDir, tPath)) continue;
        const hit = inspectTranscriptForCall(ent.name, tPath, toolName, toolArgs, {
          nowMs,
          maxAgeMs: FALLBACK_SCAN_WINDOW_MS
        });
        best = pickBetterMatch(best, hit, preferredSessionId);
      }
    } catch {}
  }

  return best;
}
