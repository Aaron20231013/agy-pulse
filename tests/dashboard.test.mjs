import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { getDatabaseSync } from "../src/core/state-db.mjs";
import { APP_VERSION, APP_VERSION_LABEL } from "../src/core/version.mjs";
import { IslandLauncher } from "../sidecars/dashboard/island-launcher.mjs";
import { buildBundledIndexHtml, createDashboardController } from "../sidecars/dashboard/server.mjs";
import { createFakeLauncher, makeSandbox, readDiagLogs, REPO_ROOT, seedSummariesDb, writeFakeTranscript } from "./helpers.mjs";

test("dashboard sidecar: loopback security, 401/403/405/413/415, removed legacy routes, multi-session switching, and plugin cost", async () => {
  const sb = makeSandbox("agy-dash-bridge-");
  const now = Date.now();
  writeFakeTranscript(sb.agyDir, "conv-1", [
    { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(now - 30000).toISOString(), content: "one" },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(now - 20000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 100000, cache_read_tokens: 900000, output_tokens: 10000 }
  ]);
  writeFakeTranscript(sb.agyDir, "conv-2", [
    { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(now - 10000).toISOString(), content: "two" },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(now - 5000).toISOString(), model: "claude-sonnet-5-5-high", input_tokens: 50000, cache_read_tokens: 450000, output_tokens: 5000 }
  ]);

  const ctrl = createDashboardController({ dataDir: sb.dataDir, env: sb.env, islandLauncher: createFakeLauncher() });
  const bridge = await ctrl.startBridgeServer(0);
  try {
    // 401 missing token (query ?token= must also be rejected)
    assert.equal((await fetch(`${bridge.url}/api/status`)).status, 401);
    assert.equal((await fetch(`${bridge.url}/api/status?token=${bridge.token}`)).status, 401);

    // 403 cross-site
    assert.equal(
      (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token, "Sec-Fetch-Site": "cross-site" } })).status,
      403
    );

    // 405 wrong method & 415 non-JSON POST
    assert.equal(
      (await fetch(`${bridge.url}/api/island`, { method: "GET", headers: { "X-Pulse-Token": bridge.token } })).status,
      405
    );
    assert.equal(
      (await fetch(`${bridge.url}/api/status`, { method: "POST", headers: { "X-Pulse-Token": bridge.token, "Content-Type": "text/plain" }, body: "{}" })).status,
      415
    );

    // 413 oversized body
    assert.equal(
      (
        await fetch(`${bridge.url}/api/status`, {
          method: "POST",
          headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
          body: JSON.stringify({ pad: "x".repeat(70000) })
        })
      ).status,
      413
    );

    // Legacy dead page routes removed -> 404 JSON
    const deadIsland = await fetch(`${bridge.url}/island.html`, { headers: { "X-Pulse-Token": bridge.token } });
    assert.equal(deadIsland.status, 404);
    assert.equal((await deadIsland.json()).error, "not_found");
    const deadPane = await fetch(`${bridge.url}/pane`, { headers: { "X-Pulse-Token": bridge.token } });
    assert.equal(deadPane.status, 404);

    // Side pane explicitly queries conv-1 -> computes spentUsd, baseline cache discount not counted as plugin savings
    const sig1 = now + 1000;
    const stPane1 = await (
      await fetch(`${bridge.url}/api/status`, {
        method: "POST",
        headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-1", focused: true, visible: true, signalAtMs: sig1 })
      })
    ).json();
    assert.equal(stPane1.conversationId, "conv-1");
    assert.equal(stPane1.version, APP_VERSION);
    assert.equal(stPane1.versionLabel, APP_VERSION_LABEL);
    assert.equal(stPane1.hitTone, "jade");
    assert.ok(Math.abs(stPane1.cost.spentUsd - 0.585) < 0.002);
    assert.equal(stPane1.cost.savedTotalUsd, 0);
    assert.ok(Array.isArray(stPane1.recentSessions) && stPane1.recentSessions.length >= 2);

    // Record guardrail saving before model turn -> direct + reuse USD
    ctrl.store.db
      .prepare(
        "INSERT INTO savings_events (ts_ms, session_id, kind, tool, raw_bytes, returned_bytes, saved_bytes, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(now - 25000, "conv-1", "read_guard_large", "read_file", 400000, 0, 400000, "gemini-4-neon-xhigh");
    const stAfterGuard = await (
      await fetch(`${bridge.url}/api/status`, {
        method: "POST",
        headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-1", focused: true, visible: true, signalAtMs: sig1 })
      })
    ).json();
    assert.ok(Math.abs(stAfterGuard.cost.directSavedUsd - 0.3) < 0.002);
    assert.ok(Math.abs(stAfterGuard.cost.reuseSavedUsd - 0.015) < 0.002);
    assert.ok(Math.abs(stAfterGuard.cost.savedTotalUsd - 0.315) < 0.002);

    // Sidebar opt-out includeRecent:false skips recentSessions computation
    const stNoRecent = await (
      await fetch(`${bridge.url}/api/status`, {
        method: "POST",
        headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-1", focused: true, visible: true, signalAtMs: sig1, includeRecent: false })
      })
    ).json();
    assert.deepEqual(stNoRecent.recentSessions, []);

    // Background tool loop must not hijack island; small skew (<=1500ms) absorbed by hysteresis; newer human message switches; manual click switches back
    ctrl.store.setMeta("last_active_conv", "conv-2");
    ctrl.store.setMeta("last_active_user_at_ms", sig1 - 500);
    const islandStable = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandStable.conversationId, "conv-1");

    ctrl.store.setMeta("last_active_user_at_ms", sig1 + 800);
    const islandHysteresis = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandHysteresis.conversationId, "conv-1");

    ctrl.store.setMeta("last_active_user_at_ms", sig1 + 2000);
    const islandByUserMsg = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandByUserMsg.conversationId, "conv-2");

    const selRes = await (
      await fetch(`${bridge.url}/api/island`, {
        method: "POST",
        headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "selectConversation", conversationId: "conv-1" })
      })
    ).json();
    assert.equal(selRes.ok, true);
    assert.equal(selRes.status.conversationId, "conv-1");

    // Host last_user_view_time tracks tab views automatically without hijack from same-tab heartbeats
    const annDir = path.join(sb.agyDir, "annotations");
    fs.mkdirSync(annDir, { recursive: true });
    const viewBaseSec = Math.floor(Date.now() / 1000) + 10;
    fs.writeFileSync(
      path.join(annDir, "conv-2.pbtxt"),
      `title:"Conv Two" last_user_view_time:{seconds:${viewBaseSec} nanos:100000000}\n`,
      "utf8"
    );
    const islandByTabView = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandByTabView.conversationId, "conv-2", "viewing conv-2 tab must switch island even without a new message");

    // Manually click conv-1 while still sitting on conv-2 tab -> same-tab heartbeat on conv-2 must NOT snap back
    const selBack = await (
      await fetch(`${bridge.url}/api/island`, {
        method: "POST",
        headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "selectConversation", conversationId: "conv-1" })
      })
    ).json();
    assert.equal(selBack.status.conversationId, "conv-1");

    fs.writeFileSync(
      path.join(annDir, "conv-2.pbtxt"),
      `title:"Conv Two" last_user_view_time:{seconds:${viewBaseSec + 30} nanos:200000000}\n`,
      "utf8"
    );
    const islandHoldManual = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandHoldManual.conversationId, "conv-1", "same-tab heartbeat must not override manual chip selection");

    // Switching to a genuinely different tab (conv-1) supersedes manual pin and restores normal view tracking
    fs.writeFileSync(
      path.join(annDir, "conv-1.pbtxt"),
      `title:"Conv One" last_user_view_time:{seconds:${viewBaseSec + 45} nanos:300000000}\n`,
      "utf8"
    );
    const islandConfirm1 = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandConfirm1.conversationId, "conv-1");

    fs.writeFileSync(
      path.join(annDir, "conv-2.pbtxt"),
      `title:"Conv Two" last_user_view_time:{seconds:${viewBaseSec + 60} nanos:400000000}\n`,
      "utf8"
    );
    const islandFollowBack2 = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandFollowBack2.conversationId, "conv-2", "switching back to conv-2 after manual pin cleared must follow immediately");

    // Multi-window identical last_user_view_time (or <=1500ms jitter) must NOT ping-pong away from current island conversation
    const tiedViewSec = viewBaseSec + 90;
    fs.writeFileSync(
      path.join(annDir, "conv-1.pbtxt"),
      `title:"Conv One" last_user_view_time:{seconds:${tiedViewSec} nanos:500000000}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(annDir, "conv-2.pbtxt"),
      `title:"Conv Two" last_user_view_time:{seconds:${tiedViewSec} nanos:500000000}\n`,
      "utf8"
    );
    const islandTiedHold = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandTiedHold.conversationId, "conv-2", "identical last_user_view_time across open windows must preserve current island target");

    fs.writeFileSync(
      path.join(annDir, "conv-1.pbtxt"),
      `title:"Conv One" last_user_view_time:{seconds:${tiedViewSec + 2} nanos:700000000}\n`,
      "utf8"
    );
    const islandJitterHold = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandJitterHold.conversationId, "conv-2", "sub-2500ms cross-window view jitter must be absorbed by hysteresis");

    // Manual chip switch P->F, then switching IDE tab F->P within one poll cycle must NOT deadlock on baseViewConv
    const manualTo1 = await (
      await fetch(`${bridge.url}/api/island`, {
        method: "POST",
        headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "selectConversation", conversationId: "conv-1" })
      })
    ).json();
    assert.equal(manualTo1.status.conversationId, "conv-1");
    const bounceSec = tiedViewSec + 30;
    fs.writeFileSync(
      path.join(annDir, "conv-1.pbtxt"),
      `title:"Conv One" last_user_view_time:{seconds:${bounceSec} nanos:100000000}\n`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(annDir, "conv-2.pbtxt"),
      `title:"Conv Two" last_user_view_time:{seconds:${bounceSec + 5} nanos:100000000}\n`,
      "utf8"
    );
    const islandUnblockedReturn = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandUnblockedReturn.conversationId, "conv-2", "returning to origin tab after viewing another tab must break baseViewConv suppression immediately");

    // Stale (>120s old) baseView must not lock future returns after manual chip click
    const staleSec = Math.floor((Date.now() - 300_000) / 1000);
    fs.writeFileSync(path.join(annDir, "conv-1.pbtxt"), `title:"Conv One" last_user_view_time:{seconds:${staleSec} nanos:0}\n`, "utf8");
    fs.writeFileSync(path.join(annDir, "conv-2.pbtxt"), `title:"Conv Two" last_user_view_time:{seconds:${staleSec + 1} nanos:0}\n`, "utf8");
    await fetch(`${bridge.url}/api/island`, {
      method: "POST",
      headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "selectConversation", conversationId: "conv-1" })
    });
    assert.equal(ctrl.store.getMeta("island_manual_base_view_conv", ""), "", "stale view must not be stored as baseViewConv");

    // Active hook_user conversation resists cross-window view bounce within 3500ms
    const hookNowMs = Date.now() + 180_000;
    ctrl.store.setMeta("last_active_conv", "conv-1");
    ctrl.store.setMeta("last_active_user_at_ms", hookNowMs);
    const islandHookActive = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandHookActive.conversationId, "conv-1");
    const viewBounceMs = hookNowMs + 3000;
    fs.writeFileSync(
      path.join(annDir, "conv-2.pbtxt"),
      `title:"Conv Two" last_user_view_time:{seconds:${Math.floor(viewBounceMs / 1000)} nanos:${(viewBounceMs % 1000) * 1e6}}\n`,
      "utf8"
    );
    const islandHookHold = await (await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })).json();
    assert.equal(islandHookHold.conversationId, "conv-1", "view heartbeat within 3500ms must not hijack active hook_user session");

    // Locale switch persists EN / ZH
    const locEnJson = await (
      await fetch(`${bridge.url}/api/island`, {
        method: "POST",
        headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "setLocale", value: "en" })
      })
    ).json();
    assert.equal(locEnJson.locale, "en");
    const locZhJson = await (
      await fetch(`${bridge.url}/api/island`, {
        method: "POST",
        headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "setLocale", value: "zh" })
      })
    ).json();
    assert.equal(locZhJson.locale, "zh");

    // Repeated idle PASSIVE WAL checkpoints must deduplicate unchanged diag log entries
    ctrl.store.setMeta("wal_dedup_probe", "v1");
    const cp1 = ctrl.checkpointWalOnce();
    assert.ok(cp1 && cp1.log > 0);
    ctrl.checkpointWalOnce();
    const walLogsAfterIdle = readDiagLogs(sb.dataDir).filter((r) => r.event === "wal_checkpoint");
    assert.equal(walLogsAfterIdle.length, 1, "unchanged idle WAL checkpoint should not emit duplicate log entries");
    ctrl.store.setMeta("wal_dedup_probe", "x".repeat(Math.max(20000, (cp1.log + 4) * 4096)));
    const cp3 = ctrl.checkpointWalOnce();
    assert.ok(cp3 && cp3.log > cp1.log);
    const walLogsAfterGrowth = readDiagLogs(sb.dataDir).filter((r) => r.event === "wal_checkpoint");
    assert.equal(walLogsAfterGrowth.length, 2, "WAL page count change should emit a fresh checkpoint log entry");
  } finally {
    await ctrl.close();
    sb.cleanup();
  }
});

test("dashboard sidecar: subagent isolation, brand-new conv no bleed, selfDismiss race, and macOS lock guard", async () => {
  const sb = makeSandbox("agy-dash-iso-");
  let fakePid = 1001;
  let stopCalls = 0;
  const mockLauncher = {
    supported: true,
    platform: process.platform,
    dismissed: false,
    child: { pid: fakePid },
    isRunning() { return Boolean(this.child); },
    launch() {
      fakePid += 1;
      this.dismissed = false;
      this.child = { pid: fakePid };
      return { ok: true, pid: fakePid };
    },
    stop({ markDismissed = false } = {}) {
      stopCalls += 1;
      if (markDismissed) this.dismissed = true;
      this.child = null;
      return { ok: true };
    }
  };

  const ctrl = createDashboardController({ dataDir: sb.dataDir, env: sb.env, islandLauncher: mockLauncher });
  try {
    const emptyStatus = ctrl.getStatus({});
    assert.equal(emptyStatus.empty, true);
    assert.equal(emptyStatus.version, APP_VERSION);
    assert.equal(emptyStatus.versionLabel, APP_VERSION_LABEL);
    assert.equal(emptyStatus.hasCacheSample, false);

    // selfDismiss 300ms timer cancelled on rapid relaunch
    await ctrl.startBridgeServer(0);
    ctrl.handleIslandAction({ action: "dismiss", selfDismiss: true });
    await new Promise((r) => setTimeout(r, 40));
    ctrl.handleIslandAction({ action: "launch" });
    await new Promise((r) => setTimeout(r, 340));
    assert.equal(stopCalls, 0);
    assert.equal(mockLauncher.child?.pid, 1002);

    // Brand-new conv without transcript must not bleed stale conv; focused="false" must not pin
    const baseMs = Date.now() - 120_000;
    writeFakeTranscript(sb.agyDir, "conv-main-pin", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(baseMs).toISOString(), content: "main" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(baseMs + 1000).toISOString(), model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 0, output_tokens: 100 }
    ]);
    const brandNew = ctrl.getStatus({ conversationId: "conv-no-file", focused: true, visible: true });
    assert.equal(brandNew.empty, true);
    assert.equal(brandNew.conversationId, "");

    ctrl.getStatus({ conversationId: "conv-main-pin", focused: "false", visible: "false" });
    assert.equal(ctrl.store.getMeta("island_panel_conv", ""), "");

    // Subagent reqConv must not overwrite pinned main; polluted last_active_conv skipped by island
    writeFakeTranscript(sb.agyDir, "conv-sub-pin", [
      { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(baseMs + 2000).toISOString(), content: "[Message] sender=conv-main-pin recipient=conv-sub-pin run task" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(baseMs + 3000).toISOString(), model: "gemini-4-neon", input_tokens: 8000, cache_read_tokens: 0, output_tokens: 50 }
    ]);
    ctrl.getStatus({ conversationId: "conv-main-pin", focused: true, visible: true, signalAtMs: baseMs + 5000 });
    ctrl.getStatus({ conversationId: "conv-sub-pin", focused: true, visible: true, signalAtMs: baseMs + 9000 });
    assert.equal(ctrl.store.getMeta("island_panel_conv"), "conv-main-pin");

    // Repeated focused polling without explicit signalAtMs must not bump island_panel_signal_ms or rewrite meta
    ctrl.getStatus({ conversationId: "conv-main-pin", focused: true, visible: true });
    ctrl.getStatus({ conversationId: "conv-main-pin", focused: true, visible: true, signalAtMs: 0 });
    assert.equal(ctrl.store.getMeta("island_panel_signal_ms"), baseMs + 5000);

    // Switching to another main conversation without explicit signalAtMs still pins it once
    writeFakeTranscript(sb.agyDir, "conv-main-pin-2", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(baseMs + 3000).toISOString(), content: "main 2" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(baseMs + 4000).toISOString(), model: "gemini-4-neon", input_tokens: 9000, cache_read_tokens: 0, output_tokens: 80 }
    ]);
    ctrl.getStatus({ conversationId: "conv-main-pin-2", focused: true, visible: true });
    assert.equal(ctrl.store.getMeta("island_panel_conv"), "conv-main-pin-2");
    const switchedSignalMs = ctrl.store.getMeta("island_panel_signal_ms");
    assert.ok(switchedSignalMs > baseMs + 5000);
    ctrl.store.setMeta("island_panel_conv", "conv-main-pin");
    ctrl.store.setMeta("island_panel_signal_ms", baseMs + 5000);

    ctrl.store.setMeta("last_active_conv", "conv-sub-pin");
    ctrl.store.setMeta("last_active_user_at_ms", baseMs + 20000);
    assert.equal(ctrl.getStatus({}).conversationId, "conv-main-pin");

    // DB-only subagent (no [Message] sender= in transcript head) must NOT overwrite island_panel_conv while summaries DB is locked
    writeFakeTranscript(sb.agyDir, "conv-db-only-sub", [
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(baseMs + 25000).toISOString(), model: "gemini-4-neon", input_tokens: 4000, cache_read_tokens: 0, output_tokens: 40 }
    ]);
    seedSummariesDb(sb.agyDir, [
      { id: "conv-db-only-sub", parentId: "conv-main-pin", agentName: "worker", nestingDepth: 1, lastModifiedTime: new Date(baseMs + 25000).toISOString() }
    ]);
    const DatabaseSync = getDatabaseSync();
    const locker = new DatabaseSync(path.join(sb.agyDir, "conversation_summaries.db"));
    locker.exec("BEGIN EXCLUSIVE");
    try {
      const paneStatus = ctrl.getStatus({ conversationId: "conv-db-only-sub", focused: true, visible: true, signalAtMs: baseMs + 30000 });
      assert.equal(paneStatus.conversationId, "conv-db-only-sub");
      assert.equal(ctrl.store.getMeta("island_panel_conv"), "conv-main-pin", "unverified session during DB busy must not overwrite pinned panel conv");
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }

    // IslandLauncher.stop() on an already-stopped instance must be a quiet no-op (no childPid:0 or mac_lock_skip noise)
    const idleLauncher = new IslandLauncher({ dataDir: sb.dataDir, env: sb.env });
    const beforeStopLogs = readDiagLogs(sb.dataDir).filter((r) => r.comp === "island").length;
    const stopIdleRes = idleLauncher.stop({ markDismissed: false });
    assert.equal(stopIdleRes.alreadyStopped, true);
    const afterStopLogs = readDiagLogs(sb.dataDir).filter((r) => r.comp === "island").length;
    assert.equal(afterStopLogs, beforeStopLogs, "stop() with no running child must not emit stopped/mac_lock_skip logs");

    // macOS lock cleanup guards
    if (process.platform === "darwin") {
      const lockPath = path.join(sb.dataDir, "island-mac.lock");
      const launcher = new IslandLauncher({ dataDir: sb.dataDir, env: sb.env });
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 424242 }), "utf8");
      launcher._cleanMacLock(0);
      assert.equal(fs.existsSync(lockPath), true);
      launcher._cleanMacLock(111111);
      assert.equal(fs.existsSync(lockPath), true);
      fs.writeFileSync(lockPath, "{broken-json", "utf8");
      launcher._cleanMacLock(424242);
      assert.equal(fs.existsSync(lockPath), true);
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 424242 }), "utf8");
      launcher._cleanMacLock(424242);
      assert.equal(fs.existsSync(lockPath), false);
    }
  } finally {
    await ctrl.close();
    sb.cleanup();
  }
});

test("dashboard UI bundle & native macOS/Windows islands static integrity checks", () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "sidecars/dashboard/ui/island.html")), false, "dead island.html must be removed");

  const paneHtml = buildBundledIndexHtml();
  assert.match(paneHtml, /role="toolbar"/);
  assert.match(paneHtml, /id="pop-cost-spent"/);
  assert.match(paneHtml, /id="pop-cost-saved"/);
  assert.match(paneHtml, /id="btn-lang-en"/);
  assert.match(paneHtml, /id="btn-lang-zh"/);
  assert.match(paneHtml, new RegExp(`id="pop-version"[^>]*>${APP_VERSION_LABEL.replace(/\./g, "\\.")}<`));
  assert.match(paneHtml, /popovertarget="update-popover"/);
  assert.match(paneHtml, /id="update-popover"/);
  assert.match(paneHtml, /\/api\/update/);
  assert.doesNotMatch(paneHtml, /id="btn-lock"/);
  assert.doesNotMatch(paneHtml, /--coral/);
  assert.doesNotMatch(paneHtml, /--amber-soft/);
  assert.doesNotMatch(paneHtml, /--amber-high-soft/);
  // Ensure String.prototype.replace did not swallow `$$` in fmtUsd template literals
  assert.match(paneHtml, /return `\$\$\{v\.toFixed\(2\)\}`/);
  assert.match(paneHtml, /\.spec-axis\s*\{[^}]*grid-template-columns:\s*repeat\(20,\s*minmax\(0,\s*1fr\)\)[^}]*padding:\s*0 8px;/s);
  assert.match(paneHtml, /\.spec-bar\.cold\s*\{\s*background:\s*var\(--slate\);\s*\}/);
  assert.match(paneHtml, /function fmtTurnTime\(/);
  assert.match(paneHtml, /fmtTurnTime\(turn\.tsMs\)/);
  assert.match(paneHtml, /x\.tsMs \|\| 0/);
  assert.match(paneHtml, /x\.bustCause/);
  assert.match(paneHtml, /st\.hitTone/);
  assert.match(paneHtml, /st\.dotTone/);
  assert.match(paneHtml, /isPanelLayoutVisible/);
  assert.match(paneHtml, /ResizeObserver/);
  assert.match(paneHtml, /IntersectionObserver/);
  assert.match(paneHtml, /startHiddenProbe/);
  assert.match(paneHtml, /AbortController/);
  assert.match(paneHtml, /panelSignalAtMs = wasPanelLayoutVisible \? Date\.now\(\) : 0/);
  assert.match(paneHtml, /inheritedSpentUsd/);
  assert.match(paneHtml, /\[fork\] \$\{st\.title\}/);
  assert.match(paneHtml, /st\.hasCacheSample !== false/);
  // Lightweight inline bridge replaces /preload.js to prevent get-conversation-metadata event accumulation
  assert.doesNotMatch(paneHtml, /<script src="\/preload\.js">/);
  assert.match(paneHtml, /window\.sidecar = \{/);
  assert.doesNotMatch(paneHtml, /\/_sidecar\/get-conversation-metadata/);

  // Pure native AppKit macOS island checks
  const macIslandSrc = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/island-mac.js"), "utf8");
  assert.doesNotMatch(macIslandSrc, /WebKit|WKWebView/);
  assert.doesNotMatch(macIslandSrc, /\.CGColor\b/);
  assert.match(macIslandSrc, /NSTrackingArea/);
  assert.match(macIslandSrc, /NSWorkspaceDidActivateApplicationNotification/);
  assert.match(macIslandSrc, /maskImageCache/);
  assert.match(macIslandSrc, /flushDetailView/);
  assert.match(macIslandSrc, /st\.hitTone/);
  assert.match(macIslandSrc, /st\.dotTone/);
  assert.match(macIslandSrc, /\.toFixed\(2\) \+ "M"/);
  assert.match(macIslandSrc, /wsCounts\[s\.workspaceName\] > 1/);
  assert.match(macIslandSrc, /rawBaseCounts\[bBase\] > 1/);
  assert.match(macIslandSrc, /\[fork\] /);
  assert.match(macIslandSrc, /hasSample \? Math\.round\(weightedHit \* 100\) \+ "%" : "--"/);
  assert.match(macIslandSrc, /if \(isDragging \|\| isMenuOpen\) return;/);
  assert.match(macIslandSrc, /typeof timeoutSec === "number" && timeoutSec > 0 \? timeoutSec : 0\.5/);
  assert.match(macIslandSrc, /action:\s*"dismiss",\s*selfDismiss:\s*true\s*\},\s*0\.25\)/);

  // Windows WPF island checks
  const winIslandSrc = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/island-win.ps1"), "utf8");
  assert.doesNotMatch(winIslandSrc, /\{0:0\.1\}k/);
  assert.match(winIslandSrc, /\{0:0\.0\}k/);
  assert.match(winIslandSrc, /\{0:0\.00\}M/);
  assert.match(winIslandSrc, /System\.Threading\.Mutex/);
  assert.match(winIslandSrc, /WaitOne\(2500\)/);
  assert.match(winIslandSrc, /0x08000000/);
  assert.match(winIslandSrc, /AppsUseLightTheme/);
  assert.doesNotMatch(winIslandSrc, /ShowDialog\(/);
  assert.match(winIslandSrc, /OnExplicitShutdown/);
  assert.match(winIslandSrc, /JavaScriptSerializer/);
  assert.match(winIslandSrc, /x:Name="SessRow"/);
  assert.match(winIslandSrc, /x:Name="Chip0"/);
  assert.match(winIslandSrc, /\$e\.Handled = \$true/);
  assert.match(winIslandSrc, /Get-Content \$cfgPath -Raw -Encoding UTF8/);
  assert.match(winIslandSrc, /Get-Content \$posPath -Raw -Encoding UTF8/);
  assert.match(winIslandSrc, /\$script:lastRenderKey/);
  assert.match(winIslandSrc, /FromMilliseconds\(5000\)/);
  assert.match(winIslandSrc, /\$st\.hitTone/);
  assert.match(winIslandSrc, /\$st\.dotTone/);
  assert.match(winIslandSrc, /\$wsCounts\[\[string\]\$rs\.workspaceName\] -gt 1/);
  assert.match(winIslandSrc, /\$chipRawBaseCounts\[\$bName\] -gt 1/);
  assert.match(winIslandSrc, /\[fork\] /);
  assert.match(winIslandSrc, /-and \$hasSample/);

  if (process.platform === "win32") {
    const psOut = spawnSync(
      "powershell",
      ["-NoProfile", "-Command", "$inv=[System.Globalization.CultureInfo]::InvariantCulture; [string]::Format($inv,'{0:0.0}k',120000/1000.0) + '|' + [string]::Format($inv,'{0:0.00}M',1250000/1000000.0)"],
      { encoding: "utf8", windowsHide: true }
    );
    assert.equal(psOut.status, 0);
    assert.equal(psOut.stdout.trim(), "120.0k|1.25M");
  }
});

test("dashboard side-pane polling recovers from hide-during-fetch race, stays silent while hidden, and times out hung fetches", async () => {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/ui/app.js"), "utf8");
  const i18nSrc = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/ui/i18n.js"), "utf8");
  const fmtSrc = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/ui/format.js"), "utf8");

  function makeEl(id = "") {
    const attrs = new Map();
    const classes = new Set();
    return {
      id,
      dataset: {},
      style: {},
      textContent: "",
      title: "",
      tabIndex: 0,
      children: [],
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => (force === undefined ? (classes.has(n) ? classes.delete(n) : classes.add(n)) : force ? classes.add(n) : classes.delete(n)),
        contains: (n) => classes.has(n)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      addEventListener() {},
      querySelectorAll: () => [],
      focus() {}
    };
  }

  let layoutVisible = true;
  let nowMs = 1_700_000_000_000;
  let nextTimerId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  const fetchCalls = [];
  const pendingFetches = [];

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  const docEl = {
    lang: "en",
    style: {},
    setAttribute() {},
    getAttribute: () => "dark",
    getBoundingClientRect: () => (layoutVisible ? { width: 340, height: 800 } : { width: 0, height: 0 })
  };
  const winListeners = new Map();
  const docListeners = new Map();

  class FakeAbortController {
    constructor() {
      this.signal = { aborted: false, listeners: [], addEventListener(t, fn) { if (t === "abort") this.listeners.push(fn); } };
    }
    abort() {
      if (this.signal.aborted) return;
      this.signal.aborted = true;
      for (const fn of this.signal.listeners) fn();
    }
  }

  const sandbox = {
    console,
    Date: { now: () => nowMs },
    navigator: { language: "zh-CN" },
    AbortController: FakeAbortController,
    HTMLElement: function HTMLElement() {},
    getComputedStyle: () => ({ visibility: "visible", display: "block", direction: "ltr" }),
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timeouts.set(id, { fn, due: nowMs + Number(ms || 0) });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    setInterval(fn, ms) {
      const id = nextTimerId++;
      intervals.set(id, { fn, step: Number(ms || 0), due: nowMs + Number(ms || 0) });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    document: {
      visibilityState: "visible",
      documentElement: docEl,
      activeElement: null,
      hasFocus: () => false,
      getElementById: (id) => getEl(id),
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(tag),
      addEventListener: (t, fn) => {
        if (!docListeners.has(t)) docListeners.set(t, []);
        docListeners.get(t).push(fn);
      }
    },
    window: null
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = (t, fn) => {
    if (!winListeners.has(t)) winListeners.set(t, []);
    winListeners.get(t).push(fn);
  };
  sandbox.sidecar = {
    conversationId: "conv-pane-race",
    ui: { setTabTitle() {} },
    fetch(url, options = {}) {
      const body = options.body ? JSON.parse(options.body) : {};
      const entry = { url, body, signal: options.signal || null, resolve: null, reject: null };
      fetchCalls.push(entry);
      return new Promise((resolve, reject) => {
        entry.resolve = resolve;
        entry.reject = reject;
        if (options.signal) {
          options.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }
        pendingFetches.push(entry);
      });
    }
  };
  sandbox.__AGY_PULSE_SPECTRUM = { createSpectrumRenderer: () => ({ render() {} }) };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(i18nSrc, ctx);
  vm.runInContext(fmtSrc, ctx);
  vm.runInContext(appSrc, ctx);

  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const advanceTime = async (ms) => {
    const target = nowMs + ms;
    while (true) {
      let nextDue = Infinity;
      let kind = "";
      let key = null;
      for (const [id, t] of timeouts.entries()) {
        if (t.due <= target && t.due < nextDue) {
          nextDue = t.due;
          kind = "timeout";
          key = id;
        }
      }
      for (const [id, iv] of intervals.entries()) {
        if (iv.due <= target && iv.due < nextDue) {
          nextDue = iv.due;
          kind = "interval";
          key = id;
        }
      }
      if (!kind) break;
      nowMs = nextDue;
      if (kind === "timeout") {
        const t = timeouts.get(key);
        timeouts.delete(key);
        t.fn();
      } else {
        const iv = intervals.get(key);
        iv.due += iv.step;
        iv.fn();
      }
      await flushMicrotasks();
    }
    nowMs = target;
  };
  const makeStatusResp = (ctxTokens) => ({
    ok: true,
    json: async () => ({
      ok: true,
      empty: false,
      conversationId: "conv-pane-race",
      model: "gemini-4-neon",
      currentContextTokens: ctxTokens,
      usagePct: Math.round((ctxTokens / 512000) * 100),
      turnCount: 5,
      weightedHitRate: 0.85,
      cacheTtlSec: 900,
      ttlRemainingSec: 800,
      ttlStatus: "warm",
      cost: { spentUsd: 1.2, savedTotalUsd: 0.4 },
      savings: { session: { estSavedTokens: 1000 }, lifetime: { estSavedTokens: 2000 } },
      island: { running: true, supported: true }
    })
  });

  // 1. Initial mount poll fires while visible; hide panel BEFORE fetch resolves (reproduces the race)
  assert.equal(fetchCalls.length, 1);
  const firstSignalMs = fetchCalls[0].body.signalAtMs;
  assert.ok(firstSignalMs > 0);
  layoutVisible = false;
  pendingFetches.shift().resolve(makeStatusResp(163700));
  await flushMicrotasks();
  assert.equal(getEl("pop-ctx").textContent, "163.7k");

  // 2. While hidden for 5s, zero /api/status requests must fire (only local visibility probe runs)
  await advanceTime(5000);
  assert.equal(fetchCalls.length, 1, "hidden pane must not poll /api/status");

  // 3. Switch back to visible WITHOUT firing ResizeObserver or visibilitychange: probe must recover polling
  layoutVisible = true;
  await advanceTime(1200);
  assert.equal(fetchCalls.length, 2, "probe must wake poll() after tab becomes visible again");
  assert.ok(fetchCalls[1].body.signalAtMs > firstSignalMs, "panel signalAtMs must advance on hidden->visible recovery");
  pendingFetches.shift().resolve(makeStatusResp(217200));
  await flushMicrotasks();
  assert.equal(getEl("pop-ctx").textContent, "217.2k");

  // 4. Hung fetch times out via AbortController and releases polling lock so next cycle succeeds
  await advanceTime(2000);
  assert.equal(fetchCalls.length, 3);
  const hungEntry = pendingFetches.shift();
  await advanceTime(8500);
  assert.equal(hungEntry.signal.aborted, true, "hung fetch must be aborted on timeout");
  await advanceTime(2000);
  assert.equal(fetchCalls.length, 4, "polling must resume after aborted fetch");
  pendingFetches.shift().resolve(makeStatusResp(240300));
  await flushMicrotasks();
  assert.equal(getEl("pop-ctx").textContent, "240.3k");
});
