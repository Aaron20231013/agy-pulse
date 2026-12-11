import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { APP_VERSION, APP_VERSION_LABEL, formatVersionLabel } from "../src/core/version.mjs";
import { installPlugin, runDoctor, uninstallPlugin } from "../src/cli/install.mjs";
import { buildStatsReport, formatLogLines, formatStatsReport, readDiagEntries } from "../src/cli/report.mjs";
import { logDiag } from "../src/core/diag-log.mjs";
import { makeSandbox, REPO_ROOT, withStore, writeFakeTranscript } from "./helpers.mjs";

test("version sync across package.json, plugin.json, version.mjs, and UI", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  assert.equal(pkg.version, "1.3.17");
  assert.equal(plugin.version, pkg.version);
  assert.equal(APP_VERSION, pkg.version);
  assert.equal(APP_VERSION_LABEL, "v1.3.17");
  assert.equal(formatVersionLabel("1.2.0"), "v1.2");
  assert.equal(formatVersionLabel("1.2.3"), "v1.2.3");
  assert.equal(formatVersionLabel("1.3.0-rc.1"), "v1.3.0-rc.1");

  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/ui/index.html"), "utf8");
  assert.match(indexHtml, new RegExp(`id="pop-version"[^>]*>${APP_VERSION_LABEL.replace(/\./g, "\\.")}<`));
});

test("installer: atomic staging install, doctor, uninstall lifecycle, and foreign-directory safety guards", () => {
  const sb = makeSandbox("agy-install-");
  try {
    const ins = installPlugin({ env: sb.env, silent: true });
    assert.equal(ins.ok, true);
    assert.ok(fs.existsSync(path.join(ins.targetDir, "plugin.json")));
    const expectSidecar = process.platform !== "linux";
    assert.equal(ins.sidecarInstalled, expectSidecar);
    assert.equal(fs.existsSync(path.join(ins.targetDir, "sidecars/dashboard/sidecar.json")), expectSidecar);
    if (expectSidecar) {
      assert.ok(fs.existsSync(path.join(ins.targetDir, "sidecars/dashboard/ui/spectrum.js")));
      assert.ok(fs.existsSync(path.join(ins.targetDir, "sidecars/dashboard/ui/sidecar-bridge.js")));
      assert.equal(fs.existsSync(path.join(ins.targetDir, "sidecars/dashboard/ui/island.html")), false);
    }

    const doc = runDoctor({ env: sb.env });
    assert.equal(doc.ok, true);
    assert.equal(doc.checks.find((c) => c.name === "plugin_install").ok, true);
    assert.equal(doc.checks.find((c) => c.name === "sidecar").ok, true);
    assert.equal(doc.checks.find((c) => c.name === "hook_contracts").ok, true);

    // Doctor flags stale installed plugin version while keeping overall required checks green
    const installedManifestPath = path.join(ins.targetDir, "plugin.json");
    const staleManifest = JSON.parse(fs.readFileSync(installedManifestPath, "utf8"));
    staleManifest.version = "1.3.14";
    fs.writeFileSync(installedManifestPath, JSON.stringify(staleManifest, null, 2), "utf8");
    const staleDoc = runDoctor({ env: sb.env });
    assert.equal(staleDoc.ok, true);
    const stalePluginCheck = staleDoc.checks.find((c) => c.name === "plugin_install");
    assert.equal(stalePluginCheck.ok, false);
    assert.match(stalePluginCheck.detail, new RegExp(`installed v1\\.3\\.14 != repo v${APP_VERSION.replace(/\./g, "\\.")}`));

    // Reinstall over existing valid agy-pulse dir creates backup and succeeds atomically
    const ins2 = installPlugin({ env: sb.env, silent: true });
    assert.equal(ins2.ok, true);
    assert.ok(ins2.backupDir && fs.existsSync(ins2.backupDir));

    const un = uninstallPlugin({ env: sb.env, purge: true, silent: true });
    assert.equal(un.removedPlugin, true);
    assert.equal(un.removedData, true);

    // Rejects uninstall of non-agy-pulse plugin
    const bogusPluginDir = path.join(sb.root, "bogus-cfg", "plugins", "agy-pulse");
    fs.mkdirSync(bogusPluginDir, { recursive: true });
    fs.writeFileSync(path.join(bogusPluginDir, "plugin.json"), JSON.stringify({ name: "other-plugin" }), "utf8");
    assert.throws(
      () => uninstallPlugin({ env: { ...sb.env, ANTIGRAVITY_CONFIG_DIR: path.join(sb.root, "bogus-cfg") }, silent: true }),
      /expected "agy-pulse"/
    );

    // Rejects overwriting a foreign non-empty target dir that lacks plugin.json
    const foreignCfg = path.join(sb.root, "foreign-cfg");
    const foreignTarget = path.join(foreignCfg, "plugins", "agy-pulse");
    fs.mkdirSync(foreignTarget, { recursive: true });
    fs.writeFileSync(path.join(foreignTarget, "important-user-file.txt"), "do not overwrite\n", "utf8");
    assert.throws(
      () => installPlugin({ env: { ...sb.env, ANTIGRAVITY_CONFIG_DIR: foreignCfg }, silent: true }),
      /missing plugin\.json/i
    );
    assert.equal(fs.readFileSync(path.join(foreignTarget, "important-user-file.txt"), "utf8"), "do not overwrite\n");
  } finally {
    sb.cleanup();
  }
});

test("installer: platform-specific sidecar/island defaults and CLI stats/logs reports", () => {
  const sb = makeSandbox("agy-install-linux-");
  try {
    // Linux default skips sidecar/island and sets islandAutoLaunch=false
    const linuxDefault = installPlugin({ env: sb.env, silent: true, platform: "linux" });
    assert.equal(linuxDefault.sidecarInstalled, false);
    assert.equal(fs.existsSync(path.join(linuxDefault.targetDir, "sidecars")), false);
    const cfgObj = JSON.parse(fs.readFileSync(path.join(sb.dataDir, "config.json"), "utf8"));
    assert.equal(cfgObj.islandAutoLaunch, false);
    const linuxDoc = runDoctor({ env: sb.env, platform: "linux" });
    assert.equal(linuxDoc.ok, true);
    assert.match(linuxDoc.checks.find((c) => c.name === "sidecar").detail, /skipped/);

    // Linux with explicit --with-sidecar includes sidecar web UI but omits macOS/Windows island scripts
    const linuxWithSidecar = installPlugin({ env: sb.env, silent: true, platform: "linux", sidecar: true });
    assert.equal(linuxWithSidecar.sidecarInstalled, true);
    assert.ok(fs.existsSync(path.join(linuxWithSidecar.targetDir, "sidecars/dashboard/sidecar.json")));
    assert.equal(fs.existsSync(path.join(linuxWithSidecar.targetDir, "sidecars/dashboard/island-mac.js")), false);
    assert.equal(fs.existsSync(path.join(linuxWithSidecar.targetDir, "sidecars/dashboard/island-win.ps1")), false);

    // Windows includes only island-win.ps1; macOS includes only island-mac.js
    const winIns = installPlugin({ env: sb.env, silent: true, platform: "win32" });
    assert.ok(fs.existsSync(path.join(winIns.targetDir, "sidecars/dashboard/island-win.ps1")));
    assert.equal(fs.existsSync(path.join(winIns.targetDir, "sidecars/dashboard/island-mac.js")), false);

    const macIns = installPlugin({ env: sb.env, silent: true, platform: "darwin" });
    assert.ok(fs.existsSync(path.join(macIns.targetDir, "sidecars/dashboard/island-mac.js")));
    assert.equal(fs.existsSync(path.join(macIns.targetDir, "sidecars/dashboard/island-win.ps1")), false);

    // Verify stats & logs reports against seeded DB, transcript, and diag log
    withStore(sb.dataDir, (store) => {
      store.recordSaving({
        sessionId: "conv-report-1",
        worktree: sb.workDir,
        kind: "read_guard",
        tool: "read_file",
        rawBytes: 80000,
        returnedBytes: 2000,
        model: "gemini-4-neon"
      });
    });
    writeFakeTranscript(sb.agyDir, "conv-report-1", [
      { type: "USER_INPUT", source: "USER", created_at: "2026-12-09T10:00:00.000Z", text: "check" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-09T10:00:05.000Z",
        model: "gemini-4-neon",
        usage: { input_tokens: 10000, cache_read_input_tokens: 8000, output_tokens: 200 }
      }
    ]);
    logDiag("hook", "pre_tool_action", { action: "deny", kind: "read_guard" }, { dataDir: sb.dataDir, env: sb.env });
    logDiag("hook", "pre_tool_action", { action: "deny", kind: "image_guard", contextTokens: 168000 }, { level: "warn", dataDir: sb.dataDir, env: sb.env });
    logDiag("mcp", "tool_call", { tool: "run_checks", truncated: true }, { dataDir: sb.dataDir, env: sb.env });
    logDiag("mcp", "tool_call", { tool: "run_checks" }, { dataDir: sb.dataDir, env: sb.env });
    logDiag("mcp", "test_warn", { reason: "probe" }, { level: "warn", dataDir: sb.dataDir, env: sb.env });

    const rep = buildStatsReport({ env: sb.env, dataDir: sb.dataDir, pluginDir: macIns.targetDir, recent: 10 });
    assert.equal(rep.savings.eventCount, 1);
    assert.equal(rep.savings.byKind.read_guard.count, 1);
    assert.equal(rep.cache.sessionsAnalyzed, 1);
    assert.ok(rep.cache.avgWeightedHitRate >= 40 && rep.cache.avgWeightedHitRate <= 100, `expected pct hit rate, got ${rep.cache.avgWeightedHitRate}`);
    assert.equal(rep.diagnostics.levelCounts.warn >= 2, true);
    assert.ok(rep.diagnostics.guardrailActions.some((g) => g.kind === "image_guard" && g.count === 1));
    assert.ok(rep.diagnostics.mcpTruncated.some((m) => m.tool === "run_checks" && m.truncated === 1 && m.total === 2));
    const formattedStats = formatStatsReport(rep);
    assert.match(formattedStats, /read_guard: 1x/);
    assert.match(formattedStats, /upstream_miss=0/);
    assert.match(formattedStats, /guardrails \(log\):.*image_guard=1/);
    assert.match(formattedStats, /mcp truncated: run_checks=1\/2/);

    const warnLogs = readDiagEntries({ dataDir: sb.dataDir, env: sb.env, level: "warn", comp: "mcp", tail: 10 });
    assert.equal(warnLogs.entries.length, 1);
    assert.match(formatLogLines(warnLogs.entries), /mcp\/test_warn/);
  } finally {
    sb.cleanup();
  }
});
