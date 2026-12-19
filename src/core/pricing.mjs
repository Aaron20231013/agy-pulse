import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { getDataDir } from "./config.mjs";
import { logDiag, logDiagError } from "./diag-log.mjs";
import { createLruCache, getFileStamp, writeFileAtomicSync } from "./fs-utils.mjs";
import { APP_VERSION } from "./version.mjs";

export const DEFAULT_PRICING_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FAIL_COOLDOWN_MS = 10 * 60 * 1000;
const REMOTE_TIMEOUT_MS = 8000;
const MAX_REMOTE_BYTES = 16 * 1024 * 1024;

/**
 * Built-in baseline API pricing (USD per 1M tokens, verified 2026-12 against official / LiteLLM tables).
 * Models present here resolve immediately with zero network requests; unknown models trigger a
 * non-blocking remote lookup into `~/.agy-pulse/pricing-cache.json`.
 */
export const BUILTIN_PRICING = Object.freeze({
  // Google Gemini 4
  "gemini-4-neon": Object.freeze({ in: 3.0, out: 15.0, cacheRead: 0.15 }),
  "gemini-4-argon": Object.freeze({ in: 4.0, out: 20.0, cacheRead: 0.2 }),
  "gemini-4-carbon": Object.freeze({ in: 4.0, out: 20.0, cacheRead: 0.2 }),
  "gemini-4-hydrogen": Object.freeze({ in: 1.5, out: 7.5, cacheRead: 0.075 }),
  "gemini-helium": Object.freeze({ in: 1.5, out: 7.5, cacheRead: 0.075 }),
  "gemini-4-helium-eap": Object.freeze({ in: 1.5, out: 7.5, cacheRead: 0.075 }),
  "gemini-4-live": Object.freeze({ in: 0.75, out: 4.5, cacheRead: 0.075 }),

  // Google Gemini 3.x
  "gemini-3.1-pro": Object.freeze({ in: 2.0, out: 12.0, cacheRead: 0.2, in200k: 4.0, out200k: 18.0, cacheRead200k: 0.4 }),
  "gemini-3-pro": Object.freeze({ in: 2.0, out: 12.0, cacheRead: 0.2, in200k: 4.0, out200k: 18.0, cacheRead200k: 0.4 }),
  "gemini-3.8-flash": Object.freeze({ in: 0.75, out: 3.75, cacheRead: 0.075 }),
  "gemini-3.7-flash": Object.freeze({ in: 0.75, out: 3.75, cacheRead: 0.075 }),
  "gemini-3.6-flash": Object.freeze({ in: 0.75, out: 3.75, cacheRead: 0.075 }),
  "gemini-3.5-flash": Object.freeze({ in: 1.5, out: 9.0, cacheRead: 0.15 }),
  "gemini-3.5-flash-lite": Object.freeze({ in: 0.3, out: 2.5, cacheRead: 0.03 }),
  "gemini-3.1-flash-lite": Object.freeze({ in: 0.25, out: 1.5, cacheRead: 0.025 }),
  "gemini-3.1-flash": Object.freeze({ in: 0.5, out: 3.0, cacheRead: 0.05 }),

  // Google Gemini 2.5
  "gemini-2.5-pro": Object.freeze({ in: 1.25, out: 10.0, cacheRead: 0.125, in200k: 2.5, out200k: 15.0, cacheRead200k: 0.25 }),
  "gemini-2.5-flash": Object.freeze({ in: 0.3, out: 2.5, cacheRead: 0.03 }),
  "gemini-2.5-flash-lite": Object.freeze({ in: 0.1, out: 0.4, cacheRead: 0.01 }),

  // Anthropic Claude 5.x & 4.x
  "claude-opus-5-5": Object.freeze({ in: 4.0, out: 20.0, cacheRead: 0.2 }),
  "claude-opus-5": Object.freeze({ in: 5.0, out: 25.0, cacheRead: 0.5 }),
  "claude-sonnet-5-5": Object.freeze({ in: 2.0, out: 10.0, cacheRead: 0.1 }),
  "claude-sonnet-5": Object.freeze({ in: 2.0, out: 10.0, cacheRead: 0.2 }),
  "claude-haiku-5-5": Object.freeze({ in: 0.1, out: 0.5, cacheRead: 0.01 }),
  "claude-opus-4-8": Object.freeze({ in: 5.0, out: 25.0, cacheRead: 0.5 }),
  "claude-opus-4-7": Object.freeze({ in: 5.0, out: 25.0, cacheRead: 0.5 }),
  "claude-opus-4-6": Object.freeze({ in: 5.0, out: 25.0, cacheRead: 0.5 }),
  "claude-opus-4-5": Object.freeze({ in: 5.0, out: 25.0, cacheRead: 0.5 }),
  "claude-opus-4-1": Object.freeze({ in: 15.0, out: 75.0, cacheRead: 1.5 }),
  "claude-opus-4": Object.freeze({ in: 15.0, out: 75.0, cacheRead: 1.5 }),
  "claude-sonnet-4-6": Object.freeze({ in: 3.0, out: 15.0, cacheRead: 0.3 }),
  "claude-sonnet-4-5": Object.freeze({ in: 3.0, out: 15.0, cacheRead: 0.3, in200k: 6.0, out200k: 22.5, cacheRead200k: 0.6 }),
  "claude-sonnet-4": Object.freeze({ in: 3.0, out: 15.0, cacheRead: 0.3 }),
  "claude-haiku-4-5": Object.freeze({ in: 1.0, out: 5.0, cacheRead: 0.1 }),

  // OpenAI
  "gpt-5": Object.freeze({ in: 1.25, out: 10.0, cacheRead: 0.125 }),
  "gpt-5-mini": Object.freeze({ in: 0.25, out: 2.0, cacheRead: 0.025 }),
  "gpt-5-nano": Object.freeze({ in: 0.05, out: 0.4, cacheRead: 0.005 }),
  "o3": Object.freeze({ in: 2.0, out: 8.0, cacheRead: 0.5 }),
  "o4-mini": Object.freeze({ in: 1.1, out: 4.4, cacheRead: 0.275 })
});

const VARIANT_SUFFIX_RE =
  /(?:-(?:xhigh|high|medium|low|minimal|tiered|thinking|extended-thinking|preview|customtools|latest|cyber-permissive|cyber|chat|1m|fast|beta|20\d{6}|v\d+:\d+))+$/i;

function parseOptionalNumber(raw) {
  if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function sanitizeEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const inp = parseOptionalNumber(raw.in ?? raw.input);
  const out = parseOptionalNumber(raw.out ?? raw.output);
  if (!Number.isFinite(inp) || inp < 0 || !Number.isFinite(out) || out < 0) return null;
  const crRaw = parseOptionalNumber(raw.cacheRead ?? raw.cache_read);
  const cr = Number.isFinite(crRaw) && crRaw >= 0 ? crRaw : Number((inp * 0.1).toFixed(4));
  const entry = { in: inp, out, cacheRead: cr };
  const in200k = parseOptionalNumber(raw.in200k);
  const out200k = parseOptionalNumber(raw.out200k);
  const cr200k = parseOptionalNumber(raw.cacheRead200k);
  if (Number.isFinite(in200k) && in200k > 0) entry.in200k = in200k;
  if (Number.isFinite(out200k) && out200k > 0) entry.out200k = out200k;
  if (Number.isFinite(cr200k) && cr200k >= 0) entry.cacheRead200k = cr200k;
  return entry;
}

export function buildModelCandidates(rawModel = "") {
  const s = String(rawModel || "").trim().toLowerCase();
  if (!s || s === "unknown" || s === "waiting") return [];
  const noProv = s.replace(/^(?:google|gemini|anthropic|openai|vertex_ai|bedrock|openrouter\/google|openrouter\/anthropic)\//, "");
  const out = [];
  const push = (v) => {
    const clean = String(v || "").trim().replace(/-+$/, "");
    if (clean && !out.includes(clean)) out.push(clean);
  };

  push(s);
  push(noProv);
  const stripped = noProv.replace(VARIANT_SUFFIX_RE, "");
  push(stripped);
  // Normalize Claude dotted version (claude-sonnet-5.5 -> claude-sonnet-5-5)
  if (/^claude-/.test(stripped)) {
    push(stripped.replace(/(\d)\.(\d)/g, "$1-$2"));
  }
  // Normalize Gemini dashed version (gemini-3-1-pro -> gemini-3.1-pro)
  if (/^gemini-/.test(stripped)) {
    push(stripped.replace(/^gemini-(\d)-(\d)/, "gemini-$1.$2"));
  }
  return out;
}

function lookupInMap(candidates, table) {
  if (!table || typeof table !== "object") return null;
  for (const cand of candidates) {
    if (Object.prototype.hasOwnProperty.call(table, cand)) {
      const clean = sanitizeEntry(table[cand]);
      if (clean) return { key: cand, pricing: clean };
    }
  }
  return null;
}

export function getPricingCacheStamp(dataDir = null, env = process.env) {
  return getFileStamp(getCachePath(dataDir, env)) || "0";
}

function getCachePath(dataDir, env = process.env) {
  const dir = dataDir ? path.resolve(dataDir) : getDataDir(env);
  return path.join(dir, "pricing-cache.json");
}

const memCacheByPath = createLruCache(16);
const fetchStateByPath = createLruCache(16);

function readRemoteCache(cachePath) {
  try {
    const st = fs.statSync(cachePath);
    const prev = memCacheByPath.get(cachePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
      return prev.data;
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const data = {
      fetchedAtMs: Number(parsed?.fetchedAtMs || 0),
      sourceUrl: String(parsed?.sourceUrl || ""),
      models: parsed?.models && typeof parsed.models === "object" ? parsed.models : {}
    };
    memCacheByPath.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, data });
    return data;
  } catch {
    return null;
  }
}

function writeRemoteCache(cachePath, payload) {
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  writeFileAtomicSync(cachePath, body, { encoding: "utf8" });
  memCacheByPath.delete(cachePath);
}

function isPrivateIpv4(p) {
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
  if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
  if (p[0] >= 224) return true;
  return false;
}

function parseIpv6ToHextets(addr) {
  let s = addr;
  const lastColon = s.lastIndexOf(":");
  if (lastColon !== -1 && s.slice(lastColon + 1).includes(".")) {
    const v4 = s.slice(lastColon + 1);
    if (net.isIP(v4) !== 4) return null;
    const p = v4.split(".").map(Number);
    const h1 = ((p[0] << 8) | p[1]).toString(16);
    const h2 = ((p[2] << 8) | p[3]).toString(16);
    s = `${s.slice(0, lastColon)}:${h1}:${h2}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right];
  if (full.length !== 8) return null;
  const nums = full.map((h) => parseInt(h, 16));
  return nums.every((n) => Number.isFinite(n) && n >= 0 && n <= 0xffff) ? nums : null;
}

function isPrivateOrReservedIp(ip) {
  const s = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!s) return true;
  const v = net.isIP(s);
  if (v === 4) {
    return isPrivateIpv4(s.split(".").map(Number));
  }
  if (v === 6) {
    const h = parseIpv6ToHextets(s);
    if (!h) return true;
    const allZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    if (allZeroPrefix && h[5] === 0) return true;
    if (allZeroPrefix && h[5] === 0xffff) {
      return isPrivateIpv4([(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff]);
    }
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    if ((h[0] & 0xffc0) === 0xfe80) return true;
    if ((h[0] & 0xffc0) === 0xfec0) return true;
    if ((h[0] & 0xff00) === 0xff00) return true;
    if (h[0] === 0x0064 && h[1] === 0xff9b) return true;
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
    if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) return true;
    if (h[0] === 0x2002) return true;
    return false;
  }
  return true;
}

function isLoopbackHost(hostname) {
  return /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(String(hostname || "").trim());
}

function sanitizeUrlForLog(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return "invalid_url";
  }
}

async function validatePricingUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  if (u.protocol === "http:") return isLoopbackHost(u.hostname);
  if (u.protocol !== "https:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isLoopbackHost(host)) return false;
  if (net.isIP(host)) return !isPrivateOrReservedIp(host);
  try {
    const addrs = await dns.lookup(host, { all: true });
    if (!Array.isArray(addrs) || addrs.length === 0) return false;
    return addrs.every((a) => !isPrivateOrReservedIp(a.address));
  } catch {
    return false;
  }
}

async function readResponseTextBounded(res, maxBytes) {
  const cl = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(cl) && cl > maxBytes) throw new Error("pricing_payload_too_large");
  if (!res.body || typeof res.body.getReader !== "function") {
    const txt = await res.text();
    if (Buffer.byteLength(txt, "utf8") > maxBytes) throw new Error("pricing_payload_too_large");
    return txt;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("pricing_payload_too_large");
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function parseLiteLlmPricingTable(rawObj) {
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) return {};
  const result = {};
  const priority = new Map();

  for (const [rawKey, v] of Object.entries(rawObj)) {
    if (!v || typeof v !== "object") continue;
    const inPerTok = parseOptionalNumber(v.input_cost_per_token);
    const outPerTok = parseOptionalNumber(v.output_cost_per_token);
    if (!Number.isFinite(inPerTok) || inPerTok < 0 || !Number.isFinite(outPerTok) || outPerTok < 0) continue;
    if (inPerTok === 0 && outPerTok === 0) continue;

    // Prioritize official/first-party keys over third-party resellers
    let rank = 0;
    let baseKey = rawKey.toLowerCase();
    if (!baseKey.includes("/")) {
      rank = 4;
    } else if (/^(?:gemini|anthropic|openai)\//.test(baseKey)) {
      rank = 3;
      baseKey = baseKey.replace(/^(?:gemini|anthropic|openai)\//, "");
    } else if (/^vertex_ai\//.test(baseKey)) {
      rank = 2;
      baseKey = baseKey.replace(/^vertex_ai\//, "");
    } else {
      continue;
    }

    if (!/^(?:gemini-|claude-|gpt-|o[134](?:-|$))/.test(baseKey)) continue;
    if (/(?:batch|audio|tts|image|embedding|moderation|realtime|transcribe)/.test(baseKey)) continue;

    const toPerM = (x) => Number((x * 1e6).toFixed(4));
    const crPerTok = parseOptionalNumber(v.cache_read_input_token_cost);
    const entry = {
      in: toPerM(inPerTok),
      out: toPerM(outPerTok),
      cacheRead: Number.isFinite(crPerTok) && crPerTok >= 0 ? toPerM(crPerTok) : toPerM(inPerTok * 0.1)
    };
    const in200k = parseOptionalNumber(v.input_cost_per_token_above_200k_tokens);
    if (Number.isFinite(in200k) && in200k > 0) entry.in200k = toPerM(in200k);
    const out200k = parseOptionalNumber(v.output_cost_per_token_above_200k_tokens);
    if (Number.isFinite(out200k) && out200k > 0) entry.out200k = toPerM(out200k);
    const cr200k = parseOptionalNumber(v.cache_read_input_token_cost_above_200k_tokens);
    if (Number.isFinite(cr200k) && cr200k >= 0) entry.cacheRead200k = toPerM(cr200k);

    const keysToStore = [baseKey];
    const stripped = baseKey.replace(VARIANT_SUFFIX_RE, "");
    if (stripped && stripped !== baseKey) keysToStore.push(stripped);

    for (const k of keysToStore) {
      const prevRank = priority.get(k) || 0;
      const effRank = k === baseKey ? rank + 0.5 : rank;
      if (effRank > prevRank) {
        priority.set(k, effRank);
        result[k] = entry;
      }
    }
  }
  return result;
}

export async function refreshRemotePricingCache({
  dataDir = null,
  env = process.env,
  pricingUrl = DEFAULT_PRICING_URL
} = {}) {
  const url = String(pricingUrl || DEFAULT_PRICING_URL).trim();
  const safeUrl = sanitizeUrlForLog(url);
  const cachePath = getCachePath(dataDir, env);
  const state = fetchStateByPath.get(cachePath) || { inFlight: null, lastFailMs: 0 };
  fetchStateByPath.set(cachePath, state);
  if (state.inFlight) return state.inFlight;

  const task = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS);
    try {
      if (!(await validatePricingUrl(url))) {
        state.lastFailMs = Date.now();
        logDiag(
          "pricing",
          "remote_url_rejected",
          { url: safeUrl },
          { level: "warn", dataDir: dataDir || getDataDir(env), env }
        );
        return { ok: false, error: "invalid_pricing_url" };
      }
      const res = await fetch(url, {
        method: "GET",
        redirect: "error",
        headers: { Accept: "application/json", "User-Agent": `agy-pulse/${APP_VERSION}` },
        signal: controller.signal
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const text = await readResponseTextBounded(res, MAX_REMOTE_BYTES);
      const parsed = JSON.parse(text);
      const models = parseLiteLlmPricingTable(parsed);
      const count = Object.keys(models).length;
      if (count === 0) {
        throw new Error("pricing_table_empty");
      }
      writeRemoteCache(cachePath, {
        fetchedAtMs: Date.now(),
        sourceUrl: safeUrl,
        models
      });
      state.lastFailMs = 0;
      logDiag("pricing", "remote_cache_updated", { count, url: safeUrl }, { dataDir: dataDir || getDataDir(env), env });
      return { ok: true, count };
    } catch (err) {
      state.lastFailMs = Date.now();
      logDiagError("pricing", "remote_fetch_failed", err, { url: safeUrl }, { dataDir: dataDir || getDataDir(env), env });
      return { ok: false, error: err?.message || "fetch_failed" };
    } finally {
      clearTimeout(timer);
      state.inFlight = null;
    }
  })();

  state.inFlight = task;
  return task;
}

function maybeTriggerRemoteRefresh({ dataDir, env, config, cache }) {
  if (config?.pricingAutoFetch === false) return false;
  if (env?.AGY_PULSE_NO_NETWORK === "1") return false;
  const cachePath = getCachePath(dataDir, env);
  const state = fetchStateByPath.get(cachePath) || { inFlight: null, lastFailMs: 0 };
  if (state.inFlight) return true;
  const now = Date.now();
  if (state.lastFailMs > 0 && now - state.lastFailMs < FAIL_COOLDOWN_MS) return false;
  if (cache && cache.fetchedAtMs > 0 && now - cache.fetchedAtMs < CACHE_TTL_MS) return false;

  const url = String(config?.pricingUrl || DEFAULT_PRICING_URL).trim();
  logDiag("pricing", "remote_fetch_start", { url: sanitizeUrlForLog(url) }, { dataDir: dataDir || getDataDir(env), config, env });
  refreshRemotePricingCache({ dataDir, env, pricingUrl: url }).catch(() => {});
  return true;
}

function resolveFamilyFallback(rawModel = "") {
  const m = String(rawModel || "").toLowerCase();
  if (/opus/.test(m)) return { in: 5.0, out: 25.0, cacheRead: 0.5 };
  if (/haiku/.test(m)) return { in: 1.0, out: 5.0, cacheRead: 0.1 };
  if (/claude|sonnet/.test(m)) return { in: 3.0, out: 15.0, cacheRead: 0.3 };
  if (/flash-lite/.test(m)) return { in: 0.25, out: 1.5, cacheRead: 0.025 };
  if (/flash|hydrogen|helium/.test(m)) return { in: 1.0, out: 5.0, cacheRead: 0.1 };
  if (/argon|carbon/.test(m)) return { in: 4.0, out: 20.0, cacheRead: 0.2 };
  if (/gemini-4|neon/.test(m)) return { in: 3.0, out: 15.0, cacheRead: 0.15 };
  if (/gemini/.test(m)) return { in: 2.0, out: 12.0, cacheRead: 0.2 };
  if (/gpt-5-mini|o4-mini/.test(m)) return { in: 0.5, out: 3.0, cacheRead: 0.05 };
  return { in: 2.0, out: 10.0, cacheRead: 0.2 };
}

/**
 * Resolution order:
 * 1. User `config.modelPricing` overrides
 * 2. Built-in project table (`BUILTIN_PRICING`) — zero network requests
 * 3. Local remote cache (`~/.agy-pulse/pricing-cache.json`)
 * 4. Trigger non-blocking remote lookup (if enabled) + temporary family fallback
 */
export function resolveModelPricing(
  modelName = "",
  { config = {}, dataDir = null, env = process.env, allowRemoteFetch = false } = {}
) {
  const candidates = buildModelCandidates(modelName);

  // 1. User config override
  if (config?.modelPricing && typeof config.modelPricing === "object") {
    const customTable = {};
    for (const [k, v] of Object.entries(config.modelPricing)) {
      customTable[String(k).trim().toLowerCase()] = v;
    }
    const hit = lookupInMap(candidates, customTable);
    if (hit) {
      return { pricing: hit.pricing, source: "config", matchedKey: hit.key, known: true, remoteFetchPending: false };
    }
  }

  // 2. Built-in project pricing table (exact/normalized match -> zero network calls)
  const builtinHit = lookupInMap(candidates, BUILTIN_PRICING);
  if (builtinHit) {
    return {
      pricing: builtinHit.pricing,
      source: "builtin",
      matchedKey: builtinHit.key,
      known: true,
      remoteFetchPending: false
    };
  }

  // 3. Cached remote official/LiteLLM pricing table
  const cachePath = getCachePath(dataDir, env);
  const cache = readRemoteCache(cachePath);
  if (cache?.models) {
    const remoteHit = lookupInMap(candidates, cache.models);
    if (remoteHit) {
      return {
        pricing: remoteHit.pricing,
        source: "remote_cache",
        matchedKey: remoteHit.key,
        known: true,
        remoteFetchPending: false
      };
    }
  }

  // 4. Unknown model -> trigger non-blocking official/remote fetch if allowed
  let remoteFetchPending = false;
  if (allowRemoteFetch && candidates.length > 0) {
    remoteFetchPending = maybeTriggerRemoteRefresh({ dataDir, env, config, cache });
  }

  return {
    pricing: resolveFamilyFallback(modelName),
    source: "fallback",
    matchedKey: candidates[0] || "default",
    known: false,
    remoteFetchPending
  };
}

export function computeTurnCostUsd(
  { totalInput = 0, cachedTokens = 0, uncachedTokens = 0, outputTokens = 0, cacheCreate5m = 0, cacheCreate1h = 0 } = {},
  pricing
) {
  if (!pricing) return { spentUsd: 0, cacheSavedUsd: 0 };
  const over200k = Number(totalInput || 0) > 200000;
  const inPrice = over200k && Number.isFinite(pricing.in200k) ? pricing.in200k : Number(pricing.in || 0);
  const outPrice = over200k && Number.isFinite(pricing.out200k) ? pricing.out200k : Number(pricing.out || 0);
  const crPrice =
    over200k && Number.isFinite(pricing.cacheRead200k)
      ? pricing.cacheRead200k
      : over200k && Number.isFinite(pricing.in200k) && pricing.in > 0
        ? Number(pricing.cacheRead || 0) * (pricing.in200k / pricing.in)
        : Number(pricing.cacheRead || 0);

  const u = Math.max(0, Number(uncachedTokens || 0));
  const c = Math.max(0, Number(cachedTokens || 0));
  const o = Math.max(0, Number(outputTokens || 0));
  // uncachedTokens already includes cacheCreate5m/cacheCreate1h at 1.0x; add Anthropic's
  // +0.25x (5m -> 1.25x total) and +1.0x (1h -> 2.0x total) cache creation surcharges when present.
  const cw5 = Math.max(0, Number(cacheCreate5m || 0));
  const cw1 = Math.max(0, Number(cacheCreate1h || 0));
  const cacheWriteSurcharge = (cw5 * inPrice * 0.25 + cw1 * inPrice * 1.0) / 1e6;

  const spentUsd = (u * inPrice + c * crPrice + o * outPrice) / 1e6 + cacheWriteSurcharge;
  const cacheSavedUsd = (c * Math.max(0, inPrice - crPrice)) / 1e6;
  return { spentUsd, cacheSavedUsd };
}

export function computeInputTokensCostUsd(tokens, pricing, { over200k = false } = {}) {
  if (!pricing) return 0;
  const n = Math.max(0, Number(tokens || 0));
  if (n <= 0) return 0;
  const inPrice = over200k && Number.isFinite(pricing.in200k) ? pricing.in200k : Number(pricing.in || 0);
  return (n * inPrice) / 1e6;
}
