import fs from "node:fs";
import path from "node:path";
import { getDataDir, getEffectiveConfig } from "./config.mjs";
import { redactSecrets } from "./security.mjs";
import { APP_VERSION_LABEL } from "./version.mjs";

const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|csrf|auth|cookie|api[-_]?key|credential)/i;
const SAFE_NUMERIC_TOKEN_KEY_RE = /^(?:(?:context|input|output|cached|uncached|saved|estSaved|prompt|completion|total|peakContext)Tokens|tokens)$/i;
const MAX_STRING_CHARS = 240;
const MAX_REDACT_INPUT_CHARS = 8192;
const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024;

function isSafeNumericDiagField(key, val) {
  return typeof val === "number" && Number.isFinite(val) && SAFE_NUMERIC_TOKEN_KEY_RE.test(key);
}

export function getDiagLogDir(dataDir = null, env = process.env) {
  const root = typeof dataDir === "string" && dataDir.trim() ? path.resolve(dataDir.trim()) : getDataDir(env);
  return path.join(root, "logs");
}

export function getDiagLogPath(dataDir = null, env = process.env) {
  return path.join(getDiagLogDir(dataDir, env), "runtime.jsonl");
}

function sanitizeValue(val, depth = 0) {
  if (val === null || val === undefined) return undefined;
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
  if (typeof val === "string") {
    const raw = val.trim();
    if (!raw) return undefined;
    // Redact BEFORE clipping to 240 chars so multi-line secrets (e.g. PEM private keys)
    // keep their END markers during redaction and never leak plaintext prefixes.
    const bounded = raw.length > MAX_REDACT_INPUT_CHARS ? raw.slice(0, MAX_REDACT_INPUT_CHARS) : raw;
    const redacted = redactSecrets(bounded).text.replace(/\r?\n/g, " ").trim();
    if (!redacted) return undefined;
    return redacted.length > MAX_STRING_CHARS ? `${redacted.slice(0, MAX_STRING_CHARS)}...` : redacted;
  }
  if (val instanceof Error) {
    return {
      message: sanitizeValue(val.message || String(val), depth + 1),
      ...(val.code ? { code: String(val.code) } : {})
    };
  }
  if (depth >= 2) return undefined;
  if (Array.isArray(val)) {
    const arr = val.slice(0, 8).map((v) => sanitizeValue(v, depth + 1)).filter((v) => v !== undefined);
    return arr.length > 0 ? arr : undefined;
  }
  if (typeof val === "object") {
    const out = {};
    let n = 0;
    for (const [k, v] of Object.entries(val)) {
      if (n >= 16) break;
      if (SENSITIVE_KEY_RE.test(k) && !isSafeNumericDiagField(k, v)) continue;
      const sv = sanitizeValue(v, depth + 1);
      if (sv !== undefined) {
        out[k] = sv;
        n += 1;
      }
    }
    return n > 0 ? out : undefined;
  }
  return undefined;
}

function rotateIfNeeded(logPath, maxBytes) {
  try {
    const st = fs.statSync(logPath);
    if (st.size < maxBytes) return;
    const archived = `${logPath}.1`;
    try {
      fs.rmSync(archived, { force: true });
    } catch {}
    try {
      fs.renameSync(logPath, archived);
    } catch {
      if (st.size >= maxBytes * 2) {
        try {
          fs.truncateSync(logPath, 0);
        } catch {}
      }
    }
  } catch {}
}

export function logDiag(comp, event, fields = {}, options = {}) {
  try {
    const effEnv = options.env || process.env;
    const cfg = options.config || getEffectiveConfig(effEnv);
    if (cfg && cfg.diagLog === false) return false;
    const dir = getDiagLogDir(options.dataDir, effEnv);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, "runtime.jsonl");
    const maxBytes =
      Number.isFinite(Number(cfg?.diagLogMaxBytes)) && Number(cfg.diagLogMaxBytes) >= 65536
        ? Math.floor(Number(cfg.diagLogMaxBytes))
        : DEFAULT_MAX_LOG_BYTES;
    rotateIfNeeded(logPath, maxBytes);

    const record = {
      ts: new Date().toISOString(),
      ver: APP_VERSION_LABEL,
      level: options.level || "info",
      comp: String(comp || "pulse"),
      event: String(event || "event"),
      pid: process.pid
    };
    if (fields && typeof fields === "object") {
      for (const [k, v] of Object.entries(fields)) {
        if (k === "ts" || k === "ver" || k === "level" || k === "comp" || k === "event" || k === "pid") continue;
        if (SENSITIVE_KEY_RE.test(k) && !isSafeNumericDiagField(k, v)) continue;
        const sv = sanitizeValue(v, 0);
        if (sv !== undefined) record[k] = sv;
      }
    }
    fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

export function logDiagError(comp, event, err, fields = {}, options = {}) {
  return logDiag(
    comp,
    event,
    {
      ...fields,
      err: err?.message || String(err || "unknown error"),
      ...(err?.code ? { errCode: String(err.code) } : {})
    },
    { ...options, level: "error" }
  );
}
