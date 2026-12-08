import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { APP_VERSION, APP_VERSION_LABEL, formatVersionLabel } from "../src/core/version.mjs";
import { installPlugin, runDoctor, uninstallPlugin } from "../src/cli/install.mjs";
import { makeSandbox, REPO_ROOT } from "./helpers.mjs";

test("version sync across package.json, plugin.json, version.mjs, and UI", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  assert.equal(pkg.version, "1.3.3");
  assert.equal(plugin.version, pkg.version);
  assert.equal(APP_VERSION, pkg.version);
  assert.equal(APP_VERSION_LABEL, "v1.3.3");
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
    assert.ok(fs.existsSync(path.join(ins.targetDir, "sidecars/dashboard/sidecar.json")));
    assert.ok(fs.existsSync(path.join(ins.targetDir, "sidecars/dashboard/ui/spectrum.js")));
    assert.ok(fs.existsSync(path.join(ins.targetDir, "sidecars/dashboard/ui/sidecar-bridge.js")));
    assert.equal(fs.existsSync(path.join(ins.targetDir, "sidecars/dashboard/ui/island.html")), false);

    const doc = runDoctor({ env: sb.env });
    assert.equal(doc.ok, true);
    assert.equal(doc.checks.find((c) => c.name === "plugin_install").ok, true);
    assert.equal(doc.checks.find((c) => c.name === "hook_contracts").ok, true);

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
