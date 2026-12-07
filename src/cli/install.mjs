#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigPath, getDataDir } from "../core/config.mjs";
import { getDiagLogPath } from "../core/diag-log.mjs";
import { getDatabaseSync } from "../core/state-db.mjs";
import { resolveRgBinary } from "../mcp/batch-search.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..", "..");
const PLUGIN_NAME = "agy-pulse";
const COPY_ITEMS = [
  "assets",
  "rules",
  "sidecars",
  "src",
  "hooks.json",
  "mcp_config.json",
  "package.json",
  "plugin.json",
  "LICENSE"
];

export function resolvePluginsRoot(env = process.env) {
  if (env.ANTIGRAVITY_CONFIG_DIR && env.ANTIGRAVITY_CONFIG_DIR.trim()) {
    return path.join(path.resolve(env.ANTIGRAVITY_CONFIG_DIR.trim()), "plugins");
  }
  if (env.GEMINI_CONFIG_DIR && env.GEMINI_CONFIG_DIR.trim()) {
    return path.join(path.resolve(env.GEMINI_CONFIG_DIR.trim()), "plugins");
  }
  if (env.GEMINI_HOME && env.GEMINI_HOME.trim()) {
    return path.join(path.resolve(env.GEMINI_HOME.trim()), ".gemini", "config", "plugins");
  }
  const home =
    process.platform === "win32"
      ? env.USERPROFILE || env.HOME || os.homedir()
      : env.HOME || os.homedir();
  return path.join(home, ".gemini", "config", "plugins");
}

export function resolvePluginInstallDir(env = process.env) {
  return path.join(resolvePluginsRoot(env), PLUGIN_NAME);
}

function checkNodeVersion(verStr = process.versions.node) {
  const [maj, min] = String(verStr || "0.0.0")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  return (maj === 22 && min >= 16) || maj >= 24;
}

export function installPlugin({ env = process.env, silent = false } = {}) {
  const targetDir = resolvePluginInstallDir(env);
  const dataDir = getDataDir(env);
  const cfgPath = getConfigPath(env);

  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  let backupDir = "";
  if (fs.existsSync(targetDir)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupDir = path.join(dataDir, "backups", `${PLUGIN_NAME}-${stamp}`);
    fs.mkdirSync(path.dirname(backupDir), { recursive: true });
    fs.cpSync(targetDir, backupDir, { recursive: true });
    fs.rmSync(targetDir, { recursive: true, force: true });
  }

  fs.mkdirSync(targetDir, { recursive: true });
  for (const rel of COPY_ITEMS) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(targetDir, rel);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, dst, { recursive: true });
  }

  if (!fs.existsSync(cfgPath)) {
    fs.writeFileSync(cfgPath, "{}\n", "utf8");
  }

  if (!silent) {
    console.log(`[agy-pulse] Installed plugin to: ${targetDir}`);
    if (backupDir) console.log(`[agy-pulse] Previous install backed up to: ${backupDir}`);
    console.log(`[agy-pulse] Data & config directory: ${dataDir}`);
    console.log("[agy-pulse] Restart Google Antigravity to activate the sidecar pane, hooks, and MCP tools.");
  }

  return { ok: true, targetDir, backupDir, dataDir };
}

export function uninstallPlugin({ env = process.env, purge = false, silent = false } = {}) {
  const targetDir = resolvePluginInstallDir(env);
  const dataDir = getDataDir(env);
  let removedPlugin = false;
  let removedData = false;

  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    removedPlugin = true;
  }
  if (purge && fs.existsSync(dataDir)) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    removedData = true;
  }

  if (!silent) {
    console.log(removedPlugin ? `[agy-pulse] Removed plugin: ${targetDir}` : `[agy-pulse] Plugin not installed at: ${targetDir}`);
    if (purge) console.log(removedData ? `[agy-pulse] Purged data dir: ${dataDir}` : `[agy-pulse] Data dir absent: ${dataDir}`);
  }
  return { ok: true, removedPlugin, removedData, targetDir };
}

export function runDoctor({ env = process.env } = {}) {
  const checks = [];

  const nodeOk = checkNodeVersion();
  checks.push({
    name: "node",
    ok: nodeOk,
    required: true,
    detail: `v${process.versions.node} (requires ^22.16.0 || >=24.0.0)`
  });

  let sqliteOk = false;
  let sqliteDetail = "";
  try {
    const DatabaseSync = getDatabaseSync();
    const db = new DatabaseSync(":memory:");
    db.exec("SELECT 1");
    db.close();
    sqliteOk = true;
    sqliteDetail = "node:sqlite built-in ready";
  } catch (err) {
    sqliteDetail = err?.message || "node:sqlite unavailable";
  }
  checks.push({ name: "sqlite", ok: sqliteOk, required: true, detail: sqliteDetail });

  const rgPath = resolveRgBinary();
  checks.push({
    name: "ripgrep",
    ok: Boolean(rgPath),
    required: false,
    detail: rgPath ? rgPath : "not found (pure-Node fallback active)"
  });

  const targetDir = resolvePluginInstallDir(env);
  const requiredManifests = [
    "plugin.json",
    "hooks.json",
    "mcp_config.json",
    path.join("sidecars", "dashboard", "sidecar.json")
  ];
  const missing = requiredManifests.filter((f) => !fs.existsSync(path.join(targetDir, f)));
  checks.push({
    name: "plugin_install",
    ok: missing.length === 0,
    required: false,
    detail: missing.length === 0 ? targetDir : `not installed or incomplete (${missing.join(", ")})`
  });

  const dataDir = getDataDir(env);
  const logPath = getDiagLogPath(dataDir);
  checks.push({
    name: "data_dir",
    ok: true,
    required: true,
    detail: `${dataDir} (log: ${logPath})`
  });

  const requiredFailed = checks.some((c) => c.required && !c.ok);
  return { ok: !requiredFailed, checks };
}

function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || "doctor";
  const asJson = args.includes("--json");
  const purge = args.includes("--purge");

  if (cmd === "install") {
    const res = installPlugin({ silent: asJson });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "uninstall") {
    const res = uninstallPlugin({ purge, silent: asJson });
    if (asJson) console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "doctor") {
    const res = runDoctor();
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`agy-pulse doctor (${process.platform} ${process.arch})`);
      for (const c of res.checks) {
        const tag = c.ok ? "OK  " : c.required ? "FAIL" : "INFO";
        console.log(`  [${tag}] ${c.name}: ${c.detail}`);
      }
    }
    if (!res.ok) process.exit(1);
    return;
  }

  console.log("Usage: agy-pulse <install|uninstall|doctor> [--json] [--purge]");
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const norm = (p) => {
    let r;
    try {
      r = fs.realpathSync(p);
    } catch {
      r = path.resolve(p);
    }
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(process.argv[1]) === norm(selfPath);
}

if (isMainModule()) {
  main();
}
