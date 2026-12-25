import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeTranscriptCache, createEmptyAnalysis } from "../../src/core/cache-analyzer.mjs";
import { getDataDir, getEffectiveConfig, resolveEffectiveLocale, updateConfigFile } from "../../src/core/config.mjs";
import { logDiag, logDiagError } from "../../src/core/diag-log.mjs";
import { isMainModule, resolveHomeDir } from "../../src/core/fs-utils.mjs";
import { StateStore } from "../../src/core/state-db.mjs";
import { listChildConversationIds, listRecentMainConversations } from "../../src/core/summary-meta.mjs";
import { summarizeConversationBrief } from "../../src/core/transcript-state.mjs";
import { applyPluginUpdate, checkForUpdate, DEFAULT_RELEASE_API_URL, getUpdateSnapshot } from "../../src/core/updater.mjs";
import { APP_VERSION, APP_VERSION_LABEL } from "../../src/core/version.mjs";
import {
  constantTimeEqual,
  isJsonContentType,
  parseBoolFlag,
  readJsonBody,
  sendJson,
  validateLoopbackRequest
} from "./http-security.mjs";
import { IslandLauncher } from "./island-launcher.mjs";
import { computePluginSavedUsd } from "./plugin-savings.mjs";
import { createSessionSelector } from "./session-selector.mjs";
import { buildBundledIndexHtml } from "./ui-bundle.mjs";

export { buildBundledIndexHtml };

async function loadSidecarSdk(env = process.env) {
  try {
    return await import("sidecar_sdk");
  } catch {}

  const home = resolveHomeDir(env);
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

export function createDashboardController({ dataDir = null, env = process.env, islandLauncher = null, releaseApiUrl = DEFAULT_RELEASE_API_URL } = {}) {
  const effectiveDataDir = dataDir ? path.resolve(dataDir) : getDataDir(env);
  const effectiveEnv = { ...env, AGY_PULSE_DATA_DIR: effectiveDataDir };
  const allowLoopbackUpdate = releaseApiUrl !== DEFAULT_RELEASE_API_URL || effectiveEnv.AGY_PULSE_UPDATE_ALLOW_LOOPBACK === "1";
  const store = new StateStore({ dbPath: path.join(effectiveDataDir, "pulse.db"), env: effectiveEnv });
  store.open();
  const launcher = islandLauncher || new IslandLauncher({ dataDir: effectiveDataDir, env: effectiveEnv });
  const selector = createSessionSelector({ store, env: effectiveEnv, dataDir: effectiveDataDir });

  const bridgeToken = crypto.randomBytes(24).toString("hex");
  let bridgeServer = null;
  let bridgeUrl = "";
  let dismissTimer = null;
  let dismissTargetPid = 0;
  let lastWalDiagKey = "";
  function checkpointWalOnce() {
    try {
      const cp = store.checkpointWal("PASSIVE");
      if (!cp) return null;
      if (cp.log > 0 || cp.busy > 0) {
        const key = `${cp.busy}:${cp.log}:${cp.checkpointed}`;
        if (cp.busy > 0 || key !== lastWalDiagKey) {
          lastWalDiagKey = key;
          logDiag("sidecar", "wal_checkpoint", cp, { dataDir: effectiveDataDir, env: effectiveEnv });
        }
      } else {
        lastWalDiagKey = "";
      }
      return cp;
    } catch {
      return null;
    }
  }
  const walCheckpointTimer = setInterval(checkpointWalOnce, 15 * 60 * 1000);
  walCheckpointTimer.unref?.();

  function clearPendingDismiss(reason = "") {
    if (dismissTimer) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
      const cancelledPid = dismissTargetPid;
      dismissTargetPid = 0;
      if (reason) {
        logDiag("sidecar", "dismiss_timer_cancelled", { reason, targetPid: cancelledPid }, { dataDir: effectiveDataDir, env: effectiveEnv });
      }
    }
  }

  function launchIsland(cfg = getEffectiveConfig(effectiveEnv)) {
    if (!bridgeUrl) return { ok: false, error: "bridge_not_started" };
    return launcher.launch({
      bridgeUrl,
      token: bridgeToken,
      hostOnly: cfg.islandHostOnly !== false,
      themeMode: cfg.themeMode || "dark",
      locale: resolveEffectiveLocale(cfg.locale, effectiveEnv)
    });
  }

  function getStatus(reqData = {}) {
    const cfg = getEffectiveConfig(effectiveEnv);
    const resolvedLocale = resolveEffectiveLocale(cfg.locale, effectiveEnv);
    const reqConv = typeof reqData.conversationId === "string" ? reqData.conversationId.trim() : "";
    const includeRecent = reqData.includeRecent !== false && reqData.includeRecent !== "false" && reqData.includeRecent !== "0";
    const needRecent = includeRecent || !reqConv;
    const recentMain = needRecent
      ? listRecentMainConversations({ limit: 5, env: effectiveEnv, dataDir: effectiveDataDir })
      : [];
    const { found } = selector.resolveTargetConversation(reqData, recentMain);

    const islandState = {
      running: launcher.isRunning(),
      supported: launcher.supported,
      autoLaunch: cfg.islandAutoLaunch !== false,
      hostOnly: cfg.islandHostOnly !== false,
      dismissed: launcher.dismissed,
      platform: launcher.platform
    };

    const recentSessions = includeRecent
      ? recentMain.slice(0, 4).map((item) => summarizeConversationBrief(item, { env: effectiveEnv, config: cfg }))
      : [];

    const updateState = getUpdateSnapshot({
      dataDir: effectiveDataDir,
      env: effectiveEnv,
      config: cfg,
      allowAutoCheck: true,
      releaseApiUrl
    });

    if (!found) {
      const savings = store.getSavingsSummary(null);
      return {
        ok: true,
        empty: true,
        version: APP_VERSION,
        versionLabel: APP_VERSION_LABEL,
        ...createEmptyAnalysis(cfg),
        savings,
        recentSessions,
        themeMode: cfg.themeMode || "dark",
        locale: resolvedLocale,
        localeMode: cfg.locale || "auto",
        island: islandState,
        update: updateState
      };
    }

    const analysis = analyzeTranscriptCache(found.transcriptPath, {
      config: cfg,
      conversationId: found.conversationId,
      dataDir: effectiveDataDir,
      env: effectiveEnv,
      allowRemoteFetch: true
    });
    const { _costTimeline, _childTimelines, _childIds, ...publicAnalysis } = analysis;
    if (!publicAnalysis.workspaceName) {
      const fallbackWs = store.resolveSessionWorkspace(found.conversationId);
      if (fallbackWs) {
        publicAnalysis.workspacePath = publicAnalysis.workspacePath || fallbackWs;
        publicAnalysis.workspaceName = path.basename(fallbackWs);
      }
    }
    const childIds = Array.isArray(_childIds)
      ? _childIds
      : listChildConversationIds(found.conversationId, { env: effectiveEnv });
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
      childTimelines: _childTimelines || {},
      dataDir: effectiveDataDir,
      env: effectiveEnv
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
      island: islandState,
      update: updateState
    };
  }

  async function handleUpdateAction(reqData = {}) {
    const action = String(reqData.action || "").trim();
    const cfg = getEffectiveConfig(effectiveEnv);
    if (action === "check") {
      const res = await checkForUpdate({
        dataDir: effectiveDataDir,
        env: effectiveEnv,
        config: cfg,
        releaseApiUrl,
        allowLoopback: allowLoopbackUpdate,
        force: true
      });
      return { ...res, status: getStatus(reqData) };
    }
    if (action === "apply") {
      const res = await applyPluginUpdate({
        dataDir: effectiveDataDir,
        env: effectiveEnv,
        config: cfg,
        releaseApiUrl,
        allowLoopback: allowLoopbackUpdate
      });
      return { ...res, status: getStatus(reqData) };
    }
    return { ok: false, error: `Unknown update action: ${action}` };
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
        { dataDir: effectiveDataDir, env: effectiveEnv, config: cfg }
      );
    }

    if (action === "launch") {
      clearPendingDismiss("launch");
      const res = launchIsland(cfg);
      if (!res.ok) return res;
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
            logDiag("sidecar", "dismiss_timer_fired", { targetPid }, { dataDir: effectiveDataDir, env: effectiveEnv });
            launcher.stop({ markDismissed: true });
          } else {
            logDiag("sidecar", "dismiss_timer_skipped", { targetPid, curPid }, { dataDir: effectiveDataDir, env: effectiveEnv });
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
      const selected = selector.selectConversation(reqData.conversationId);
      return { ok: true, selectedConversationId: selected, status: getStatus({}) };
    }

    return { ok: false, error: `Unknown action: ${action}` };
  }

  function startBridgeServer(port = 0) {
    return new Promise((resolve, reject) => {
      let boundPort = 0;
      const server = http.createServer(async (req, res) => {
        try {
          if (!validateLoopbackRequest(req, res, boundPort)) return;

          const providedToken = String(req.headers["x-pulse-token"] || "");
          if (!constantTimeEqual(providedToken, bridgeToken)) {
            sendJson(res, 401, { error: "unauthorized" });
            return;
          }

          const url = new URL(req.url || "/", `http://${req.headers.host}`);

          if (url.pathname === "/api/status") {
            if (req.method !== "GET" && req.method !== "POST") {
              sendJson(res, 405, { error: "method_not_allowed" });
              return;
            }
            if (req.method === "POST" && !isJsonContentType(req)) {
              sendJson(res, 415, { error: "unsupported_media_type" });
              return;
            }
            const body = req.method === "POST" ? await readJsonBody(req) : Object.fromEntries(url.searchParams.entries());
            sendJson(res, 200, getStatus(body), { noStore: true });
            return;
          }

          if (url.pathname === "/api/island") {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "method_not_allowed" });
              return;
            }
            if (!isJsonContentType(req)) {
              sendJson(res, 415, { error: "unsupported_media_type" });
              return;
            }
            const body = await readJsonBody(req);
            sendJson(res, 200, handleIslandAction(body), { noStore: true });
            return;
          }

          if (url.pathname === "/api/update") {
            if (req.method !== "POST") {
              sendJson(res, 405, { error: "method_not_allowed" });
              return;
            }
            if (!isJsonContentType(req)) {
              sendJson(res, 415, { error: "unsupported_media_type" });
              return;
            }
            const body = await readJsonBody(req);
            sendJson(res, 200, await handleUpdateAction(body), { noStore: true });
            return;
          }

          sendJson(res, 404, { error: "not_found" });
        } catch (err) {
          sendJson(res, Number(err?.statusCode || 500), { error: err?.message || "internal_error" });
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
    clearInterval(walCheckpointTimer);
    clearPendingDismiss("close");
    launcher.stop({ markDismissed: false });
    if (bridgeServer) {
      const srv = bridgeServer;
      bridgeServer = null;
      srv.closeAllConnections?.();
      await new Promise((r) => srv.close(() => r()));
    }
    try {
      store.checkpointWal("PASSIVE");
    } catch {}
    store.close();
  }

  return {
    bridgeToken,
    getBridgeUrl: () => bridgeUrl,
    getStatus,
    handleIslandAction,
    handleUpdateAction,
    launchIsland,
    startBridgeServer,
    checkpointWalOnce,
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
    ctrl.launchIsland(cfg);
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
      app.api("/api/update", (data) => ctrl.handleUpdateAction(data), "POST");
      await app.run();
      return;
    }
  }

  // Standalone browser preview mode (loopback-only with Host/Origin/Sec-Fetch-Site/Content-Type checks)
  const standalonePort = Number(process.env.AGY_PULSE_STANDALONE_PORT || 0);
  let boundWebPort = 0;
  webServer = http.createServer(async (req, res) => {
    try {
      if (!validateLoopbackRequest(req, res, boundWebPort)) return;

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
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        if (req.method === "POST" && !isJsonContentType(req)) {
          sendJson(res, 415, { error: "unsupported_media_type" });
          return;
        }
        const body = req.method === "POST" ? await readJsonBody(req) : Object.fromEntries(url.searchParams.entries());
        sendJson(res, 200, ctrl.getStatus(body), { noStore: true });
        return;
      }
      if (url.pathname === "/api/island") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        if (!isJsonContentType(req)) {
          sendJson(res, 415, { error: "unsupported_media_type" });
          return;
        }
        const body = await readJsonBody(req);
        sendJson(res, 200, ctrl.handleIslandAction(body), { noStore: true });
        return;
      }
      if (url.pathname === "/api/update") {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        if (!isJsonContentType(req)) {
          sendJson(res, 415, { error: "unsupported_media_type" });
          return;
        }
        const body = await readJsonBody(req);
        sendJson(res, 200, await ctrl.handleUpdateAction(body), { noStore: true });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      sendJson(res, Number(err?.statusCode || 500), { error: err?.message || "internal_error" });
    }
  });
  webServer.listen(standalonePort, "127.0.0.1", () => {
    const addr = webServer.address();
    boundWebPort = addr.port;
    console.log(`[agy-pulse] standalone dashboard on http://127.0.0.1:${addr.port} (island bridge :${bridge.port})`);
  });
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    logDiagError("sidecar", "fatal", err);
    process.exit(1);
  });
}
