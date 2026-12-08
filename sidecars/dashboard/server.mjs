import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  analyzeTranscriptCache,
  findTranscriptForConversation,
  summarizeConversationBrief
} from "../../src/core/cache-analyzer.mjs";
import { getDataDir, getEffectiveConfig, resolveEffectiveLocale, updateConfigFile } from "../../src/core/config.mjs";
import { logDiag, logDiagError } from "../../src/core/diag-log.mjs";
import { computeInputTokensCostUsd, resolveModelPricing } from "../../src/core/pricing.mjs";
import { StateStore } from "../../src/core/state-db.mjs";
import {
  listChildConversationIds,
  listRecentMainConversations,
  readConversationMeta
} from "../../src/core/summary-meta.mjs";
import { APP_VERSION, APP_VERSION_LABEL } from "../../src/core/version.mjs";
import { IslandLauncher } from "./island-launcher.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(THIS_DIR, "ui");
const MAX_BODY_BYTES = 64 * 1024;

async function loadSidecarSdk() {
  try {
    return await import("sidecar_sdk");
  } catch {}

  const home = process.platform === "win32" ? process.env.USERPROFILE || os.homedir() : process.env.HOME || os.homedir();
  const fallbacks = [
    path.join(home, ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "index.mjs"),
    path.join(home, ".gemini", "config", "node_modules", "sidecar_sdk", "index.mjs")
  ];
  for (const p of fallbacks) {
    if (fs.existsSync(p)) {
      try {
        return await import(pathToFileURL(p).href);
      } catch {}
    }
  }
  return null;
}

function readUiAsset(filename) {
  return fs.readFileSync(path.join(UI_DIR, filename), "utf8");
}

function buildBundledIndexHtml() {
  const html = readUiAsset("index.html");
  const css = readUiAsset("styles.css");
  const js = readUiAsset("app.js");
  return html
    .replace("<!-- INLINE_STYLES -->", () => `<style>\n${css}\n</style>`)
    .replace("<!-- INLINE_SCRIPT -->", () => `<script>\n${js}\n</script>`);
}

function buildIslandHtml(bridgeToken) {
  const html = readUiAsset("island.html");
  return html.replace("__PULSE_BRIDGE_TOKEN__", () => JSON.stringify(bridgeToken));
}

function isAllowedLoopbackHost(hostHeader, expectedPort = 0) {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  const m = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i.exec(hostHeader.trim());
  if (!m) return false;
  if (expectedPort > 0 && m[2] && Number(m[2]) !== expectedPort) return false;
  return true;
}

function isAllowedOrigin(originHeader, expectedPort = 0) {
  if (!originHeader) return true;
  const m = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i.exec(originHeader.trim());
  if (!m) return false;
  if (expectedPort > 0 && Number(m[2] || 0) !== expectedPort) return false;
  return true;
}

function isAllowedSecFetchSite(headerVal) {
  const s = String(headerVal || "").trim().toLowerCase();
  return !s || s === "same-origin" || s === "none";
}

function constantTimeEqual(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseBoolFlag(v) {
  if (typeof v === "boolean") return v;
  const s = String(v ?? "").trim().toLowerCase();
  return s === "true" || s === "1" || s === "yes" || s === "on";
}

function isJsonContentType(req) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  return ct.startsWith("application/json");
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentLen = Number(req.headers["content-length"] || 0);
    if (Number.isFinite(contentLen) && contentLen > MAX_BODY_BYTES) {
      req.resume();
      const err = new Error("Payload Too Large");
      err.statusCode = 413;
      reject(err);
      return;
    }
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (buf) => {
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(buf);
    });
    req.on("end", () => {
      if (tooLarge) {
        const err = new Error("Payload Too Large");
        err.statusCode = 413;
        reject(err);
        return;
      }
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        const err = new Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export function createDashboardController({ dataDir = null, env = process.env, islandLauncher = null } = {}) {
  const effectiveDataDir = dataDir ? path.resolve(dataDir) : getDataDir(env);
  const effectiveEnv = { ...env, AGY_PULSE_DATA_DIR: effectiveDataDir };
  const store = new StateStore({ dbPath: path.join(effectiveDataDir, "pulse.db") });
  store.open();
  const launcher = islandLauncher || new IslandLauncher({ dataDir: effectiveDataDir, env: effectiveEnv });

  const bridgeToken = crypto.randomBytes(24).toString("hex");
  let bridgeServer = null;
  let bridgeUrl = "";
  let lastIslandConvId = "";
  let dismissTimer = null;
  let dismissTargetPid = 0;
  let lastIgnoredPinSubagentId = "";

  function clearPendingDismiss(reason = "") {
    if (dismissTimer) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
      const cancelledPid = dismissTargetPid;
      dismissTargetPid = 0;
      if (reason) {
        logDiag("sidecar", "dismiss_timer_cancelled", { reason, targetPid: cancelledPid }, { dataDir: effectiveDataDir });
      }
    }
  }

  function getPinnedPanelState() {
    return {
      convId: String(store.getMeta("island_panel_conv", "") || "").trim(),
      signalAtMs: Number(store.getMeta("island_panel_signal_ms", 0) || 0)
    };
  }

  function setPinnedPanelState(convId, signalAtMs) {
    store.setMeta("island_panel_conv", String(convId || "").trim());
    store.setMeta("island_panel_signal_ms", Number.isFinite(signalAtMs) ? Math.floor(signalAtMs) : 0);
  }

  function getManualSelectionState() {
    return {
      convId: String(store.getMeta("island_manual_conv", "") || "").trim(),
      atMs: Number(store.getMeta("island_manual_at_ms", 0) || 0)
    };
  }

  function setManualSelectionState(convId, atMs) {
    store.setMeta("island_manual_conv", String(convId || "").trim());
    store.setMeta("island_manual_at_ms", Number.isFinite(atMs) ? Math.floor(atMs) : 0);
  }

  function resolveTargetConversation(reqData = {}, recentMain = []) {
    const reqConv = typeof reqData.conversationId === "string" ? reqData.conversationId.trim() : "";
    const isFocused = parseBoolFlag(reqData.focused);
    const isVisible = parseBoolFlag(reqData.visible);
    const rawSignal = Number(reqData.signalAtMs || 0);
    const hasExplicitSignal = Number.isFinite(rawSignal) && rawSignal > 0;

    const isMainTranscriptHit = (hit) => {
      if (!hit || !hit.conversationId) return false;
      const meta = readConversationMeta(hit.conversationId, {
        env: effectiveEnv,
        transcriptPath: hit.transcriptPath
      });
      return !meta.isSubagent;
    };

    // 1. Explicit conversationId from side pane always reflects that pane's own conversation
    if (reqConv) {
      const exact = findTranscriptForConversation(reqConv, { exactOnly: true, env: effectiveEnv });
      if (exact && (isFocused || isVisible)) {
        if (isMainTranscriptHit(exact)) {
          const cur = getPinnedPanelState();
          const effectiveSignal = hasExplicitSignal ? rawSignal : isFocused ? Date.now() : 0;
          if (!cur.convId || reqConv === cur.convId) {
            if (effectiveSignal > cur.signalAtMs || !cur.convId) {
              setPinnedPanelState(reqConv, Math.max(cur.signalAtMs, effectiveSignal));
            }
          } else if (effectiveSignal > cur.signalAtMs) {
            setPinnedPanelState(reqConv, effectiveSignal);
          }
        } else if (lastIgnoredPinSubagentId !== reqConv) {
          lastIgnoredPinSubagentId = reqConv;
          logDiag("sidecar", "panel_pin_ignored_subagent", { convId: reqConv }, { dataDir: effectiveDataDir });
        }
      }
      // Never fall back to a stale/other conversation when the requested conversation has no transcript yet
      return { found: exact || null };
    }

    // 2. Floating island: compete strictly among genuine human-initiated signals
    //    (latest user message, side-pane activation, or manual click in the island).
    //    Background tool loops never advance any of these timestamps -> zero ping-pong jumping.
    const candidates = [];

    const manual = getManualSelectionState();
    if (manual.convId && manual.atMs > 0) {
      candidates.push({ convId: manual.convId, tsMs: manual.atMs, kind: "manual" });
    }

    const pinned = getPinnedPanelState();
    if (pinned.convId && pinned.signalAtMs > 0) {
      candidates.push({ convId: pinned.convId, tsMs: pinned.signalAtMs, kind: "panel" });
    }

    const hookActiveConv = String(store.getMeta("last_active_conv", "") || "").trim();
    const hookActiveUserMs = Number(store.getMeta("last_active_user_at_ms", 0) || 0);
    if (hookActiveConv && hookActiveUserMs > 0) {
      candidates.push({ convId: hookActiveConv, tsMs: hookActiveUserMs, kind: "hook_user" });
    }

    // Also inspect summaries DB latest human input time across main conversations
    let newestSummaryUser = null;
    for (const item of recentMain) {
      if (item.lastUserInputAtMs > 0 && (!newestSummaryUser || item.lastUserInputAtMs > newestSummaryUser.lastUserInputAtMs)) {
        newestSummaryUser = item;
      }
    }
    if (newestSummaryUser) {
      candidates.push({
        convId: newestSummaryUser.conversationId,
        tsMs: newestSummaryUser.lastUserInputAtMs,
        kind: "summary_user"
      });
    }

    candidates.sort((a, b) => b.tsMs - a.tsMs);
    for (const cand of candidates) {
      const hit = findTranscriptForConversation(cand.convId, { exactOnly: true, env: effectiveEnv });
      if (hit && isMainTranscriptHit(hit)) {
        if (hit.conversationId && hit.conversationId !== lastIslandConvId) {
          logDiag(
            "sidecar",
            "island_target_changed",
            { from: lastIslandConvId || "", to: hit.conversationId, reason: cand.kind },
            { dataDir: effectiveDataDir }
          );
          lastIslandConvId = hit.conversationId;
        }
        return { found: hit };
      }
    }

    // 3. Cold-start fallback when no human timestamp exists yet
    if (hookActiveConv) {
      const exact = findTranscriptForConversation(hookActiveConv, { exactOnly: true, env: effectiveEnv });
      if (exact && isMainTranscriptHit(exact)) return { found: exact };
    }
    for (const item of recentMain) {
      const hit = findTranscriptForConversation(item.conversationId, { exactOnly: true, env: effectiveEnv });
      if (hit && isMainTranscriptHit(hit)) return { found: hit };
    }
    const latestAny = findTranscriptForConversation("", { exactOnly: false, env: effectiveEnv });
    return { found: latestAny && isMainTranscriptHit(latestAny) ? latestAny : null };
  }

  /**
   * Estimates API USD saved specifically BECAUSE agy-pulse is installed vs. running without it:
   * - Direct first-turn input avoided: estSavedTokens * inputPrice
   * - Compounding context-carry avoidance: for bloat/compaction guardrails, counts how many
   *   subsequent turns occurred in the same compaction window after the event and prices
   *   avoided re-reads at cacheReadPrice (idle_wakeup_blocked avoids 1 cold prefill only).
   * Does NOT claim baseline cloud KV-Cache discounts that Antigravity gets natively.
   */
  function computePluginSavedUsd(savingEvents, mainTimeline, fallbackModel, cfg, { mainConvId = "", childTimelines = {} } = {}) {
    let directUsd = 0;
    let reuseUsd = 0;
    let hasFallback = false;
    let remotePending = false;
    const defaultTl = Array.isArray(mainTimeline) ? mainTimeline : [];

    for (const ev of savingEvents) {
      const tok = Number(ev?.estSavedTokens || 0);
      if (tok <= 0) continue;
      const resolved = resolveModelPricing(ev.model || fallbackModel, {
        config: cfg,
        dataDir: effectiveDataDir,
        env: effectiveEnv,
        allowRemoteFetch: true
      });
      if (!resolved.known) hasFallback = true;
      if (resolved.remoteFetchPending) remotePending = true;

      directUsd += computeInputTokensCostUsd(tok, resolved.pricing);
      const evSid = String(ev?.sessionId || "");
      const tl =
        evSid && evSid !== mainConvId && Object.prototype.hasOwnProperty.call(childTimelines, evSid)
          ? childTimelines[evSid]
          : evSid && evSid !== mainConvId
            ? []
            : defaultTl;
      if (ev.kind !== "idle_wakeup_blocked" && ev.tsMs > 0 && Array.isArray(tl) && tl.length > 0) {
        let tailTurns = 0;
        for (const item of tl) {
          if (item.tsMs <= ev.tsMs) continue;
          if (item.type === "CP") break;
          tailTurns += 1;
        }
        if (tailTurns > 0) {
          const crPrice = Number(resolved.pricing?.cacheRead || 0);
          reuseUsd += (tok * tailTurns * crPrice) / 1e6;
        }
      }
    }

    const d = Number(directUsd.toFixed(4));
    const r = Number(reuseUsd.toFixed(4));
    return {
      directSavedUsd: d,
      reuseSavedUsd: r,
      savedTotalUsd: Number((d + r).toFixed(4)),
      hasFallback,
      remotePending
    };
  }

  function getStatus(reqData = {}) {
    const cfg = getEffectiveConfig(effectiveEnv);
    const resolvedLocale = resolveEffectiveLocale(cfg.locale, effectiveEnv);
    const recentMain = listRecentMainConversations({ limit: 5, env: effectiveEnv });
    const { found } = resolveTargetConversation(reqData, recentMain);

    const islandState = {
      running: launcher.isRunning(),
      supported: launcher.supported,
      autoLaunch: cfg.islandAutoLaunch !== false,
      hostOnly: cfg.islandHostOnly !== false,
      dismissed: launcher.dismissed,
      platform: launcher.platform
    };

    const recentSessions = recentMain.slice(0, 4).map((item) => summarizeConversationBrief(item, { env: effectiveEnv }));

    if (!found) {
      const savings = store.getSavingsSummary(null);
      return {
        ok: true,
        empty: true,
        version: APP_VERSION,
        versionLabel: APP_VERSION_LABEL,
        hasCacheSample: false,
        conversationId: "",
        title: "",
        workspaceName: "",
        model: "waiting",
        modelProfile: { windowTokens: 200000, warnTokens: 120000, criticalTokens: 160000, defaultTtlSec: 900 },
        turnCount: 0,
        compactionCount: 0,
        currentContextTokens: 0,
        peakContextTokens: 0,
        usagePct: 0,
        watermark: "normal",
        weightedHitRate: 0,
        lastTurnHitRate: 0,
        lastTurnCachedTokens: 0,
        lastTurnUncachedTokens: 0,
        bustCount: 0,
        bustsByCause: {},
        cacheTtlSec: cfg.cacheTtlSec || 900,
        ttlSource: cfg.cacheTtlSec ? "config" : "auto",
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
          directSavedUsd: 0,
          reuseSavedUsd: 0,
          savedTotalUsd: 0,
          cacheDiscountUsd: 0,
          hasFallbackPricing: false,
          remoteFetchPending: false,
          modelsUsedCount: 0
        },
        savings,
        recentSessions,
        themeMode: cfg.themeMode || "dark",
        locale: resolvedLocale,
        localeMode: cfg.locale || "auto",
        island: islandState
      };
    }

    const analysis = analyzeTranscriptCache(found.transcriptPath, {
      config: cfg,
      conversationId: found.conversationId,
      dataDir: effectiveDataDir,
      env: effectiveEnv,
      allowRemoteFetch: true
    });
    const { _costTimeline, _childTimelines, ...publicAnalysis } = analysis;
    if (!publicAnalysis.workspaceName) {
      const fallbackWs = store.resolveSessionWorkspace(found.conversationId);
      if (fallbackWs) {
        publicAnalysis.workspacePath = publicAnalysis.workspacePath || fallbackWs;
        publicAnalysis.workspaceName = path.basename(fallbackWs);
      }
    }
    const childIds = listChildConversationIds(found.conversationId, { env: effectiveEnv });
    const savings = store.getSavingsSummary(found.conversationId, {
      extraSessionIds: childIds,
      sessionStartMs: publicAnalysis.sessionStartMs
    });
    const savingEvents = store.getSessionSavingEvents(found.conversationId, {
      extraSessionIds: childIds,
      sessionStartMs: publicAnalysis.sessionStartMs
    });

    const pluginCost = computePluginSavedUsd(savingEvents, _costTimeline, publicAnalysis.model, cfg, {
      mainConvId: found.conversationId,
      childTimelines: _childTimelines || {}
    });
    const mergedCost = {
      ...publicAnalysis.cost,
      directSavedUsd: pluginCost.directSavedUsd,
      reuseSavedUsd: pluginCost.reuseSavedUsd,
      savedTotalUsd: pluginCost.savedTotalUsd,
      hasFallbackPricing: Boolean(publicAnalysis.cost?.hasFallbackPricing || pluginCost.hasFallback),
      remoteFetchPending: Boolean(publicAnalysis.cost?.remoteFetchPending || pluginCost.remotePending)
    };

    return {
      ok: true,
      empty: false,
      version: APP_VERSION,
      versionLabel: APP_VERSION_LABEL,
      ...publicAnalysis,
      cost: mergedCost,
      savings,
      recentSessions,
      themeMode: cfg.themeMode || "dark",
      locale: resolvedLocale,
      localeMode: cfg.locale || "auto",
      island: islandState
    };
  }

  function handleIslandAction(reqData = {}) {
    const action = String(reqData.action || "").trim();
    const cfg = getEffectiveConfig(effectiveEnv);
    if (action) {
      logDiag(
        "sidecar",
        "island_action",
        {
          action,
          ...(reqData.value !== undefined ? { value: String(reqData.value) } : {}),
          ...(reqData.conversationId ? { conversationId: String(reqData.conversationId) } : {})
        },
        { dataDir: effectiveDataDir, config: cfg }
      );
    }

    if (action === "launch") {
      clearPendingDismiss("launch");
      if (!bridgeUrl) return { ok: false, error: "bridge_not_started" };
      const res = launcher.launch({
        bridgeUrl,
        token: bridgeToken,
        hostOnly: cfg.islandHostOnly !== false,
        themeMode: cfg.themeMode || "dark",
        locale: resolveEffectiveLocale(cfg.locale, effectiveEnv)
      });
      return { ...res, status: getStatus(reqData) };
    }

    if (action === "dismiss") {
      if (parseBoolFlag(reqData.selfDismiss)) {
        clearPendingDismiss("rescheduled");
        launcher.dismissed = true;
        const targetPid = Number(launcher.child?.pid || 0);
        dismissTargetPid = targetPid;
        dismissTimer = setTimeout(() => {
          dismissTimer = null;
          const curPid = Number(launcher.child?.pid || 0);
          if (targetPid > 0 && curPid === targetPid) {
            logDiag("sidecar", "dismiss_timer_fired", { targetPid }, { dataDir: effectiveDataDir });
            launcher.stop({ markDismissed: true });
          } else {
            logDiag("sidecar", "dismiss_timer_skipped", { targetPid, curPid }, { dataDir: effectiveDataDir });
          }
          dismissTargetPid = 0;
        }, 300);
        dismissTimer.unref?.();
      } else {
        clearPendingDismiss("manual_stop");
        launcher.stop({ markDismissed: true });
      }
      return { ok: true, status: getStatus(reqData) };
    }

    if (action === "setHostOnly") {
      const value = Boolean(reqData.value);
      updateConfigFile({ islandHostOnly: value }, effectiveEnv);
      return { ok: true, islandHostOnly: value, status: getStatus(reqData) };
    }

    if (action === "setAutoLaunch") {
      const value = Boolean(reqData.value);
      updateConfigFile({ islandAutoLaunch: value }, effectiveEnv);
      return { ok: true, islandAutoLaunch: value, status: getStatus(reqData) };
    }

    if (action === "setTheme") {
      const mode = ["dark", "light", "auto"].includes(reqData.value) ? reqData.value : "dark";
      updateConfigFile({ themeMode: mode }, effectiveEnv);
      return { ok: true, themeMode: mode, status: getStatus(reqData) };
    }

    if (action === "setLocale") {
      const mode = ["en", "zh", "auto"].includes(reqData.value) ? reqData.value : "auto";
      updateConfigFile({ locale: mode }, effectiveEnv);
      return {
        ok: true,
        localeMode: mode,
        locale: resolveEffectiveLocale(mode, effectiveEnv),
        status: getStatus(reqData)
      };
    }

    if (action === "selectConversation") {
      const targetId = typeof reqData.conversationId === "string" ? reqData.conversationId.trim() : "";
      if (targetId) {
        const recentMain = listRecentMainConversations({ limit: 5, env: effectiveEnv });
        let maxTs = Date.now();
        const pinned = getPinnedPanelState();
        if (pinned.signalAtMs >= maxTs) maxTs = pinned.signalAtMs + 1;
        const hookUserMs = Number(store.getMeta("last_active_user_at_ms", 0) || 0);
        if (hookUserMs >= maxTs) maxTs = hookUserMs + 1;
        for (const item of recentMain) {
          if (item.lastUserInputAtMs >= maxTs) maxTs = item.lastUserInputAtMs + 1;
        }
        setManualSelectionState(targetId, maxTs);
      } else {
        setManualSelectionState("", 0);
      }
      return { ok: true, selectedConversationId: targetId, status: getStatus({}) };
    }

    return { ok: false, error: `Unknown action: ${action}` };
  }

  function startBridgeServer(port = 0) {
    return new Promise((resolve, reject) => {
      let boundPort = 0;
      const server = http.createServer(async (req, res) => {
        try {
          if (!isAllowedLoopbackHost(req.headers.host, boundPort)) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "forbidden_host" }));
            return;
          }
          if (!isAllowedSecFetchSite(req.headers["sec-fetch-site"])) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "cross_site_blocked" }));
            return;
          }
          if (!isAllowedOrigin(req.headers.origin, boundPort)) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "forbidden_origin" }));
            return;
          }

          const url = new URL(req.url || "/", `http://${req.headers.host}`);
          const isPageRoute =
            req.method === "GET" && (url.pathname === "/" || url.pathname === "/island.html" || url.pathname === "/pane");
          const providedToken = String(
            req.headers["x-pulse-token"] || (isPageRoute ? url.searchParams.get("token") : "") || ""
          );
          if (!constantTimeEqual(providedToken, bridgeToken)) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "unauthorized" }));
            return;
          }

          if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/island.html")) {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
            res.end(buildIslandHtml(bridgeToken));
            return;
          }

          if (req.method === "GET" && url.pathname === "/pane") {
            const tok = JSON.stringify(bridgeToken);
            const shim = `<script>window.sidecar={fetch:function(u,o){o=o||{};return fetch(u,{method:o.method||"GET",headers:Object.assign({"Content-Type":"application/json","X-Pulse-Token":${tok}},o.headers||{}),body:o.body});}};</script>`;
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
            res.end(buildBundledIndexHtml().replace('<script src="/preload.js"></script>', () => shim));
            return;
          }

          if (url.pathname === "/api/status" && (req.method === "GET" || req.method === "POST")) {
            const body = req.method === "POST" ? await readJsonBody(req) : Object.fromEntries(url.searchParams.entries());
            const status = getStatus(body);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify(status));
            return;
          }

          if (url.pathname === "/api/island" && req.method === "POST") {
            const body = await readJsonBody(req);
            const result = handleIslandAction(body);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify(result));
            return;
          }

          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not_found" }));
        } catch (err) {
          const code = Number(err?.statusCode || 500);
          res.writeHead(code, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err?.message || "internal_error" }));
        }
      });

      server.on("error", reject);
      server.listen(port, "127.0.0.1", () => {
        bridgeServer = server;
        const addr = server.address();
        boundPort = addr.port;
        bridgeUrl = `http://127.0.0.1:${addr.port}`;
        resolve({ server, port: addr.port, url: bridgeUrl, token: bridgeToken });
      });
    });
  }

  async function close() {
    clearPendingDismiss("close");
    launcher.stop({ markDismissed: false });
    if (bridgeServer) {
      const srv = bridgeServer;
      bridgeServer = null;
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(() => r()));
    }
    store.close();
  }

  return {
    bridgeToken,
    getBridgeUrl: () => bridgeUrl,
    getStatus,
    handleIslandAction,
    startBridgeServer,
    launcher,
    store,
    close
  };
}

async function main() {
  const noIsland = process.argv.includes("--no-island") || process.env.AGY_PULSE_NO_ISLAND === "1";
  const standalone = process.argv.includes("--standalone") || !process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;

  const ctrl = createDashboardController();
  const bridge = await ctrl.startBridgeServer(0);
  logDiag("sidecar", "bridge_ready", { port: bridge.port, standalone, version: APP_VERSION, versionLabel: APP_VERSION_LABEL });

  const cfg = getEffectiveConfig();
  if (!noIsland && cfg.islandAutoLaunch !== false && ctrl.launcher.supported) {
    ctrl.launcher.launch({
      bridgeUrl: bridge.url,
      token: bridge.token,
      hostOnly: cfg.islandHostOnly !== false,
      themeMode: cfg.themeMode || "dark",
      locale: resolveEffectiveLocale(cfg.locale)
    });
  }

  let webServer = null;
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    if (webServer) {
      const ws = webServer;
      webServer = null;
      ws.closeAllConnections?.();
      await new Promise((r) => ws.close(() => r()));
    }
    await ctrl.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (!standalone) {
    const sdk = await loadSidecarSdk();
    if (sdk?.SidecarApp) {
      const app = new sdk.SidecarApp();
      const makeHtml = () =>
        new sdk.Response(buildBundledIndexHtml(), {
          contentType: "text/html; charset=utf-8",
          headers: { "Cache-Control": "no-store" }
        });
      app.page("/", makeHtml);
      app.page("/index.html", makeHtml);
      app.api("/api/status", (data) => ctrl.getStatus(data), "POST");
      app.api("/api/status", (data) => ctrl.getStatus(data), "GET");
      app.api("/api/island", (data) => ctrl.handleIslandAction(data), "POST");
      await app.run();
      return;
    }
  }

  // Standalone browser preview mode (loopback-only with Host/Origin/Sec-Fetch-Site/Content-Type checks)
  const standalonePort = Number(process.env.AGY_PULSE_STANDALONE_PORT || 0);
  let boundWebPort = 0;
  webServer = http.createServer(async (req, res) => {
    try {
      if (!isAllowedLoopbackHost(req.headers.host, boundWebPort)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden_host" }));
        return;
      }
      if (!isAllowedSecFetchSite(req.headers["sec-fetch-site"])) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "cross_site_blocked" }));
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, boundWebPort)) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "forbidden_origin" }));
        return;
      }
      const url = new URL(req.url || "/", `http://${req.headers.host}`);
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(buildBundledIndexHtml());
        return;
      }
      if (req.method === "GET" && url.pathname === "/preload.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end("");
        return;
      }
      if (url.pathname === "/api/status") {
        if (req.method !== "GET" && req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "method_not_allowed" }));
          return;
        }
        if (req.method === "POST" && !isJsonContentType(req)) {
          res.writeHead(415, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unsupported_media_type" }));
          return;
        }
        const body = req.method === "POST" ? await readJsonBody(req) : Object.fromEntries(url.searchParams.entries());
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(ctrl.getStatus(body)));
        return;
      }
      if (url.pathname === "/api/island") {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "method_not_allowed" }));
          return;
        }
        if (!isJsonContentType(req)) {
          res.writeHead(415, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unsupported_media_type" }));
          return;
        }
        const body = await readJsonBody(req);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(ctrl.handleIslandAction(body)));
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    } catch (err) {
      res.writeHead(err?.statusCode || 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err?.message || "error" }));
    }
  });
  webServer.listen(standalonePort, "127.0.0.1", () => {
    const addr = webServer.address();
    boundWebPort = addr.port;
    console.log(`[agy-pulse] standalone dashboard on http://127.0.0.1:${addr.port} (island bridge :${bridge.port})`);
  });
}

function isMainEntrypoint() {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    let r;
    try {
      r = fs.realpathSync(p);
    } catch {
      r = path.resolve(p);
    }
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(process.argv[1]) === norm(fileURLToPath(import.meta.url));
}

if (isMainEntrypoint()) {
  main().catch((err) => {
    logDiagError("sidecar", "fatal", err);
    process.exit(1);
  });
}
