import fs from "node:fs";
import path from "node:path";
import { isPathInsideDir } from "../core/fs-utils.mjs";
import { isSafeConversationId } from "../core/security.mjs";
import { isSummariesDbBusyForRoot, listRecentActiveConversationIds, resolveAntigravityRoots } from "../core/summary-meta.mjs";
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

function stripTranscriptTruncationMarker(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/\r?\n?<truncated\b[^>]*>\s*$/, "");
}

function decodeJsonStringAt(raw, startIndex) {
  let i = startIndex;
  let out = "";
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') {
      return { found: true, complete: true, value: out };
    }
    if (ch === "\\") {
      if (i + 1 >= raw.length) {
        return { found: true, complete: false, value: out };
      }
      const esc = raw[i + 1];
      if (esc === '"' || esc === "\\" || esc === "/") {
        out += esc;
        i += 2;
      } else if (esc === "b") {
        out += "\b";
        i += 2;
      } else if (esc === "f") {
        out += "\f";
        i += 2;
      } else if (esc === "n") {
        out += "\n";
        i += 2;
      } else if (esc === "r") {
        out += "\r";
        i += 2;
      } else if (esc === "t") {
        out += "\t";
        i += 2;
      } else if (esc === "u") {
        if (i + 6 > raw.length) {
          return { found: true, complete: false, value: out };
        }
        const hex = raw.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          return { found: true, complete: false, value: out };
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
      } else {
        out += esc;
        i += 2;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return { found: true, complete: false, value: out };
}

function extractFirstJsonStringField(raw, fieldName) {
  if (typeof raw !== "string" || !raw) return { found: false, complete: false, value: "" };
  const keyRe = new RegExp(`(?:^|[{,]\\s*)"${fieldName}"\\s*:\\s*"`);
  const match = keyRe.exec(raw);
  if (!match) return { found: false, complete: false, value: "" };
  return decodeJsonStringAt(raw, match.index + match[0].length);
}

function extractFirstJsonArrayString(raw) {
  if (typeof raw !== "string" || !raw) return { found: false, complete: false, value: "" };
  const match = /^\s*\[\s*"/.exec(raw);
  if (!match) return { found: false, complete: false, value: "" };
  return decodeJsonStringAt(raw, match.index + match[0].length);
}

function compareExtractedTruncatedString(field, expected, { minPrefixLen = 8, minCompleteStrongLen = 6, isPath = false } = {}) {
  if (!field.found) return { state: "missing", strong: false };

  // Byte-truncated transcripts may end mid UTF-8 char (U+FFFD or a lone high surrogate);
  // drop that tail before normalizing so paths and text both compare as clean prefixes.
  const rawVal = field.complete ? field.value : field.value.replace(/[\uFFFD\uD800-\uDBFF]+$/, "");
  const actualVal = isPath ? normalizeComparePath(rawVal) : rawVal;
  const expectedVal = isPath ? normalizeComparePath(expected) : expected;

  if (field.complete) {
    if (actualVal !== expectedVal) return { state: "mismatch", strong: false };
    if (!actualVal) return { state: "skip", strong: false };
    return { state: "match", strong: isPath ? true : actualVal.length >= minCompleteStrongLen };
  }
  if (!actualVal) return { state: "missing", strong: false };
  if (!expectedVal.startsWith(actualVal)) return { state: "mismatch", strong: false };
  return { state: "match", strong: actualVal.length >= minPrefixLen };
}

function matchTruncatedJsonField(raw, fieldName, expected, opts = {}) {
  if (typeof expected !== "string") return { state: "skip", strong: false };
  return compareExtractedTruncatedString(extractFirstJsonStringField(raw, fieldName), expected, opts);
}

function matchTruncatedJsonArrayFirstString(raw, expected, opts = {}) {
  if (typeof expected !== "string") return { state: "skip", strong: false };
  return compareExtractedTruncatedString(extractFirstJsonArrayString(raw), expected, opts);
}

function matchesTruncatedPrimarySignature(toolName, toolArgs, tcArgs) {
  if (!toolArgs || typeof toolArgs !== "object" || !tcArgs || typeof tcArgs !== "object") return "unknown";

  if (toolName === "apply_edits") {
    const rawEdits = stripTranscriptTruncationMarker(tcArgs.edits);
    const firstEdit = Array.isArray(toolArgs.edits) && toolArgs.edits.length > 0 ? toolArgs.edits[0] : null;
    if (!rawEdits || !firstEdit || typeof firstEdit !== "object") return "unknown";

    let matchedFields = 0;
    let strongHit = false;

    if (typeof firstEdit.path === "string" && firstEdit.path.trim()) {
      const r = matchTruncatedJsonField(rawEdits, "path", firstEdit.path, { minPrefixLen: 6, isPath: true });
      if (r.state === "mismatch") return "mismatch";
      if (r.state === "match") {
        matchedFields += 1;
        if (r.strong) strongHit = true;
      }
    }

    const firstHunk = Array.isArray(firstEdit.hunks) && firstEdit.hunks.length > 0 ? firstEdit.hunks[0] : null;
    if (typeof firstEdit.create === "string") {
      const r = matchTruncatedJsonField(rawEdits, "create", firstEdit.create, { minPrefixLen: 8, minCompleteStrongLen: 6 });
      if (r.state === "mismatch") return "mismatch";
      if (r.state === "match") {
        matchedFields += 1;
        if (r.strong) strongHit = true;
      }
    } else if (firstHunk && typeof firstHunk === "object") {
      if (typeof firstHunk.replacement === "string") {
        const r = matchTruncatedJsonField(rawEdits, "replacement", firstHunk.replacement, { minPrefixLen: 8, minCompleteStrongLen: 6 });
        if (r.state === "mismatch") return "mismatch";
        if (r.state === "match") {
          matchedFields += 1;
          if (r.strong) strongHit = true;
        }
      }
      if (typeof firstHunk.target === "string") {
        const r = matchTruncatedJsonField(rawEdits, "target", firstHunk.target, { minPrefixLen: 8, minCompleteStrongLen: 6 });
        if (r.state === "mismatch") return "mismatch";
        if (r.state === "match") {
          matchedFields += 1;
          if (r.strong) strongHit = true;
        }
      }
    }

    return strongHit || matchedFields >= 2 ? "match" : "unknown";
  }

  if (toolName === "run_checks") {
    const rawCmds = stripTranscriptTruncationMarker(tcArgs.commands);
    const firstCmd = Array.isArray(toolArgs.commands) && toolArgs.commands.length > 0 ? toolArgs.commands[0]?.command : "";
    if (!rawCmds || typeof firstCmd !== "string" || !firstCmd) return "unknown";
    const r = matchTruncatedJsonField(rawCmds, "command", firstCmd, { minPrefixLen: 6, minCompleteStrongLen: 4 });
    if (r.state === "mismatch") return "mismatch";
    return r.state === "match" && r.strong ? "match" : "unknown";
  }

  if (toolName === "batch_search") {
    const rawQueries = stripTranscriptTruncationMarker(tcArgs.queries);
    const firstQ = Array.isArray(toolArgs.queries) && toolArgs.queries.length > 0 ? toolArgs.queries[0] : null;
    if (!rawQueries || !firstQ || typeof firstQ !== "object") return "unknown";
    let strongHit = false;
    if (typeof firstQ.pattern === "string" && firstQ.pattern) {
      const r = matchTruncatedJsonField(rawQueries, "pattern", firstQ.pattern, { minPrefixLen: 4, minCompleteStrongLen: 2 });
      if (r.state === "mismatch") return "mismatch";
      if (r.state === "match" && r.strong) strongHit = true;
    }
    if (typeof firstQ.path === "string" && firstQ.path) {
      const r = matchTruncatedJsonField(rawQueries, "path", firstQ.path, { minPrefixLen: 6, isPath: true });
      if (r.state === "mismatch") return "mismatch";
      if (r.state === "match" && r.strong) strongHit = true;
    }
    return strongHit ? "match" : "unknown";
  }

  if (toolName === "read_slices") {
    let strongHit = false;
    const rawLineRanges = stripTranscriptTruncationMarker(tcArgs.lineRanges);
    const firstRange = Array.isArray(toolArgs.lineRanges) && toolArgs.lineRanges.length > 0 ? toolArgs.lineRanges[0] : "";
    if (rawLineRanges && typeof firstRange === "string" && firstRange.trim()) {
      const r = matchTruncatedJsonArrayFirstString(rawLineRanges, firstRange, { minPrefixLen: 6, isPath: true });
      if (r.state === "mismatch") return "mismatch";
      if (r.state === "match" && r.strong) strongHit = true;
    }
    const rawOutlines = stripTranscriptTruncationMarker(tcArgs.outlines);
    const firstOutline = Array.isArray(toolArgs.outlines) && toolArgs.outlines.length > 0 ? toolArgs.outlines[0] : "";
    if (rawOutlines && typeof firstOutline === "string" && firstOutline.trim()) {
      const r = matchTruncatedJsonArrayFirstString(rawOutlines, firstOutline, { minPrefixLen: 6, isPath: true });
      if (r.state === "mismatch") return "mismatch";
      if (r.state === "match" && r.strong) strongHit = true;
    }
    const rawSlices = stripTranscriptTruncationMarker(tcArgs.slices);
    const firstSlice = Array.isArray(toolArgs.slices) && toolArgs.slices.length > 0 ? toolArgs.slices[0] : null;
    if (rawSlices && firstSlice && typeof firstSlice.path === "string" && firstSlice.path) {
      const r = matchTruncatedJsonField(rawSlices, "path", firstSlice.path, { minPrefixLen: 6, isPath: true });
      if (r.state === "mismatch") return "mismatch";
      if (r.state === "match" && r.strong) strongHit = true;
    }
    return strongHit ? "match" : "unknown";
  }

  return "unknown";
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
  } else if (tcSig.truncated) {
    const truncMatch = matchesTruncatedPrimarySignature(toolName, toolArgs, tcArgs);
    if (truncMatch === "mismatch") return 0;
    if (truncMatch === "match") score += 8;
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
    if (isSummariesDbBusyForRoot(root)) continue;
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
