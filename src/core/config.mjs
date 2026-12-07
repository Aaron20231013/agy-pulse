import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_DEFAULTS = Object.freeze({
  dbPath: null,
  sessionStartSnapshot: true,
  cliFilter: true,
  readGuard: true,
  maxReadBytes: 46080,
  noiseMaxReadBytes: 16384,
  reviewMaxReadBytes: 131072,
  shellDumpMaxBytes: 24576,
  readDedup: true,
  readDedupMinBytes: 4096,
  readDedupMaxAgeMs: 1800000,
  readDedupMaxTokenDelta: 60000,
  readHeadOverwrite: true,
  readHeadMinBytes: 24576,
  readHeadMaxLines: 250,
  diffRead: true,
  diffReadMinBytes: 4096,
  diffReadMaxBytes: 6500,
  diffReadMaxTurns: 15,
  diffReadMaxAgeMs: 1800000,
  sensitiveFileGuard: "off",
  secretRedaction: true,
  outlineDb: true,
  idleWakeupGuard: "block",
  idleWakeupSpinCooldownSec: 180,
  imageGuardMinContextTokens: 150000,
  islandAutoLaunch: true,
  islandHostOnly: true,
  themeMode: "dark",
  locale: "auto",
  cacheTtlSec: null,
  pricingAutoFetch: true,
  pricingUrl: "",
  modelPricing: Object.freeze({}),
  diagLog: true,
  diagLogMaxBytes: 2 * 1024 * 1024,
  exemptExtensions: Object.freeze([]),
  exemptPaths: Object.freeze([])
});

const FIELD_SPECS = Object.freeze({
  dbPath: { env: "AGY_PULSE_DB_PATH", type: "string" },
  sessionStartSnapshot: { env: "AGY_PULSE_SESSION_START_SNAPSHOT", type: "bool" },
  cliFilter: { env: "AGY_PULSE_CLI_FILTER", type: "bool" },
  readGuard: { env: "AGY_PULSE_READ_GUARD", type: "bool" },
  maxReadBytes: { env: "AGY_PULSE_MAX_READ_BYTES", type: "int", min: 4096, max: 524288 },
  noiseMaxReadBytes: { env: "AGY_PULSE_NOISE_MAX_READ_BYTES", type: "int", min: 2048, max: 131072 },
  reviewMaxReadBytes: { env: "AGY_PULSE_REVIEW_MAX_READ_BYTES", type: "int", min: 16384, max: 1048576 },
  shellDumpMaxBytes: { env: "AGY_PULSE_SHELL_DUMP_MAX_BYTES", type: "int", min: 4096, max: 262144 },
  readDedup: { env: "AGY_PULSE_READ_DEDUP", type: "bool" },
  readDedupMinBytes: { env: "AGY_PULSE_READ_DEDUP_MIN_BYTES", type: "int", min: 512, max: 131072 },
  readDedupMaxAgeMs: { env: "AGY_PULSE_READ_DEDUP_MAX_AGE_MS", type: "int", min: 10000, max: 86400000 },
  readDedupMaxTokenDelta: { env: "AGY_PULSE_READ_DEDUP_MAX_TOKEN_DELTA", type: "int", min: 0, max: 500000 },
  readHeadOverwrite: { env: "AGY_PULSE_READ_HEAD_OVERWRITE", type: "bool" },
  readHeadMinBytes: { env: "AGY_PULSE_READ_HEAD_MIN_BYTES", type: "int", min: 4096, max: 131072 },
  readHeadMaxLines: { env: "AGY_PULSE_READ_HEAD_MAX_LINES", type: "int", min: 50, max: 800 },
  diffRead: { env: "AGY_PULSE_DIFF_READ", type: "bool" },
  diffReadMinBytes: { env: "AGY_PULSE_DIFF_READ_MIN_BYTES", type: "int", min: 512, max: 131072 },
  diffReadMaxBytes: { env: "AGY_PULSE_DIFF_READ_MAX_BYTES", type: "int", min: 1024, max: 32768 },
  diffReadMaxTurns: { env: "AGY_PULSE_DIFF_READ_MAX_TURNS", type: "int", min: 1, max: 200 },
  diffReadMaxAgeMs: { env: "AGY_PULSE_DIFF_READ_MAX_AGE_MS", type: "int", min: 10000, max: 86400000 },
  sensitiveFileGuard: { env: "AGY_PULSE_SENSITIVE_FILE_GUARD", type: "enum", values: ["off", "warn", "deny"] },
  secretRedaction: { env: "AGY_PULSE_SECRET_REDACTION", type: "bool" },
  outlineDb: { env: "AGY_PULSE_OUTLINE_DB", type: "bool" },
  idleWakeupGuard: { env: "AGY_PULSE_IDLE_WAKEUP_GUARD", type: "enum", values: ["off", "warn", "block"] },
  idleWakeupSpinCooldownSec: { env: "AGY_PULSE_IDLE_WAKEUP_COOLDOWN_SEC", type: "int", min: 10, max: 3600 },
  imageGuardMinContextTokens: { env: "AGY_PULSE_IMAGE_GUARD_MIN_TOKENS", type: "int", min: 0, max: 2000000 },
  islandAutoLaunch: { env: "AGY_PULSE_ISLAND_AUTO_LAUNCH", type: "bool" },
  islandHostOnly: { env: "AGY_PULSE_ISLAND_HOST_ONLY", type: "bool" },
  themeMode: { env: "AGY_PULSE_THEME_MODE", type: "enum", values: ["dark", "light", "auto"] },
  locale: { env: "AGY_PULSE_LOCALE", type: "enum", values: ["auto", "en", "zh"] },
  cacheTtlSec: { env: "AGY_PULSE_CACHE_TTL_SEC", type: "nullable_int", min: 30, max: 86400 },
  pricingAutoFetch: { env: "AGY_PULSE_PRICING_AUTO_FETCH", type: "bool" },
  pricingUrl: { env: "AGY_PULSE_PRICING_URL", type: "string" },
  diagLog: { env: "AGY_PULSE_DIAG_LOG", type: "bool" },
  diagLogMaxBytes: { env: "AGY_PULSE_DIAG_LOG_MAX_BYTES", type: "int", min: 65536, max: 20971520 }
});

export function getDataDir(env = process.env) {
  const override = env.AGY_PULSE_DATA_DIR;
  if (typeof override === "string" && override.trim()) {
    return path.resolve(override.trim());
  }
  const home =
    process.platform === "win32"
      ? env.USERPROFILE || env.HOME || os.homedir()
      : env.HOME || os.homedir();
  return path.join(home, ".agy-pulse");
}

export function getConfigPath(env = process.env) {
  const override = env.AGY_PULSE_CONFIG_PATH;
  if (typeof override === "string" && override.trim()) {
    return path.resolve(override.trim());
  }
  return path.join(getDataDir(env), "config.json");
}

export function resolveEffectiveLocale(localeMode = "auto", env = process.env) {
  const m = String(localeMode || "auto").trim().toLowerCase();
  if (m === "en" || m === "zh") return m;
  const envLang = String(env.LC_ALL || env.LC_MESSAGES || env.LANG || "").trim().toLowerCase();
  if (envLang && !/^(?:c|posix)(?:\.|$)/.test(envLang)) {
    if (/^zh(?:[_-]|$)/.test(envLang)) return "zh";
    if (/^[a-z]{2}(?:[_-]|$)/.test(envLang)) return "en";
  }
  try {
    const intlLoc = String(Intl.DateTimeFormat().resolvedOptions().locale || "").toLowerCase();
    if (intlLoc.startsWith("zh")) return "zh";
  } catch {}
  return "en";
}

export function resolveDefaultDbPath(env = process.env) {
  const cfg = getEffectiveConfig(env);
  if (cfg.dbPath && typeof cfg.dbPath === "string" && cfg.dbPath.trim()) {
    return path.resolve(cfg.dbPath.trim());
  }
  return path.join(getDataDir(env), "pulse.db");
}

function parseBool(raw) {
  if (typeof raw === "boolean") return raw;
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "1" || s === "true" || s === "yes" || s === "on") return true;
  if (s === "0" || s === "false" || s === "no" || s === "off") return false;
  return undefined;
}

function parseIntClamped(raw, min, max) {
  if (raw === null || raw === undefined || typeof raw === "boolean") return undefined;
  const s = typeof raw === "string" ? raw.trim() : raw;
  if (s === "") return undefined;
  const n = Number(s);
  if (!Number.isFinite(n)) return undefined;
  const i = Math.floor(n);
  if (Number.isFinite(min) && i < min) return min;
  if (Number.isFinite(max) && i > max) return max;
  return i;
}

function parseValue(raw, spec) {
  if (raw === undefined) return undefined;
  if (spec.type === "bool") return parseBool(raw);
  if (spec.type === "int") return parseIntClamped(raw, spec.min, spec.max);
  if (spec.type === "nullable_int") {
    if (raw === null) return null;
    const s = String(raw).trim().toLowerCase();
    if (s === "" || s === "auto" || s === "null") return null;
    return parseIntClamped(raw, spec.min, spec.max);
  }
  if (spec.type === "enum") {
    const s = String(raw ?? "").trim().toLowerCase();
    return spec.values.includes(s) ? s : undefined;
  }
  if (spec.type === "string") {
    return typeof raw === "string" ? raw.trim() : undefined;
  }
  return undefined;
}

let cachedPath = "";
let cachedMtime = -1;
let cachedSize = -1;
let cachedData = null;

function readRawConfig(env = process.env) {
  const cfgPath = getConfigPath(env);
  try {
    const st = fs.statSync(cfgPath);
    if (cfgPath === cachedPath && st.mtimeMs === cachedMtime && st.size === cachedSize && cachedData) {
      return cachedData;
    }
    const text = fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(text);
    cachedPath = cfgPath;
    cachedMtime = st.mtimeMs;
    cachedSize = st.size;
    cachedData = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    return cachedData;
  } catch {
    cachedPath = cfgPath;
    cachedMtime = -1;
    cachedSize = -1;
    cachedData = {};
    return cachedData;
  }
}

export function getEffectiveConfig(env = process.env) {
  const fileData = readRawConfig(env);
  const cfg = {
    ...CONFIG_DEFAULTS,
    exemptExtensions: [],
    exemptPaths: [],
    modelPricing: {}
  };

  for (const [key, spec] of Object.entries(FIELD_SPECS)) {
    if (Object.prototype.hasOwnProperty.call(fileData, key)) {
      const v = parseValue(fileData[key], spec);
      if (v !== undefined) cfg[key] = v;
    }
    const envRaw = env[spec.env];
    if (envRaw !== undefined && envRaw !== "") {
      const v = parseValue(envRaw, spec);
      if (v !== undefined) cfg[key] = v;
    }
  }

  for (const arrKey of ["exemptExtensions", "exemptPaths"]) {
    if (Array.isArray(fileData[arrKey])) {
      cfg[arrKey] = fileData[arrKey]
        .filter((x) => typeof x === "string" && x.trim())
        .map((x) => x.trim());
    }
  }

  if (fileData.modelPricing && typeof fileData.modelPricing === "object" && !Array.isArray(fileData.modelPricing)) {
    cfg.modelPricing = { ...fileData.modelPricing };
  }

  return cfg;
}

export function updateConfigFile(patch = {}, env = process.env) {
  const cfgPath = getConfigPath(env);
  let existing = {};
  try {
    const raw = fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid JSON object in ${cfgPath}`);
    }
    existing = parsed;
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }

  const next = { ...existing, ...patch };
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const tmpPath = `${cfgPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const body = `${JSON.stringify(next, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, body, "utf8");
    try {
      fs.renameSync(tmpPath, cfgPath);
    } catch (err) {
      if (process.platform === "win32" && err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
        fs.writeFileSync(cfgPath, body, "utf8");
      } else {
        throw err;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }

  cachedPath = "";
  cachedMtime = -1;
  cachedSize = -1;
  cachedData = null;
  return getEffectiveConfig(env);
}
