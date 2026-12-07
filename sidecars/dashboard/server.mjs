import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { analyzeTranscriptCache, findTranscriptForConversation } from "../../src/core/cache-analyzer.mjs";
import { getDataDir, getEffectiveConfig, resolveEffectiveLocale, updateConfigFile } from "../../src/core/config.mjs";
import { logDiag, logDiagError } from "../../src/core/diag-log.mjs";
import { StateStore } from "../../src/core/state-db.mjs";
import { listChildConversationIds } from "../../src/core/summary-meta.mjs";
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
    .replace("<!-- INLINE_STYLES -->", `<style>\n${css}\n</style>`)
    .replace("<!-- INLINE_SCRIPT -->", `<script>\n${js}\n</script>`);
}

function buildIslandHtml(bridgeToken) {
  const html = readUiAsset("island.html");
  return html.replace("__PULSE_BRIDGE_TOKEN__", JSON.stringify(bridgeToken));
}

function isAllowedLoopbackHost(hostHeader) {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(hostHeader.trim());
}

function isAllowedOrigin(originHeader) {
  if (!originHeader) return true;
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(originHeader.trim());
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

  function resolveTargetConversation(reqData = {}) {
    const lockedConv = String(store.getMeta("locked_conv", "") || "").trim();
    const reqConv = typeof reqData.conversationId === "string" ? reqData.conversationId.trim() : "";
    const isFocused = Boolean(reqData.focused);
    const isVisible = Boolean(reqData.visible);
    const rawSignal = Number(reqData.signalAtMs || 0);
    const hasExplicitSignal = Number.isFinite(rawSignal) && rawSignal > 0;

    // Update persistent side-pane binding ONLY on genuinely newer foreground/tab transitions.
    // No timeout fallback: background PreInvocation/SessionStart hooks never hijack the floating island.
    if (reqConv && (isFocused || isVisible)) {
      const cur = getPinnedPanelState();
      const effectiveSignal = hasExplicitSignal ? rawSignal : isFocused ? Date.now() : 0;
      if (!cur.convId || reqConv === cur.convId) {
        if (effectiveSignal > cur.signalAtMs || !cur.convId) {
          setPinnedPanelState(reqConv, Math.max(cur.signalAtMs, effectiveSignal));
        }
      } else if (effectiveSignal > cur.signalAtMs) {
        setPinnedPanelState(reqConv, effectiveSignal);
      }
    }

    // 1. Explicit manual lock wins for both side pane & floating island
    if (lockedConv) {
      const lockedFound = findTranscriptForConversation(lockedConv, { exactOnly: true, env: effectiveEnv });
      if (lockedFound) {
        return { found: lockedFound, sessionLocked: true, lockedConv };
      }
      // Clear dangling lock if transcript was deleted
      store.setMeta("locked_conv", "");
    }

    // 2. Explicit conversationId from side pane always reflects that pane's own conversation
    if (reqConv) {
      const exact = findTranscriptForConversation(reqConv, { exactOnly: true, env: effectiveEnv });
      if (exact) return { found: exact, sessionLocked: false, lockedConv: "" };
    }

    // 3. Persistent side-pane binding for floating island (never expires back to background tasks)
    const pinned = getPinnedPanelState();
    if (pinned.convId) {
      const pinnedFound = findTranscriptForConversation(pinned.convId, { exactOnly: true, env: effectiveEnv });
      if (pinnedFound) {
        return { found: pinnedFound, sessionLocked: false, lockedConv: "" };
      }
      setPinnedPanelState("", 0);
    }

    // 4. Cold-start ONLY (when no side pane has ever bound yet): pick once and pin with signalAtMs=0
    // so background tasks still cannot jump the island, while opening any side pane takes over cleanly.
    const lastActive = String(store.getMeta("last_active_conv", "") || "").trim();
    let initialFound = null;
    if (lastActive) {
      initialFound = findTranscriptForConversation(lastActive, { exactOnly: true, env: effectiveEnv });
    }
    if (!initialFound) {
      initialFound = findTranscriptForConversation("", { exactOnly: false, env: effectiveEnv });
    }
    if (initialFound?.conversationId) {
      setPinnedPanelState(initialFound.conversationId, 0);
    }
    return { found: initialFound, sessionLocked: false, lockedConv: "" };
  }

  function getStatus(reqData = {}) {
    const cfg = getEffectiveConfig(effectiveEnv);
    const resolvedLocale = resolveEffectiveLocale(cfg.locale, effectiveEnv);
    const { found, sessionLocked, lockedConv } = resolveTargetConversation(reqData);

    const islandState = {
      running: launcher.isRunning(),
      supported: launcher.supported,
      autoLaunch: cfg.islandAutoLaunch !== false,
      hostOnly: cfg.islandHostOnly !== false,
      dismissed: launcher.dismissed,
      platform: launcher.platform
    };

    if (!found) {
      const savings = store.getSavingsSummary(null);
      return {
        ok: true,
        empty: true,
        conversationId: "",
        title: "",
        workspaceName: "",
        model: "waiting",
        modelProfile: { windowTokens: 200000, warnTokens: 120000, criticalTokens: 160000, defaultTtlSec: 300 },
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
        cacheTtlSec: cfg.cacheTtlSec || 300,
        ttlSource: cfg.cacheTtlSec ? "config" : "auto",
        idleSec: 0,
        ttlRemainingSec: 0,
        ttlStatus: "cold",
        contextComposition: { file: 0, terminal: 0, search: 0, dialogue: 0, other: 0 },
        topContextDeltas: [],
        recentTurns: [],
        subagentBreakdown: [],
        savings,
        sessionLocked: false,
        lockedConversationId: "",
        themeMode: cfg.themeMode || "dark",
        locale: resolvedLocale,
        localeMode: cfg.locale || "auto",
        island: islandState
      };
    }

    const analysis = analyzeTranscriptCache(found.transcriptPath, {
      config: cfg,
      conversationId: found.conversationId,
      env: effectiveEnv
    });
    const childIds = listChildConversationIds(found.conversationId, { env: effectiveEnv });
    const savings = store.getSavingsSummary(found.conversationId, {
      extraSessionIds: childIds,
      sessionStartMs: analysis.sessionStartMs
    });

    return {
      ok: true,
      empty: false,
      ...analysis,
      savings,
      sessionLocked,
      lockedConversationId: lockedConv,
      themeMode: cfg.themeMode || "dark",
      locale: resolvedLocale,
      localeMode: cfg.locale || "auto",
      island: islandState
    };
  }

  function handleIslandAction(reqData = {}) {
    const action = String(reqData.action || "").trim();
    const cfg = getEffectiveConfig(effectiveEnv);

    if (action === "launch") {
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
      launcher.stop({ markDismissed: true });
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

    if (action === "setLock") {
      const targetId = typeof reqData.conversationId === "string" ? reqData.conversationId.trim() : "";
      if (targetId) {
        store.setMeta("locked_conv", targetId);
      } else {
        store.setMeta("locked_conv", "");
      }
      return { ok: true, lockedConversationId: targetId, status: getStatus(reqData) };
    }

    return { ok: false, error: `Unknown action: ${action}` };
  }

  function startBridgeServer(port = 0) {
    return new Promise((resolve, reject) => {
      const server = http.createServer(async (req, res) => {
        try {
          if (!isAllowedLoopbackHost(req.headers.host)) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "forbidden_host" }));
            return;
          }
          const secFetch = String(req.headers["sec-fetch-site"] || "").toLowerCase();
          if (secFetch === "cross-site") {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "cross_site_blocked" }));
            return;
          }
          if (!isAllowedOrigin(req.headers.origin)) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "forbidden_origin" }));
            return;
          }

          const url = new URL(req.url || "/", `http://${req.headers.host}`);
          const providedToken = String(req.headers["x-pulse-token"] || url.searchParams.get("token") || "");
          if (providedToken !== bridgeToken) {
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
            res.end(buildBundledIndexHtml().replace('<script src="/preload.js"></script>', shim));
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
        bridgeUrl = `http://127.0.0.1:${addr.port}`;
        resolve({ server, port: addr.port, url: bridgeUrl, token: bridgeToken });
      });
    });
  }

  async function close() {
    launcher.stop({ markDismissed: false });
    if (bridgeServer) {
      await new Promise((r) => bridgeServer.close(() => r()));
      bridgeServer = null;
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
  logDiag("sidecar", "bridge_ready", { port: bridge.port, standalone });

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

  const shutdown = async () => {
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

  // Standalone browser preview mode
  const standalonePort = Number(process.env.AGY_PULSE_STANDALONE_PORT || 0);
  const webServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(buildBundledIndexHtml());
        return;
      }
      if (url.pathname === "/preload.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end("");
        return;
      }
      if (url.pathname === "/api/status") {
        const body = req.method === "POST" ? await readJsonBody(req) : Object.fromEntries(url.searchParams.entries());
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(ctrl.getStatus(body)));
        return;
      }
      if (url.pathname === "/api/island" && req.method === "POST") {
        const body = await readJsonBody(req);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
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
    console.log(`[agy-pulse] standalone dashboard on http://127.0.0.1:${addr.port} (island bridge :${bridge.port})`);
  });
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    logDiagError("sidecar", "fatal", err);
    process.exit(1);
  });
}
