#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigPath, getDataDir } from "../core/config.mjs";
import { getDiagLogPath, logDiag } from "../core/diag-log.mjs";
import { isMainModule, isPathInsideDir, normalizePathKey, resolveHomeDir } from "../core/fs-utils.mjs";
import { getDatabaseSync } from "../core/state-db.mjs";
import { resolveAntigravityRoots } from "../core/summary-meta.mjs";
import { APP_VERSION, APP_VERSION_LABEL, formatVersionLabel } from "../core/version.mjs";
import { resolveRgBinary } from "../mcp/batch-search.mjs";
import { buildStatsReport, formatLogLines, formatStatsReport, readDiagEntries } from "./report.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..", "..");
const PLUGIN_NAME = "agy-pulse";
const CORE_COPY_ITEMS = [
  "assets",
  "rules",
  "src",
  "hooks.json",
  "mcp_config.json",
  "package.json",
  "plugin.json",
  "LICENSE"
];

export function shouldInstallSidecarByDefault(platform = process.platform) {
  return platform !== "linux";
}

function shouldCopySidecarEntry(srcPath, platform = process.platform) {
  const base = path.basename(srcPath);
  if (base === "island-win.ps1" && platform !== "win32") return false;
  if (base === "island-mac.js" && platform !== "darwin") return false;
  return true;
}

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
  const home = resolveHomeDir(env);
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

function assertSafeManagedDir(dirPath, { env = process.env, requirePluginManifest = false, label = "target", sourceDir = REPO_ROOT } = {}) {
  const resolved = path.resolve(dirPath);
  const resolvedSource = path.resolve(sourceDir || REPO_ROOT);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    throw new Error(`Refusing to modify filesystem root as ${label}: ${resolved}`);
  }
  const home = resolveHomeDir(env);
  if (home && normalizePathKey(resolved) === normalizePathKey(home)) {
    throw new Error(`Refusing to modify home directory as ${label}: ${resolved}`);
  }
  if (isPathInsideDir(resolved, resolvedSource, { allowSame: true }) || isPathInsideDir(resolvedSource, resolved, { allowSame: true })) {
    throw new Error(`Refusing to modify source repository path as ${label}: ${resolved}`);
  }
  if (requirePluginManifest && fs.existsSync(resolved)) {
    const entries = fs.readdirSync(resolved);
    if (entries.length === 0) return;
    const manifestPath = path.join(resolved, "plugin.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Refusing to modify ${resolved}: missing plugin.json`);
    }
    let parsedManifest;
    try {
      parsedManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch {
      throw new Error(`Refusing to modify ${resolved}: invalid plugin.json`);
    }
    if (parsedManifest?.name !== PLUGIN_NAME) {
      throw new Error(`Refusing to modify ${resolved}: plugin.json name is "${parsedManifest?.name || ""}", expected "${PLUGIN_NAME}"`);
    }
  }
}

function readSourceVersion(sourceDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, "plugin.json"), "utf8"));
    const ver = String(manifest?.version || "").trim();
    if (ver) return { version: ver, versionLabel: formatVersionLabel(ver) };
  } catch {}
  return { version: APP_VERSION, versionLabel: APP_VERSION_LABEL };
}

export function installPlugin({ env = process.env, silent = false, sidecar = undefined, platform = process.platform, sourceDir = REPO_ROOT } = {}) {
  const resolvedSource = path.resolve(sourceDir || REPO_ROOT);
  const { version: installVersion, versionLabel: installVersionLabel } = readSourceVersion(resolvedSource);
  const targetDir = resolvePluginInstallDir(env);
  const dataDir = getDataDir(env);
  const cfgPath = getConfigPath(env);
  const installSidecar = typeof sidecar === "boolean" ? sidecar : shouldInstallSidecarByDefault(platform);
  assertSafeManagedDir(targetDir, { env, requirePluginManifest: true, label: "plugin install dir", sourceDir: resolvedSource });
  assertSafeManagedDir(dataDir, { env, label: "data dir", sourceDir: resolvedSource });
  if (isPathInsideDir(targetDir, dataDir, { allowSame: true }) || isPathInsideDir(dataDir, targetDir, { allowSame: true })) {
    throw new Error(`Plugin dir (${targetDir}) and data dir (${dataDir}) must not overlap.`);
  }

  const pluginsRoot = path.dirname(targetDir);
  fs.mkdirSync(pluginsRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const suffix = Math.random().toString(36).slice(2, 6);
  const stagingDir = path.join(pluginsRoot, `.${PLUGIN_NAME}-staging-${process.pid}-${Date.now()}-${suffix}`);
  let backupDir = "";
  let inPlaceFallback = false;

  try {
    fs.mkdirSync(stagingDir, { recursive: true });
    for (const rel of CORE_COPY_ITEMS) {
      const src = path.join(resolvedSource, rel);
      const dst = path.join(stagingDir, rel);
      if (!fs.existsSync(src)) continue;
      fs.cpSync(src, dst, { recursive: true, force: true });
    }
    if (installSidecar) {
      const sidecarSrc = path.join(resolvedSource, "sidecars");
      const sidecarDst = path.join(stagingDir, "sidecars");
      if (fs.existsSync(sidecarSrc)) {
        fs.cpSync(sidecarSrc, sidecarDst, {
          recursive: true,
          force: true,
          filter: (p) => shouldCopySidecarEntry(p, platform)
        });
      }
    }

    if (fs.existsSync(targetDir)) {
      const backupsRoot = path.join(dataDir, "backups");
      const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${suffix}`;
      backupDir = path.join(backupsRoot, `${PLUGIN_NAME}-${stamp}`);
      fs.mkdirSync(backupsRoot, { recursive: true });
      fs.cpSync(targetDir, backupDir, { recursive: true });
      // Keep only the 2 most recent install backups to avoid disk clutter
      try {
        const prevBackups = fs
          .readdirSync(backupsRoot, { withFileTypes: true })
          .filter((e) => e.isDirectory() && e.name.startsWith(`${PLUGIN_NAME}-`))
          .map((e) => e.name)
          .sort()
          .reverse();
        for (const oldName of prevBackups.slice(2)) {
          fs.rmSync(path.join(backupsRoot, oldName), { recursive: true, force: true });
        }
      } catch {}
      try {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } catch (err) {
        if (err && (err.code === "EBUSY" || err.code === "EPERM" || err.code === "EACCES")) {
          inPlaceFallback = true;
        } else {
          throw err;
        }
      }
    }

    if (inPlaceFallback) {
      fs.mkdirSync(targetDir, { recursive: true });
      fs.cpSync(stagingDir, targetDir, { recursive: true, force: true });
    } else {
      try {
        fs.renameSync(stagingDir, targetDir);
      } catch (err) {
        if (err && (err.code === "EXDEV" || err.code === "EBUSY" || err.code === "EPERM" || err.code === "EACCES")) {
          inPlaceFallback = true;
          fs.mkdirSync(targetDir, { recursive: true });
          fs.cpSync(stagingDir, targetDir, { recursive: true, force: true });
        } else {
          throw err;
        }
      }
    }
  } catch (err) {
    if (backupDir && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
      try {
        fs.cpSync(backupDir, targetDir, { recursive: true, force: true });
      } catch {}
    }
    throw err;
  } finally {
    try {
      if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {}
  }

  if (!fs.existsSync(cfgPath)) {
    const initialCfg = !installSidecar || platform === "linux" ? { islandAutoLaunch: false } : {};
    fs.writeFileSync(cfgPath, `${JSON.stringify(initialCfg, null, 2)}\n`, "utf8");
  }

  logDiag(
    "cli",
    "plugin_installed",
    { version: installVersion, versionLabel: installVersionLabel, platform, sidecarInstalled: installSidecar, targetDir, inPlaceFallback, backupDir },
    { dataDir, env }
  );

  if (!silent) {
    console.log(
      `[agy-pulse] Installed plugin ${installVersionLabel} (${installVersion}) to: ${targetDir}${inPlaceFallback ? " (in-place update)" : ""}${installSidecar ? "" : " (headless: sidecar/island skipped)"}`
    );
    if (backupDir) console.log(`[agy-pulse] Previous install backed up to: ${backupDir}`);
    console.log(`[agy-pulse] Data & config directory: ${dataDir}`);
    console.log(
      installSidecar
        ? "[agy-pulse] Restart Google Antigravity to activate the sidecar pane, hooks, and MCP tools."
        : "[agy-pulse] Restart Google Antigravity / antigravity-cli to activate hooks and MCP tools (pass --with-sidecar to include UI sidecar)."
    );
  }

  return { ok: true, version: installVersion, versionLabel: installVersionLabel, targetDir, backupDir, dataDir, inPlaceFallback, sidecarInstalled: installSidecar };
}

export function uninstallPlugin({ env = process.env, purge = false, silent = false } = {}) {
  const targetDir = resolvePluginInstallDir(env);
  const dataDir = getDataDir(env);
  assertSafeManagedDir(targetDir, { env, requirePluginManifest: true, label: "plugin install dir" });
  if (purge) assertSafeManagedDir(dataDir, { env, label: "data dir" });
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

export function runDoctor({ env = process.env, platform = process.platform } = {}) {
  const checks = [];

  checks.push({
    name: "version",
    ok: true,
    required: false,
    detail: `${APP_VERSION_LABEL} (${APP_VERSION})`
  });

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
  const requiredManifests = ["plugin.json", "hooks.json", "mcp_config.json"];
  const missing = requiredManifests.filter((f) => !fs.existsSync(path.join(targetDir, f)));
  let installedVersion = "";
  if (missing.length === 0) {
    try {
      const installedManifest = JSON.parse(fs.readFileSync(path.join(targetDir, "plugin.json"), "utf8"));
      installedVersion = String(installedManifest?.version || "").trim();
    } catch {}
  }
  const versionSynced = !installedVersion || installedVersion === APP_VERSION;
  checks.push({
    name: "plugin_install",
    ok: missing.length === 0 && versionSynced,
    required: false,
    detail:
      missing.length > 0
        ? `not installed or incomplete (${missing.join(", ")})`
        : versionSynced
          ? `${targetDir}${installedVersion ? ` (v${installedVersion})` : ""}`
          : `${targetDir} (installed v${installedVersion} != repo v${APP_VERSION}; run 'npm run install:plugin')`
  });

  const sidecarPath = path.join(targetDir, "sidecars", "dashboard", "sidecar.json");
  const sidecarInstalled = fs.existsSync(sidecarPath);
  checks.push({
    name: "sidecar",
    ok: true,
    required: false,
    detail: sidecarInstalled
      ? `installed (${sidecarPath})`
      : platform === "linux"
        ? "skipped (default on linux; pass --with-sidecar to install)"
        : "not installed (headless mode)"
  });

  const agyRoots = resolveAntigravityRoots(env);
  const agyRoot = agyRoots[0];
  const brainExists = agyRoots.some((r) => fs.existsSync(path.join(r, "brain")));
  const summariesExists = agyRoots.some((r) => fs.existsSync(path.join(r, "conversation_summaries.db")));
  const extraRoots = agyRoots.length > 1 ? `, also=${agyRoots.slice(1).join(",")}` : "";
  checks.push({
    name: "antigravity_root",
    ok: brainExists || summariesExists,
    required: false,
    detail: `${agyRoot} (brain=${brainExists ? "yes" : "no"}, summaries=${summariesExists ? "yes" : "no"}${extraRoots})`
  });

  const dataDir = getDataDir(env);
  const logPath = getDiagLogPath(dataDir, env);
  const diagSummary = readDiagEntries({ dataDir, env, tail: 5 });
  checks.push({
    name: "data_dir",
    ok: true,
    required: true,
    detail: `${dataDir} (log: ${logPath})`
  });
  checks.push({
    name: "diag_log",
    ok: diagSummary.levelCounts.error === 0,
    required: false,
    detail: diagSummary.exists
      ? `${diagSummary.totalLines} lines (warn=${diagSummary.levelCounts.warn || 0}, error=${diagSummary.levelCounts.error || 0})`
      : "not created yet (enabled by default)"
  });

  // Validate native Antigravity protojson output contracts for all 4 hooks in an isolated tmp dir
  const hookSpecs = [
    {
      name: "SessionStart",
      script: path.join(REPO_ROOT, "src", "hooks", "session-start.mjs"),
      payload: { conversationId: "doctor-probe", cwd: REPO_ROOT },
      allowedKeys: new Set(["injectSteps"])
    },
    {
      name: "PreInvocation",
      script: path.join(REPO_ROOT, "src", "hooks", "pre-invocation.mjs"),
      payload: { conversationId: "doctor-probe", cwd: REPO_ROOT, invocationNum: 0 },
      allowedKeys: new Set(["injectSteps", "terminationBehavior"])
    },
    {
      name: "PreToolUse",
      script: path.join(REPO_ROOT, "src", "hooks", "pre-tool-use.mjs"),
      payload: {
        conversationId: "doctor-probe",
        cwd: REPO_ROOT,
        toolCall: { name: "run_command", args: { CommandLine: "echo ok" } }
      },
      allowedKeys: new Set(["decision", "reason", "permissionOverrides", "overwrite"])
    },
    {
      name: "PostToolUse",
      script: path.join(REPO_ROOT, "src", "hooks", "post-tool-use.mjs"),
      payload: {
        conversationId: "doctor-probe",
        cwd: REPO_ROOT,
        toolCall: { name: "edit_file", args: { Path: path.join(REPO_ROOT, "README.md") } }
      },
      allowedKeys: new Set(["overwriteResult"])
    }
  ];
  const probeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pulse-doctor-"));
  const hookIssues = [];
  try {
    const probeEnv = { ...env, AGY_PULSE_DATA_DIR: probeTmp, AGY_PULSE_DIAG_LOG: "0" };
    for (const spec of hookSpecs) {
      const r = spawnSync(process.execPath, [spec.script], {
        input: JSON.stringify(spec.payload),
        encoding: "utf8",
        timeout: 4000,
        env: probeEnv
      });
      if (r.status !== 0) {
        hookIssues.push(`${spec.name}: exit ${r.status}`);
        continue;
      }
      let parsed;
      try {
        parsed = JSON.parse(String(r.stdout || "").trim() || "{}");
      } catch {
        hookIssues.push(`${spec.name}: invalid JSON`);
        continue;
      }
      const badKeys = Object.keys(parsed).filter((k) => !spec.allowedKeys.has(k));
      if (badKeys.length > 0) {
        hookIssues.push(`${spec.name}: unknown protojson key(s) ${badKeys.join(",")}`);
      }
    }
  } finally {
    try {
      fs.rmSync(probeTmp, { recursive: true, force: true });
    } catch {}
  }
  checks.push({
    name: "hook_contracts",
    ok: hookIssues.length === 0,
    required: true,
    detail: hookIssues.length === 0 ? "all 4 hooks match Antigravity protojson schema" : hookIssues.join("; ")
  });

  const requiredFailed = checks.some((c) => c.required && !c.ok);
  return { ok: !requiredFailed, checks };
}

function parseFlagValue(args, flagName, fallback = "") {
  const idx = args.indexOf(flagName);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  return args[idx + 1];
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || "doctor";
  const asJson = args.includes("--json");
  const purge = args.includes("--purge");
  const checkOnly = args.includes("--check");
  const withSidecar = args.includes("--with-sidecar");
  const noSidecar = args.includes("--no-sidecar");

  if (cmd === "install") {
    const sidecarOpt = withSidecar ? true : noSidecar ? false : undefined;
    const res = installPlugin({ silent: asJson, sidecar: sidecarOpt });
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
      console.log(`agy-pulse ${APP_VERSION_LABEL} (${APP_VERSION}) doctor (${process.platform} ${process.arch})`);
      for (const c of res.checks) {
        const tag = c.ok ? "OK  " : c.required ? "FAIL" : "INFO";
        console.log(`  [${tag}] ${c.name}: ${c.detail}`);
      }
    }
    if (!res.ok) process.exit(1);
    return;
  }

  if (cmd === "stats" || cmd === "status") {
    const recent = Number(parseFlagValue(args, "--recent", "30")) || 30;
    const days = Number(parseFlagValue(args, "--days", "0")) || 0;
    const rep = buildStatsReport({ pluginDir: resolvePluginInstallDir(), recent, days });
    if (asJson) {
      console.log(JSON.stringify(rep, null, 2));
    } else {
      console.log(formatStatsReport(rep));
    }
    return;
  }

  if (cmd === "logs") {
    const tail = Number(parseFlagValue(args, "--tail", "40")) || 40;
    const level = parseFlagValue(args, "--level", "");
    const comp = parseFlagValue(args, "--comp", "");
    const res = readDiagEntries({ tail, level, comp });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`# ${res.logPath} (total=${res.totalLines}, showing=${res.entries.length})`);
      console.log(formatLogLines(res.entries));
    }
    return;
  }

  if (cmd === "update") {
    const { applyPluginUpdate, checkForUpdate } = await import("../core/updater.mjs");
    const res = checkOnly ? await checkForUpdate({ force: true }) : await applyPluginUpdate();
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (!res.ok) {
      console.error(`[agy-pulse] Update ${checkOnly ? "check " : ""}failed: ${res.error || "unknown_error"}`);
    } else if (checkOnly) {
      const u = res.update || {};
      if (u.hasUpdate) {
        console.log(`[agy-pulse] Update available: ${u.currentLabel} -> ${u.latestLabel} (${u.releaseUrl})`);
      } else {
        console.log(`[agy-pulse] Up to date (${u.installedLabel || u.currentLabel}).`);
      }
    } else if (res.alreadyUpToDate) {
      console.log(`[agy-pulse] Already up to date (${res.version || APP_VERSION}).`);
    } else {
      console.log(`[agy-pulse] Updated ${res.fromVersion} -> ${res.toVersion} (${res.toVersionLabel}).`);
      if (res.backupDir) console.log(`[agy-pulse] Previous install backed up to: ${res.backupDir}`);
      console.log("[agy-pulse] Restart Google Antigravity to activate the updated plugin.");
    }
    if (!res.ok) process.exit(1);
    return;
  }

  console.log(
    "Usage: agy-pulse <install|uninstall|update|doctor|stats|logs> [--with-sidecar|--no-sidecar] [--check] [--recent N] [--days N] [--tail N] [--level info|warn|error] [--comp hook|mcp|cli] [--json] [--purge]"
  );
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`[agy-pulse] ${err?.message || err}`);
    process.exit(1);
  });
}
