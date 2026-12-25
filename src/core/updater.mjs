import { spawnSync } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { getDataDir, getEffectiveConfig } from "./config.mjs";
import { logDiag, logDiagError } from "./diag-log.mjs";
import { createLruCache, writeFileAtomicSync } from "./fs-utils.mjs";
import { APP_VERSION, formatVersionLabel } from "./version.mjs";
import { installPlugin, resolvePluginInstallDir } from "../cli/install.mjs";

export const UPDATE_REPO = "Aaron20231013/agy-pulse";
export const DEFAULT_RELEASE_API_URL = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
export const DEFAULT_RELEASES_PAGE_URL = `https://github.com/${UPDATE_REPO}/releases`;
export const DEFAULT_UPDATE_COMMAND = "git pull && npm run install:plugin";

const ALLOWED_REMOTE_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com"
]);

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FAIL_COOLDOWN_MS = 30 * 60 * 1000;
const API_TIMEOUT_MS = 8000;
const DOWNLOAD_TIMEOUT_MS = 30000;
const MAX_API_BYTES = 512 * 1024;
const MAX_ARCHIVE_BYTES = 15 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 2000;
const MAX_REDIRECTS = 3;
const VALID_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const cacheByPath = createLruCache(16);
const runtimeStateByDir = createLruCache(16);

function getRuntimeState(dataDir) {
  let state = runtimeStateByDir.get(dataDir);
  if (!state) {
    state = { checkInFlight: null, updateInFlight: null, lastFailMs: 0, lastError: "" };
    runtimeStateByDir.set(dataDir, state);
  }
  return state;
}

export function parseSemver(raw) {
  const m = SEMVER_RE.exec(String(raw || "").trim());
  if (!m) return null;
  const pre = m[4]
    ? m[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre,
    normalized: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? `-${m[4]}` : ""}`
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x > y ? 1 : -1;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function isPrivateOrReservedIpv4(ip, { allowFakeIp = false } = {}) {
  const parts = ip.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return !allowFakeIp;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Hextets(raw) {
  const clean = String(raw || "").trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (!clean || net.isIP(clean) !== 6) return null;
  let normalized = clean;
  const lastColon = normalized.lastIndexOf(":");
  const tail = lastColon >= 0 ? normalized.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    if (net.isIP(tail) !== 4) return null;
    const octets = tail.split(".").map((x) => Number(x));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const full = halves.length === 2 ? [...left, ...Array(missing).fill("0"), ...right] : left;
  if (full.length !== 8) return null;
  const nums = full.map((part) => parseInt(part, 16));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return nums;
}

function isPrivateOrReservedIp(rawIp, { allowFakeIp = false } = {}) {
  const ip = String(rawIp || "").trim().replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const ver = net.isIP(ip);
  if (ver === 4) return isPrivateOrReservedIpv4(ip, { allowFakeIp });
  if (ver === 6) {
    const h = parseIpv6Hextets(ip);
    if (!h) return true;
    const isZeroPrefix = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
    if (isZeroPrefix && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
    if (isZeroPrefix && (h[5] === 0xffff || h[5] === 0)) {
      const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
      return isPrivateOrReservedIpv4(v4, { allowFakeIp });
    }
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      const v4 = `${(h[6] >> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >> 8) & 0xff}.${h[7] & 0xff}`;
      return isPrivateOrReservedIpv4(v4, { allowFakeIp });
    }
    // Allow sing-box/Clash IPv6 Fake-IP pool (fc00::/18) only for strict HTTPS allowlisted hosts
    if (allowFakeIp && h[0] === 0xfc00 && (h[1] & 0xc000) === 0) return false;
    if ((h[0] & 0xfe00) === 0xfc00) return true;
    if ((h[0] & 0xffc0) === 0xfe80) return true;
    if ((h[0] & 0xffc0) === 0xfec0) return true;
    if ((h[0] & 0xff00) === 0xff00) return true;
    if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) return true;
    if (h[0] === 0x2002) return true;
    return false;
  }
  return true;
}

function isLoopbackHost(hostname) {
  return /^(?:127\.0\.0\.1|localhost|\[::1\]|::1)$/i.test(String(hostname || "").trim());
}

export async function validateUpdateUrl(rawUrl, { allowLoopback = false } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    return false;
  }
  if (u.username || u.password) return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (u.protocol === "http:") {
    return Boolean(allowLoopback && isLoopbackHost(host));
  }
  if (u.protocol !== "https:") return false;
  if (isLoopbackHost(host)) return Boolean(allowLoopback);
  if (!ALLOWED_REMOTE_HOSTS.has(host)) return false;
  if (net.isIP(host)) return false;
  try {
    const addrs = await dns.lookup(host, { all: true });
    if (!Array.isArray(addrs) || addrs.length === 0) return false;
    return addrs.every((a) => !isPrivateOrReservedIp(a.address, { allowFakeIp: true }));
  } catch {
    return false;
  }
}

async function readResponseBufferBounded(res, maxBytes, errCode) {
  const cl = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(cl) && cl > maxBytes) throw new Error(errCode);
  if (!res.body || typeof res.body.getReader !== "function") {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error(errCode);
    return Buffer.from(ab);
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
        throw new Error(errCode);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchBoundedWithRedirects(startUrl, { headers = {}, maxBytes, timeoutMs, allowLoopback = false, errPrefix = "update" }) {
  let currentUrl = String(startUrl || "").trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!(await validateUpdateUrl(currentUrl, { allowLoopback }))) {
        throw new Error(`${errPrefix}_url_rejected`);
      }
      const res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent": `agy-pulse/${APP_VERSION}`,
          ...headers
        },
        signal: controller.signal
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        await res.body?.cancel?.().catch(() => {});
        if (!loc) throw new Error(`${errPrefix}_invalid_redirect`);
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error(`${errPrefix}_http_${res.status}`);
      }
      return await readResponseBufferBounded(res, maxBytes, `${errPrefix}_payload_too_large`);
    }
    throw new Error(`${errPrefix}_too_many_redirects`);
  } finally {
    clearTimeout(timer);
  }
}

function getCachePath(dataDir, env = process.env) {
  const dir = dataDir ? path.resolve(dataDir) : getDataDir(env);
  return path.join(dir, "update-cache.json");
}

function readUpdateCache(cachePath) {
  try {
    const st = fs.statSync(cachePath);
    const prev = cacheByPath.get(cachePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
      return prev.data;
    }
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    const data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    cacheByPath.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, data });
    return data;
  } catch {
    return null;
  }
}

function writeUpdateCache(cachePath, payload) {
  writeFileAtomicSync(cachePath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8" });
  cacheByPath.delete(cachePath);
}

function summarizeReleaseNotes(rawBody) {
  const lines = String(rawBody || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^#{1,6}\s+/.test(line) && !/^```/.test(line))
    .map((line) => line.replace(/^[-*]\s+/, "• ").replace(/\*\*/g, "").replace(/`/g, ""));
  if (lines.length === 0) return "";
  const joined = lines.slice(0, 4).join("\n");
  return joined.length > 360 ? `${joined.slice(0, 357)}...` : joined;
}

export function readInstalledPluginVersion(env = process.env) {
  try {
    const manifestPath = path.join(resolvePluginInstallDir(env), "plugin.json");
    if (!fs.existsSync(manifestPath)) return "";
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return String(parsed?.version || "").trim();
  } catch {
    return "";
  }
}

function buildArchiveUrl(tag, { tarballUrl = "", allowLoopback = false } = {}) {
  const cleanTag = String(tag || "").trim();
  if (!VALID_TAG_RE.test(cleanTag)) return "";
  if (allowLoopback && tarballUrl) {
    return String(tarballUrl).trim();
  }
  return `https://github.com/${UPDATE_REPO}/archive/refs/tags/${encodeURIComponent(cleanTag)}.tar.gz`;
}

function sanitizeReleaseUrl(rawUrl, tag) {
  const cleanTag = String(tag || "").trim();
  const fallback = VALID_TAG_RE.test(cleanTag)
    ? `https://github.com/${UPDATE_REPO}/releases/tag/${encodeURIComponent(cleanTag)}`
    : DEFAULT_RELEASES_PAGE_URL;
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol === "https:" && u.hostname.toLowerCase() === "github.com") {
      return u.toString();
    }
  } catch {}
  return fallback;
}

export function getUpdateSnapshot({
  currentVersion = APP_VERSION,
  dataDir = null,
  env = process.env,
  config = null,
  allowAutoCheck = false,
  releaseApiUrl = DEFAULT_RELEASE_API_URL
} = {}) {
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : getDataDir(env);
  const cfg = config || getEffectiveConfig(env);
  const cachePath = getCachePath(resolvedDataDir, env);
  const cached = readUpdateCache(cachePath) || {};
  const state = getRuntimeState(resolvedDataDir);
  const installedVersion = readInstalledPluginVersion(env);
  const effectiveVersion =
    installedVersion && compareSemver(installedVersion, currentVersion) > 0 ? installedVersion : currentVersion;
  const pendingRestart = Boolean(installedVersion && compareSemver(installedVersion, currentVersion) > 0);
  const latestVersion = String(cached.latestVersion || "").trim();
  const latestTag = String(cached.latestTag || "").trim();
  const hasUpdate = Boolean(latestVersion && compareSemver(latestVersion, effectiveVersion) > 0);
  const checkedAtMs = Number(cached.checkedAtMs || 0);
  const nowMs = Date.now();

  if (
    allowAutoCheck &&
    cfg.updateAutoCheck !== false &&
    env.AGY_PULSE_NO_NETWORK !== "1" &&
    !state.checkInFlight &&
    !state.updateInFlight &&
    (!checkedAtMs || nowMs - checkedAtMs >= CACHE_TTL_MS) &&
    (!state.lastFailMs || nowMs - state.lastFailMs >= FAIL_COOLDOWN_MS)
  ) {
    checkForUpdate({
      currentVersion,
      dataDir: resolvedDataDir,
      env,
      config: cfg,
      releaseApiUrl,
      force: false
    }).catch(() => {});
  }

  return {
    currentVersion,
    currentLabel: formatVersionLabel(currentVersion),
    installedVersion: installedVersion || currentVersion,
    installedLabel: formatVersionLabel(installedVersion || currentVersion),
    latestVersion,
    latestLabel: latestVersion ? formatVersionLabel(latestVersion) : "",
    latestTag,
    releaseUrl: sanitizeReleaseUrl(cached.releaseUrl, latestTag),
    notes: String(cached.notes || ""),
    publishedAt: String(cached.publishedAt || ""),
    checkedAtMs,
    hasUpdate,
    pendingRestart,
    checking: Boolean(state.checkInFlight),
    updating: Boolean(state.updateInFlight),
    lastError: state.lastError || "",
    updateCommand: DEFAULT_UPDATE_COMMAND
  };
}

export async function checkForUpdate({
  currentVersion = APP_VERSION,
  dataDir = null,
  env = process.env,
  config = null,
  releaseApiUrl = DEFAULT_RELEASE_API_URL,
  allowLoopback = false,
  force = true
} = {}) {
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : getDataDir(env);
  const cfg = config || getEffectiveConfig(env);
  const state = getRuntimeState(resolvedDataDir);
  if (state.checkInFlight) return state.checkInFlight;

  const loopbackAllowed = Boolean(allowLoopback || env.AGY_PULSE_UPDATE_ALLOW_LOOPBACK === "1");
  const cachePath = getCachePath(resolvedDataDir, env);
  const nowMs = Date.now();
  const cached = readUpdateCache(cachePath);
  if (!force && cached && Number(cached.checkedAtMs || 0) > 0 && nowMs - Number(cached.checkedAtMs) < CACHE_TTL_MS) {
    return {
      ok: true,
      cached: true,
      update: getUpdateSnapshot({ currentVersion, dataDir: resolvedDataDir, env, config: cfg, allowAutoCheck: false })
    };
  }

  if (env.AGY_PULSE_NO_NETWORK === "1" && !loopbackAllowed) {
    state.lastError = "network_disabled";
    return {
      ok: false,
      error: "network_disabled",
      update: getUpdateSnapshot({ currentVersion, dataDir: resolvedDataDir, env, config: cfg, allowAutoCheck: false })
    };
  }

  const task = (async () => {
    try {
      const buf = await fetchBoundedWithRedirects(releaseApiUrl, {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28"
        },
        maxBytes: MAX_API_BYTES,
        timeoutMs: API_TIMEOUT_MS,
        allowLoopback: loopbackAllowed,
        errPrefix: "update_check"
      });
      const parsed = JSON.parse(buf.toString("utf8"));
      const rawTag = String(parsed?.tag_name || "").trim();
      if (!VALID_TAG_RE.test(rawTag)) {
        throw new Error("update_invalid_release_tag");
      }
      const semver = parseSemver(rawTag);
      if (!semver) throw new Error("update_invalid_release_version");

      const archiveUrl = buildArchiveUrl(rawTag, {
        tarballUrl: parsed?.tarball_url,
        allowLoopback: loopbackAllowed
      });
      const payload = {
        checkedAtMs: Date.now(),
        latestTag: rawTag,
        latestVersion: semver.normalized,
        releaseUrl: sanitizeReleaseUrl(parsed?.html_url, rawTag),
        tarballUrl: archiveUrl,
        publishedAt: String(parsed?.published_at || ""),
        notes: summarizeReleaseNotes(parsed?.body || "")
      };
      writeUpdateCache(cachePath, payload);
      state.lastFailMs = 0;
      state.lastError = "";
      logDiag(
        "updater",
        "check_ok",
        { currentVersion, latestVersion: payload.latestVersion, latestTag: rawTag },
        { dataDir: resolvedDataDir, env, config: cfg }
      );
      return {
        ok: true,
        cached: false,
        update: getUpdateSnapshot({ currentVersion, dataDir: resolvedDataDir, env, config: cfg, allowAutoCheck: false })
      };
    } catch (err) {
      const code = err?.name === "AbortError" ? "update_check_timeout" : String(err?.message || "update_check_failed");
      state.lastFailMs = Date.now();
      state.lastError = code;
      logDiag(
        "updater",
        "check_failed",
        { err: code },
        { level: "warn", dataDir: resolvedDataDir, env, config: cfg }
      );
      return {
        ok: false,
        error: code,
        update: getUpdateSnapshot({ currentVersion, dataDir: resolvedDataDir, env, config: cfg, allowAutoCheck: false })
      };
    } finally {
      state.checkInFlight = null;
    }
  })();

  state.checkInFlight = task;
  return task;
}

export function validateTarListing(listOutput, verboseOutput = "") {
  const entries = String(listOutput || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (entries.length === 0) throw new Error("update_archive_empty");
  if (entries.length > MAX_ARCHIVE_ENTRIES) throw new Error("update_archive_too_many_entries");

  for (const entry of entries) {
    if (entry.includes("\0") || /[\x00-\x1f]/.test(entry)) {
      throw new Error("update_archive_invalid_path");
    }
    if (entry.startsWith("/") || entry.startsWith("\\") || /^[A-Za-z]:/.test(entry)) {
      throw new Error("update_archive_absolute_path");
    }
    const normalized = entry.replace(/\\/g, "/");
    const segments = normalized.split("/");
    if (segments.some((seg) => seg === "..")) {
      throw new Error("update_archive_path_traversal");
    }
  }

  if (verboseOutput) {
    const vLines = String(verboseOutput)
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((l) => l.trim());
    for (const line of vLines) {
      // Reject symlinks (l), hardlinks (h), devices (b/c), FIFOs (p), sockets (s)
      if (/^[lhbcps]/.test(line)) {
        throw new Error("update_archive_unsafe_entry_type");
      }
    }
  }

  return entries;
}

function assertExtractedTreeSafe(rootDir) {
  const stack = [rootDir];
  let count = 0;
  while (stack.length > 0) {
    const cur = stack.pop();
    const items = fs.readdirSync(cur);
    for (const name of items) {
      count += 1;
      if (count > MAX_ARCHIVE_ENTRIES) throw new Error("update_archive_too_many_entries");
      const full = path.join(cur, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error("update_archive_symlink_rejected");
      }
      if (st.isDirectory()) {
        stack.push(full);
      } else if (!st.isFile()) {
        throw new Error("update_archive_unsafe_entry_type");
      }
    }
  }
}

export function extractAndValidateReleaseTarball(tarPath, extractDir, { expectedVersion = "" } = {}) {
  const listRes = spawnSync("tar", ["-tzf", tarPath], {
    shell: false,
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
  });
  if (listRes.error || listRes.status !== 0) {
    throw new Error(`update_tar_list_failed:${listRes.error?.message || listRes.stderr || listRes.status}`);
  }
  const verboseRes = spawnSync("tar", ["-tvzf", tarPath], {
    shell: false,
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
  });
  if (verboseRes.error || verboseRes.status !== 0) {
    throw new Error(`update_tar_inspect_failed:${verboseRes.error?.message || verboseRes.stderr || verboseRes.status}`);
  }
  validateTarListing(listRes.stdout, verboseRes.stdout);

  fs.mkdirSync(extractDir, { recursive: true });
  const extRes = spawnSync("tar", ["-xzf", tarPath, "-C", extractDir], {
    shell: false,
    encoding: "utf8",
    timeout: 20000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
  });
  if (extRes.error || extRes.status !== 0) {
    throw new Error(`update_tar_extract_failed:${extRes.error?.message || extRes.stderr || extRes.status}`);
  }

  assertExtractedTreeSafe(extractDir);

  const topEntries = fs
    .readdirSync(extractDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== "__MACOSX");
  if (topEntries.length !== 1) {
    throw new Error("update_archive_invalid_root");
  }
  const sourceDir = path.join(extractDir, topEntries[0].name);

  for (const reqFile of ["plugin.json", "package.json", "hooks.json", "mcp_config.json", "src/cli/install.mjs"]) {
    if (!fs.existsSync(path.join(sourceDir, reqFile))) {
      throw new Error(`update_archive_missing:${reqFile}`);
    }
  }

  const pluginJson = JSON.parse(fs.readFileSync(path.join(sourceDir, "plugin.json"), "utf8"));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(sourceDir, "package.json"), "utf8"));
  if (pluginJson?.name !== "agy-pulse" || pkgJson?.name !== "agy-pulse") {
    throw new Error("update_archive_wrong_plugin");
  }
  const parsedPluginVer = parseSemver(pluginJson?.version);
  const parsedPkgVer = parseSemver(pkgJson?.version);
  if (!parsedPluginVer || !parsedPkgVer || parsedPluginVer.normalized !== parsedPkgVer.normalized) {
    throw new Error("update_archive_version_mismatch");
  }
  if (expectedVersion && compareSemver(parsedPluginVer.normalized, expectedVersion) !== 0) {
    throw new Error("update_archive_tag_mismatch");
  }

  return {
    sourceDir,
    version: parsedPluginVer.normalized,
    versionLabel: formatVersionLabel(parsedPluginVer.normalized)
  };
}

export async function applyPluginUpdate({
  currentVersion = APP_VERSION,
  dataDir = null,
  env = process.env,
  config = null,
  platform = process.platform,
  releaseApiUrl = DEFAULT_RELEASE_API_URL,
  allowLoopback = false,
  force = false
} = {}) {
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : getDataDir(env);
  const cfg = config || getEffectiveConfig(env);
  const state = getRuntimeState(resolvedDataDir);
  if (state.updateInFlight) return state.updateInFlight;

  const loopbackAllowed = Boolean(allowLoopback || env.AGY_PULSE_UPDATE_ALLOW_LOOPBACK === "1");
  const cachePath = getCachePath(resolvedDataDir, env);

  const task = (async () => {
    let tmpRoot = "";
    try {
      const checkRes = await checkForUpdate({
        currentVersion,
        dataDir: resolvedDataDir,
        env,
        config: cfg,
        releaseApiUrl,
        allowLoopback: loopbackAllowed,
        force: true
      });
      if (!checkRes.ok) {
        return { ok: false, error: checkRes.error || "update_check_failed", update: checkRes.update };
      }
      const cached = readUpdateCache(cachePath) || {};
      const latestVersion = String(cached.latestVersion || "").trim();
      const latestTag = String(cached.latestTag || "").trim();
      const installedVersion = readInstalledPluginVersion(env);
      const effectiveVersion =
        installedVersion && compareSemver(installedVersion, currentVersion) > 0 ? installedVersion : currentVersion;

      if (!force && compareSemver(latestVersion, effectiveVersion) <= 0) {
        return {
          ok: true,
          updated: false,
          alreadyUpToDate: true,
          version: effectiveVersion,
          update: getUpdateSnapshot({ currentVersion, dataDir: resolvedDataDir, env, config: cfg, allowAutoCheck: false })
        };
      }

      const downloadUrl = buildArchiveUrl(latestTag, {
        tarballUrl: cached.tarballUrl,
        allowLoopback: loopbackAllowed
      });
      if (!downloadUrl) throw new Error("update_missing_download_url");

      const archiveBuf = await fetchBoundedWithRedirects(downloadUrl, {
        maxBytes: MAX_ARCHIVE_BYTES,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        allowLoopback: loopbackAllowed,
        errPrefix: "update_download"
      });

      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pulse-update-"));
      const tarPath = path.join(tmpRoot, "release.tar.gz");
      const extractDir = path.join(tmpRoot, "extracted");
      fs.writeFileSync(tarPath, archiveBuf);

      const validated = extractAndValidateReleaseTarball(tarPath, extractDir, {
        expectedVersion: latestVersion
      });

      const targetDir = resolvePluginInstallDir(env);
      const hasExistingInstall = fs.existsSync(path.join(targetDir, "plugin.json"));
      const sidecarOpt = hasExistingInstall
        ? fs.existsSync(path.join(targetDir, "sidecars", "dashboard", "sidecar.json"))
        : undefined;

      const ins = installPlugin({
        env: { ...env, AGY_PULSE_DATA_DIR: resolvedDataDir },
        silent: true,
        sidecar: sidecarOpt,
        platform,
        sourceDir: validated.sourceDir
      });

      state.lastError = "";
      logDiag(
        "updater",
        "update_applied",
        {
          fromVersion: effectiveVersion,
          toVersion: validated.version,
          targetDir: ins.targetDir,
          backupDir: ins.backupDir,
          inPlaceFallback: ins.inPlaceFallback,
          sidecarInstalled: ins.sidecarInstalled
        },
        { dataDir: resolvedDataDir, env, config: cfg }
      );

      return {
        ok: true,
        updated: true,
        alreadyUpToDate: false,
        fromVersion: effectiveVersion,
        toVersion: validated.version,
        toVersionLabel: validated.versionLabel,
        backupDir: ins.backupDir,
        inPlaceFallback: ins.inPlaceFallback,
        restartRequired: true,
        update: getUpdateSnapshot({ currentVersion, dataDir: resolvedDataDir, env, config: cfg, allowAutoCheck: false })
      };
    } catch (err) {
      const code = err?.name === "AbortError" ? "update_download_timeout" : String(err?.message || "update_apply_failed");
      state.lastError = code;
      logDiagError("updater", "update_failed", err, { stage: "apply" }, { dataDir: resolvedDataDir, env, config: cfg });
      return {
        ok: false,
        updated: false,
        error: code,
        update: getUpdateSnapshot({ currentVersion, dataDir: resolvedDataDir, env, config: cfg, allowAutoCheck: false })
      };
    } finally {
      state.updateInFlight = null;
      try {
        if (tmpRoot && fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {}
    }
  })();

  state.updateInFlight = task;
  return task;
}
