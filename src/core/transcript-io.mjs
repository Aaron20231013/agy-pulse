import fs from "node:fs";
import path from "node:path";
import { isPathInsideDir } from "./fs-utils.mjs";
import { isSafeConversationId } from "./security.mjs";
import { isSummariesDbBusyForRoot, resolveAntigravityRoots } from "./summary-meta.mjs";

export const DEFAULT_TAIL_BYTES = 1536 * 1024;
export const INSPECT_TAIL_BYTES = 384 * 1024;
export const MAX_FULL_SCAN_BYTES = 64 * 1024 * 1024;
export const STREAM_CHUNK_BYTES = 256 * 1024;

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
  if (/gemini-4|neon|argon|carbon|hydrogen/.test(m)) {
    return {
      model: modelName,
      windowTokens: 512000,
      warnTokens: 256000,
      criticalTokens: 409600,
      defaultTtlSec: 900
    };
  }
  if (/gpt-5/.test(m)) {
    return {
      model: modelName,
      windowTokens: 400000,
      warnTokens: 240000,
      criticalTokens: 320000,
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
    const is1m = /1m/.test(m);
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
  if (!isSafeConversationId(id)) return "";
  const roots = resolveAntigravityRoots(env);
  let fallback = "";
  for (const root of roots) {
    const brainDir = path.join(root, "brain");
    const candidate = path.join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
    if (!isPathInsideDir(brainDir, candidate)) continue;
    if (!fallback) fallback = candidate;
    if (fs.existsSync(candidate)) return candidate;
  }
  return fallback;
}

export function findTranscriptForConversation(convId = "", { exactOnly = false, env = process.env } = {}) {
  if (convId && typeof convId === "string" && convId.trim()) {
    const trimmed = convId.trim();
    if (!isSafeConversationId(trimmed)) return null;
    const exact = getTranscriptPathForConv(trimmed, env);
    if (exact && fs.existsSync(exact)) {
      return { conversationId: trimmed, transcriptPath: exact };
    }
    if (exactOnly) return null;
  } else if (exactOnly) {
    return null;
  }

  let best = null;
  for (const root of resolveAntigravityRoots(env)) {
    if (isSummariesDbBusyForRoot(root)) continue;
    const brainDir = path.join(root, "brain");
    if (!fs.existsSync(brainDir)) continue;
    try {
      const entries = fs.readdirSync(brainDir, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory() || !isSafeConversationId(ent.name)) continue;
        const tPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
        try {
          if (!isPathInsideDir(brainDir, tPath)) continue;
          const st = fs.statSync(tPath);
          if (!best || st.mtimeMs > best.mtimeMs) {
            best = { conversationId: ent.name, transcriptPath: tPath, mtimeMs: st.mtimeMs };
          }
        } catch {}
      }
    } catch {}
  }
  return best ? { conversationId: best.conversationId, transcriptPath: best.transcriptPath } : null;
}

export function readTranscriptTail(transcriptPath, maxBytes = DEFAULT_TAIL_BYTES) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { entries: [], fileSize: 0, mtimeMs: 0, partial: false };
  }
  const st = fs.statSync(transcriptPath);
  const start = Math.max(0, st.size - maxBytes);
  const length = st.size - start;
  const buf = Buffer.allocUnsafe(length);
  const fd = fs.openSync(transcriptPath, "r");
  let totalRead = 0;
  try {
    while (totalRead < length) {
      const n = fs.readSync(fd, buf, totalRead, length - totalRead, start + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  let text = buf.subarray(0, totalRead).toString("utf8");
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

export function forEachTranscriptLine(transcriptPath, fileSize, onLine, { maxBytes = MAX_FULL_SCAN_BYTES } = {}) {
  const start = Math.max(0, fileSize - maxBytes);
  const totalToRead = fileSize - start;
  if (totalToRead <= 0) return;
  const buf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, totalToRead));
  const decoder = new TextDecoder("utf-8");
  let pos = start;
  let skipFirstPartial = start > 0;
  let carry = "";
  const fd = fs.openSync(transcriptPath, "r");
  try {
    while (pos < fileSize) {
      const toRead = Math.min(buf.length, fileSize - pos);
      const n = fs.readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;
      pos += n;
      const chunk = decoder.decode(n === buf.length ? buf : buf.subarray(0, n), { stream: pos < fileSize });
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
        onLine(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
      }
    }
    const finalLine = carry + decoder.decode();
    if (!skipFirstPartial && finalLine) {
      onLine(finalLine.endsWith("\r") ? finalLine.slice(0, -1) : finalLine);
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

export function isMainPlannerEntry(e) {
  if (e?.subagent_id || e?.subagentId) return false;
  const agent = String(e?.agent_name || e?.agentName || "").trim().toLowerCase();
  if (agent && agent !== "main" && agent !== "default" && agent !== "planner") return false;
  return true;
}

export function isCompactionEntry(e) {
  if (e?.type === "CHECKPOINT") return true;
  if (e?.type === "USER_INPUT" && typeof e?.content === "string") {
    return /^\/compact(?:\s|$)/i.test(e.content.trim());
  }
  return false;
}

export function parseExplicitStepIndex(rawStep) {
  if (rawStep === undefined || rawStep === null || rawStep === "") return null;
  const n = Number(rawStep);
  return Number.isFinite(n) ? n : null;
}

export function decodeArgPath(raw) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s) return "";
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === "string") return parsed.trim();
    } catch {}
    return s.slice(1, -1).trim();
  }
  return s;
}

export function extractTokenCounts(entry) {
  const u = entry?.usage || entry?.usageMetadata || entry;
  const cached = Number(
    u?.cache_read_tokens ?? u?.cache_read_input_tokens ?? u?.cached_tokens ?? u?.cachedContentTokenCount ?? 0
  );
  const safeCached = Number.isFinite(cached) && cached >= 0 ? cached : 0;
  const rawCacheCreateTotal = Math.max(0, Number(u?.cache_creation_input_tokens || 0) || 0);
  const raw5m = Math.max(0, Number(u?.cache_creation_5m_input_tokens || 0) || 0);
  const raw1h = Math.max(0, Number(u?.cache_creation_1h_input_tokens || 0) || 0);
  const rawCacheCreateBreakdown = raw5m + raw1h;
  const cacheCreate = rawCacheCreateTotal > 0 ? rawCacheCreateTotal : rawCacheCreateBreakdown;
  const cacheCreate5m = rawCacheCreateBreakdown > 0 ? raw5m : cacheCreate;
  const cacheCreate1h = rawCacheCreateBreakdown > 0 ? raw1h : 0;

  let safeUncached = 0;
  if (u?.input_tokens !== undefined && u?.input_tokens !== null) {
    // Antigravity / Anthropic transcript format: input_tokens is uncached input
    const raw = Number(u.input_tokens);
    safeUncached = (Number.isFinite(raw) && raw >= 0 ? raw : 0) + cacheCreate;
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
    cacheCreate5m,
    cacheCreate1h,
    totalInput: safeUncached + safeCached,
    output: safeOutput
  };
}
