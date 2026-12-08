import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDatabaseSync, StateStore } from "../src/core/state-db.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, "..");

// Ensure in-process unit tests can never accidentally write into the user's real ~/.agy-pulse
const PROCESS_FALLBACK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "agy-pulse-proc-iso-"));
process.env.AGY_PULSE_DATA_DIR = PROCESS_FALLBACK_DATA_DIR;
process.env.AGY_PULSE_NO_NETWORK = "1";
process.on("exit", () => {
  try {
    fs.rmSync(PROCESS_FALLBACK_DATA_DIR, { recursive: true, force: true });
  } catch {}
});

export function makeSandbox(prefix = "agy-pulse-test-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, "data");
  const agyDir = path.join(root, "agy");
  const cfgDir = path.join(root, "cfg");
  const workDir = path.join(root, "work");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const env = {
    ...process.env,
    AGY_PULSE_DATA_DIR: dataDir,
    AGY_PULSE_NO_NETWORK: "1",
    ANTIGRAVITY_APP_DATA_DIR: agyDir,
    ANTIGRAVITY_CONFIG_DIR: cfgDir
  };
  return {
    root,
    dataDir,
    agyDir,
    cfgDir,
    workDir,
    env,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
    }
  };
}

export function writeFakeTranscript(agyDir, convId, lines) {
  const logDir = path.join(agyDir, "brain", convId, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const p = path.join(logDir, "transcript.jsonl");
  fs.writeFileSync(p, `${lines.map((o) => JSON.stringify(o)).join("\n")}\n`, "utf8");
  return p;
}

export function runHookScript(scriptRel, payload, env) {
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, scriptRel)], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
    timeout: 30000
  });
  assert.equal(
    res.status,
    0,
    `Hook ${scriptRel} exited ${res.status} (signal=${res.signal || "none"}${res.error ? `, err=${res.error.message}` : ""}): ${res.stderr}`
  );
  const out = res.stdout.trim();
  return out ? JSON.parse(out) : {};
}

export function createFakeLauncher(overrides = {}) {
  return {
    supported: true,
    platform: process.platform,
    dismissed: false,
    isRunning: () => false,
    launch: () => ({ ok: true }),
    stop: () => ({ ok: true }),
    ...overrides
  };
}

export function seedSummariesDb(agyDir, rows = []) {
  const DatabaseSync = getDatabaseSync();
  const sdb = new DatabaseSync(path.join(agyDir, "conversation_summaries.db"));
  sdb.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL DEFAULT '',
      last_user_input_time TEXT NOT NULL DEFAULT '',
      raw_summary BLOB
    );
    CREATE TABLE IF NOT EXISTS conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    );
  `);
  const ins = sdb.prepare(
    "INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, workspace_uris, status, parent_conversation_id, nesting_depth, last_modified_time, last_user_input_time, raw_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  for (const r of rows) {
    ins.run(
      r.id,
      r.title || "",
      r.workspaceUris || "",
      r.status || "IDLE",
      r.parentId || "",
      Number(r.nestingDepth || 0),
      r.lastModifiedTime || "",
      r.lastUserInputTime || "",
      r.rawSummary ?? null
    );
  }
  sdb.close();
}

export function readDiagLogs(dataDir) {
  const p = path.join(dataDir, "logs", "runtime.jsonl");
  if (!fs.existsSync(p)) return [];
  return fs
    .readFileSync(p, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

export function withStore(dataDir, fn) {
  const store = new StateStore({ dbPath: path.join(dataDir, "pulse.db") });
  store.open();
  let closed = false;
  const closeOnce = () => {
    if (closed) return;
    closed = true;
    store.close();
  };
  try {
    const res = fn(store);
    if (res && typeof res.then === "function") {
      return res.finally(closeOnce);
    }
    closeOnce();
    return res;
  } catch (err) {
    closeOnce();
    throw err;
  }
}
