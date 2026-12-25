import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import { installPlugin } from "../src/cli/install.mjs";
import {
  applyPluginUpdate,
  checkForUpdate,
  compareSemver,
  extractAndValidateReleaseTarball,
  parseSemver,
  validateTarListing,
  validateUpdateUrl
} from "../src/core/updater.mjs";
import { createDashboardController } from "../sidecars/dashboard/server.mjs";
import { createFakeLauncher, makeSandbox, REPO_ROOT } from "./helpers.mjs";

function createReleaseTarball(rootDir, { dirName = "agy-pulse-9.9.9", version = "9.9.9", pluginName = "agy-pulse", addSymlink = false } = {}) {
  const pkgRoot = path.join(rootDir, dirName);
  fs.mkdirSync(pkgRoot, { recursive: true });
  for (const rel of ["assets", "rules", "src", "sidecars", "hooks.json", "mcp_config.json", "LICENSE"]) {
    const src = path.join(REPO_ROOT, rel);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(pkgRoot, rel), { recursive: true, force: true });
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  pkg.name = pluginName;
  pkg.version = version;
  fs.writeFileSync(path.join(pkgRoot, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  manifest.name = pluginName;
  manifest.version = version;
  fs.writeFileSync(path.join(pkgRoot, "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  if (addSymlink) {
    fs.symlinkSync("/etc/passwd", path.join(pkgRoot, "evil-link"));
  }

  const tarPath = path.join(rootDir, `${dirName}.tar.gz`);
  const res = spawnSync("tar", ["-czf", tarPath, "-C", rootDir, dirName], {
    shell: false,
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(res.status, 0, `tar create failed: ${res.stderr}`);
  return tarPath;
}

test("updater: semver parsing/comparison, URL allowlist, and tar safety validation", async () => {
  assert.equal(parseSemver("v1.5.0")?.normalized, "1.5.0");
  assert.equal(compareSemver("1.5.0", "1.4.4"), 1);
  assert.equal(compareSemver("v1.5.0", "1.5.0"), 0);
  assert.equal(compareSemver("1.5.0", "1.5.0-rc.1"), 1);
  assert.equal(compareSemver("1.5.0-rc.2", "1.5.0-rc.10"), -1);
  assert.equal(compareSemver("1.4.4", "1.5.0"), -1);

  assert.equal(await validateUpdateUrl("https://evil.example.com/release.tar.gz"), false);
  assert.equal(await validateUpdateUrl("http://api.github.com/repos/Aaron20231013/agy-pulse/releases/latest"), false);
  assert.equal(await validateUpdateUrl("https://127.0.0.1/release.tar.gz"), false);
  assert.equal(await validateUpdateUrl("https://user:pass@api.github.com/repos/x/y"), false);
  assert.equal(await validateUpdateUrl("http://127.0.0.1:9999/releases/latest", { allowLoopback: false }), false);
  assert.equal(await validateUpdateUrl("http://127.0.0.1:9999/releases/latest", { allowLoopback: true }), true);

  assert.throws(() => validateTarListing(""), /update_archive_empty/);
  assert.throws(() => validateTarListing("../outside.txt\n"), /update_archive_path_traversal/);
  assert.throws(() => validateTarListing("a/../../outside.txt\n"), /update_archive_path_traversal/);
  assert.throws(() => validateTarListing("/etc/passwd\n"), /update_archive_absolute_path/);
  assert.throws(() => validateTarListing("C:\\Windows\\win.ini\n"), /update_archive_absolute_path/);
  assert.throws(
    () => validateTarListing("pkg/link\n", "lrwxr-xr-x 0 user group 0 Dec 25 10:00 pkg/link -> /etc/passwd\n"),
    /update_archive_unsafe_entry_type/
  );
  assert.deepEqual(validateTarListing("pkg/plugin.json\npkg/src/index.mjs\n"), ["pkg/plugin.json", "pkg/src/index.mjs"]);
});

test("updater: rejects symlink or mismatched plugin tarballs", () => {
  const sb = makeSandbox("agy-upd-reject-");
  try {
    const wrongTar = createReleaseTarball(sb.root, { dirName: "bad-plugin", version: "9.9.9", pluginName: "other-plugin" });
    assert.throws(
      () => extractAndValidateReleaseTarball(wrongTar, path.join(sb.root, "ext-wrong"), { expectedVersion: "9.9.9" }),
      /update_archive_wrong_plugin/
    );

    const mismatchTar = createReleaseTarball(sb.root, { dirName: "mismatch-ver", version: "9.9.8" });
    assert.throws(
      () => extractAndValidateReleaseTarball(mismatchTar, path.join(sb.root, "ext-mismatch"), { expectedVersion: "9.9.9" }),
      /update_archive_tag_mismatch/
    );

    if (process.platform !== "win32") {
      const symTar = createReleaseTarball(sb.root, { dirName: "sym-release", version: "9.9.9", addSymlink: true });
      assert.throws(
        () => extractAndValidateReleaseTarball(symTar, path.join(sb.root, "ext-sym"), { expectedVersion: "9.9.9" }),
        /update_archive_unsafe_entry_type|update_archive_symlink_rejected/
      );
    }
  } finally {
    sb.cleanup();
  }
});

test("updater: end-to-end check and one-click apply via /api/update with redirect, backup, and pendingRestart", async () => {
  const sb = makeSandbox("agy-upd-e2e-");
  const tarPath = createReleaseTarball(sb.root, { dirName: "agy-pulse-9.9.9", version: "9.9.9" });
  const tarBuf = fs.readFileSync(tarPath);

  // Seed existing install + user config that must survive the update
  const initialIns = installPlugin({ env: sb.env, silent: true });
  assert.equal(initialIns.ok, true);
  const cfgPath = path.join(sb.dataDir, "config.json");
  fs.writeFileSync(cfgPath, `${JSON.stringify({ themeMode: "light", locale: "zh" }, null, 2)}\n`, "utf8");

  let mockBaseUrl = "";
  const mockServer = http.createServer((req, res) => {
    if (req.url === "/releases/latest") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          tag_name: "v9.9.9",
          html_url: "https://github.com/Aaron20231013/agy-pulse/releases/tag/v9.9.9",
          tarball_url: `${mockBaseUrl}/archive/v9.9.9.tar.gz`,
          published_at: "2026-12-25T08:00:00Z",
          body: "## Highlights\n- **Lightweight update**: verified test release\n- Zero dependencies"
        })
      );
      return;
    }
    if (req.url === "/archive/v9.9.9.tar.gz") {
      res.writeHead(302, { Location: `${mockBaseUrl}/codeload/v9.9.9.tar.gz` });
      res.end();
      return;
    }
    if (req.url === "/codeload/v9.9.9.tar.gz") {
      res.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": String(tarBuf.byteLength) });
      res.end(tarBuf);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const port = mockServer.address().port;
  mockBaseUrl = `http://127.0.0.1:${port}`;

  const ctrl = createDashboardController({
    dataDir: sb.dataDir,
    env: sb.env,
    islandLauncher: createFakeLauncher(),
    releaseApiUrl: `${mockBaseUrl}/releases/latest`
  });
  const bridge = await ctrl.startBridgeServer(0);

  try {
    // 405 on GET /api/update
    const badMethod = await fetch(`${bridge.url}/api/update`, { headers: { "X-Pulse-Token": bridge.token } });
    assert.equal(badMethod.status, 405);

    // Explicit check finds v9.9.9
    const checkResp = await fetch(`${bridge.url}/api/update`, {
      method: "POST",
      headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "check" })
    });
    assert.equal(checkResp.status, 200);
    const checkData = await checkResp.json();
    assert.equal(checkData.ok, true);
    assert.equal(checkData.update.latestVersion, "9.9.9");
    assert.equal(checkData.update.hasUpdate, true);
    assert.equal(checkData.update.pendingRestart, false);
    assert.match(checkData.update.notes, /Lightweight update/);

    // Explicit apply downloads tarball through redirect, validates, backs up old install, installs v9.9.9
    const applyResp = await fetch(`${bridge.url}/api/update`, {
      method: "POST",
      headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "apply" })
    });
    assert.equal(applyResp.status, 200);
    const applyData = await applyResp.json();
    assert.equal(applyData.ok, true);
    assert.equal(applyData.updated, true);
    assert.equal(applyData.toVersion, "9.9.9");
    assert.equal(applyData.restartRequired, true);
    assert.ok(applyData.backupDir && fs.existsSync(applyData.backupDir));
    assert.equal(applyData.update.pendingRestart, true);
    assert.equal(applyData.update.hasUpdate, false);

    // Installed plugin.json updated, user config preserved
    const installedManifest = JSON.parse(fs.readFileSync(path.join(initialIns.targetDir, "plugin.json"), "utf8"));
    assert.equal(installedManifest.version, "9.9.9");
    const preservedCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(preservedCfg.themeMode, "light");
    assert.equal(preservedCfg.locale, "zh");

    // Second apply reports alreadyUpToDate
    const applyAgain = await applyPluginUpdate({
      dataDir: sb.dataDir,
      env: sb.env,
      releaseApiUrl: `${mockBaseUrl}/releases/latest`,
      allowLoopback: true
    });
    assert.equal(applyAgain.ok, true);
    assert.equal(applyAgain.alreadyUpToDate, true);

    // Offline check without allowLoopback returns network_disabled cleanly
    const offlineRes = await checkForUpdate({ dataDir: sb.dataDir, env: sb.env, force: true });
    assert.equal(offlineRes.ok, false);
    assert.equal(offlineRes.error, "network_disabled");

    // Failed remote check must never leak env/config objects into diag logs
    const failRes = await checkForUpdate({
      dataDir: sb.dataDir,
      env: sb.env,
      releaseApiUrl: `${mockBaseUrl}/missing`,
      allowLoopback: true,
      force: true
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.error, "update_check_http_404");
    const logLines = fs
      .readFileSync(path.join(sb.dataDir, "logs", "runtime.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const failRec = logLines.find((r) => r.comp === "updater" && r.event === "check_failed");
    assert.ok(failRec);
    assert.equal(failRec.level, "warn");
    assert.equal(failRec.env, undefined);
    assert.equal(failRec.config, undefined);
  } finally {
    await ctrl.close();
    await new Promise((resolve) => mockServer.close(resolve));
    sb.cleanup();
  }
});
