import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  analyzeTranscriptCache,
  computeTranscriptCost,
  inspectTranscriptReadState,
  isIdleSystemNotice,
  summarizeConversationBrief
} from "../src/core/cache-analyzer.mjs";
import { compactCliOutput, detectUnboundedFileDump, shouldFilterCommand } from "../src/core/cli-rules.mjs";
import { getEffectiveConfig, resolveEffectiveLocale, updateConfigFile } from "../src/core/config.mjs";
import { buildOutline } from "../src/core/outline.mjs";
import { computeTurnCostUsd, refreshRemotePricingCache, resolveModelPricing } from "../src/core/pricing.mjs";
import { clipUtf8, detectSensitiveFile, isSafeConversationId, redactSecrets } from "../src/core/security.mjs";
import { getDatabaseSync, normalizePathKey, StateStore } from "../src/core/state-db.mjs";
import { detectSubagentFromTranscriptHead, readConversationMeta } from "../src/core/summary-meta.mjs";
import { buildCompactUnifiedDiff } from "../src/core/text-diff.mjs";
import { APP_VERSION, APP_VERSION_LABEL, formatVersionLabel } from "../src/core/version.mjs";
import { executeApplyEdits } from "../src/mcp/apply-edits.mjs";
import { executeBatchSearch } from "../src/mcp/batch-search.mjs";
import { executeRunChecks } from "../src/mcp/run-checks.mjs";
import { IslandLauncher } from "../sidecars/dashboard/island-launcher.mjs";
import { createDashboardController } from "../sidecars/dashboard/server.mjs";
import { installPlugin, runDoctor, uninstallPlugin } from "../src/cli/install.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");

function makeSandbox(prefix = "agy-pulse-test-") {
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
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  };
}

function writeFakeTranscript(agyDir, convId, lines) {
  const logDir = path.join(agyDir, "brain", convId, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const p = path.join(logDir, "transcript.jsonl");
  fs.writeFileSync(p, `${lines.map((o) => JSON.stringify(o)).join("\n")}\n`, "utf8");
  return p;
}

function runHookScript(scriptRel, payload, env) {
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, scriptRel)], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
    timeout: 8000
  });
  assert.equal(res.status, 0, `Hook ${scriptRel} exited ${res.status}: ${res.stderr}`);
  const out = res.stdout.trim();
  return out ? JSON.parse(out) : {};
}

test("config defaults, env override, and atomic updateConfigFile", () => {
  const sb = makeSandbox();
  try {
    const def = getEffectiveConfig(sb.env);
    assert.equal(def.themeMode, "dark");
    assert.equal(def.cacheTtlSec, null);
    assert.equal(def.islandAutoLaunch, true);

    const updated = updateConfigFile({ themeMode: "light", cacheTtlSec: 420 }, sb.env);
    assert.equal(updated.themeMode, "light");
    assert.equal(updated.cacheTtlSec, 420);

    const overridden = getEffectiveConfig({ ...sb.env, AGY_PULSE_THEME_MODE: "dark", AGY_PULSE_CACHE_TTL_SEC: "auto", AGY_PULSE_LOCALE: "zh" });
    assert.equal(overridden.themeMode, "dark");
    assert.equal(overridden.cacheTtlSec, null);
    assert.equal(overridden.locale, "zh");
    assert.equal(resolveEffectiveLocale("en", {}), "en");
    assert.equal(resolveEffectiveLocale("zh", {}), "zh");
    assert.equal(resolveEffectiveLocale("auto", { LANG: "zh_CN.UTF-8" }), "zh");
    assert.equal(resolveEffectiveLocale("auto", { LANG: "en_US.UTF-8" }), "en");
  } finally {
    sb.cleanup();
  }
});

test("security redacts credentials and detects sensitive files", () => {
  const raw = "Authorization: Bearer supersecret_token_1234567890 ghp_abcdefghijklmnopqrstuvwxyz123456 postgres://admin:pass1234@db.local/app";
  const res = redactSecrets(raw);
  assert.equal(res.count, 3);
  assert.doesNotMatch(res.text, /supersecret_token/);
  assert.doesNotMatch(res.text, /ghp_abcdef/);
  assert.doesNotMatch(res.text, /pass1234/);
  assert.match(res.text, /\[REDACTED\]/);

  assert.equal(detectSensitiveFile("/repo/.env.production").sensitive, true);
  assert.equal(detectSensitiveFile("/repo/.env.example").sensitive, false);
  assert.equal(detectSensitiveFile("/Users/me/.ssh/id_ed25519").sensitive, true);
});

test("state-db tracks reads, snapshots, savings, symlink normalization, and prune", () => {
  const sb = makeSandbox();
  try {
    const store = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    store.open();

    const realFile = path.join(sb.workDir, "sample.mjs");
    fs.writeFileSync(realFile, "export const x = 1;\n", "utf8");
    const linkFile = path.join(sb.workDir, "sample-link.mjs");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(realFile, linkFile);
      symlinkCreated = true;
    } catch {}
    if (symlinkCreated && process.platform === "darwin") {
      assert.equal(normalizePathKey(realFile), normalizePathKey(linkFile));
    }

    store.upsertFileRead({
      sessionId: "conv-1",
      absPath: realFile,
      mtimeMs: 12345,
      fileSize: 5000,
      isFull: true,
      readBytes: 5000,
      turnSeq: 1,
      contextTokens: 20000
    });
    assert.ok(store.getFileRead("conv-1", realFile));
    assert.equal(store.getFileRead("conv-1", realFile, "sub-a"), null);

    store.recordSaving({
      sessionId: "conv-1",
      kind: "cli_filter",
      tool: "git-diff",
      rawBytes: 40000,
      returnedBytes: 4000
    });
    const sav = store.getSavingsSummary("conv-1");
    assert.equal(sav.session.savedBytes, 36000);
    assert.equal(sav.session.estSavedTokens, 9000);
    assert.equal(sav.session.byKind.cli_filter.count, 1);

    store.setMeta("island_manual_conv", "conv-1");
    store.pruneStale(1, 7);
    assert.equal(store.getMeta("island_manual_conv"), "conv-1");
    store.close();
  } finally {
    sb.cleanup();
  }
});

test("outline extractor and compact unified diff generator", () => {
  const code = [
    "export class Engine {",
    "  run(x) {",
    "    return x + 1;",
    "  }",
    "}",
    "export async function startServer() {",
    "  return true;",
    "}"
  ].join("\n");
  const outline = buildOutline(code, "engine.mjs");
  assert.match(outline, /\[class\] Engine/);
  assert.match(outline, /\[fn\] startServer/);

  const oldText = Array.from({ length: 40 }, (_, i) => `const line${i} = ${i};`).join("\n");
  const newText = oldText.replace("const line20 = 20;", "const line20 = 2000;");
  const diff = buildCompactUnifiedDiff(oldText, newText, { label: "sample.js" });
  assert.equal(diff.changed, true);
  assert.equal(diff.truncated, false);
  assert.match(diff.diff, /-const line20 = 20;/);
  assert.match(diff.diff, /\+const line20 = 2000;/);

  // Multi-hunk context preservation check (exact 2 trailing context lines on first hunk)
  const multiNew = newText.replace("const line35 = 35;", "const line35 = 3500;");
  const multiDiff = buildCompactUnifiedDiff(oldText, multiNew, { contextLines: 2, label: "multi.js" });
  assert.equal(multiDiff.changed, true);
  assert.match(multiDiff.diff, / const line21 = 21;\n const line22 = 22;/);
});

test("cli-rules identifies filterable commands, compacts diffs, and detects unbounded cat", () => {
  assert.equal(shouldFilterCommand("git diff").match, true);
  assert.equal(shouldFilterCommand("git diff -- src/app.js").match, false);
  assert.equal(shouldFilterCommand("npm test").match, true);
  assert.equal(shouldFilterCommand("git diff | head -n 20").match, false);
  assert.equal(shouldFilterCommand("echo hello > out.txt").match, false);

  const bigDiff =
    "diff --git a/src/a.js b/src/a.js\n@@ -1,5 +1,5 @@\n" +
    Array.from({ length: 500 }, (_, i) => `+const v${i} = "${"x".repeat(40)}";`).join("\n");
  const compacted = compactCliOutput(bigDiff, { rule: "git-diff", maxBytes: 4000 });
  assert.equal(compacted.compacted, true);
  assert.ok(compacted.returnedBytes <= 4000);
  assert.match(compacted.text, /src\/a\.js/);

  assert.ok(detectUnboundedFileDump("cat big.js", "/tmp"));
  assert.equal(detectUnboundedFileDump('cat "my big file.js"', "/tmp")?.rawTarget, "my big file.js");
  assert.ok(detectUnboundedFileDump("Get-Content big.js", "/tmp"));
  assert.equal(detectUnboundedFileDump("cat big.js | head -n 50", "/tmp"), null);
  assert.equal(detectUnboundedFileDump("Get-Content big.js -TotalCount 20", "/tmp"), null);
});

test("cache-analyzer computes hit rate, bust causes, auto TTL, compaction slice, and top deltas", () => {
  const sb = makeSandbox();
  try {
    const base = Date.now() - 120000;
    const tPath = writeFakeTranscript(sb.agyDir, "conv-cache", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "check repo" },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 2000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 300,
        tool_calls: [{ name: "read_file", args: { Path: "/repo/src/big.mjs" } }]
      },
      { step_index: 3, source: "MODEL", type: "GENERIC", created_at: new Date(base + 3000).toISOString(), content: "x".repeat(4000) },
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 20000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 12000,
        cache_read_tokens: 20000,
        output_tokens: 200,
        tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }]
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 40000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 2000,
        cache_read_tokens: 32000,
        output_tokens: 150
      }
    ]);

    const res = analyzeTranscriptCache(tPath, { conversationId: "conv-cache", env: sb.env });
    assert.equal(res.modelProfile.windowTokens, 512000);
    assert.equal(res.currentContextTokens, 34000);
    assert.equal(res.turnCount, 3);
    assert.ok(res.weightedHitRate > 0.75);
    assert.equal(res.topContextDeltas[0].label, "read_file(src/big.mjs)");
    assert.equal(res.topContextDeltas[0].deltaTokens, 12000);
    assert.equal(res.ttlSource, "auto");
    assert.equal(res.recentTurns.length, 3);

    // Regression: preserve model & windowTokens immediately after /compact CHECKPOINT
    const compactPath = writeFakeTranscript(sb.agyDir, "conv-compact", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 15000,
        cache_read_tokens: 180000,
        output_tokens: 400
      },
      {
        step_index: 2,
        source: "SYSTEM",
        type: "CHECKPOINT",
        created_at: new Date(base + 5000).toISOString()
      }
    ]);
    const postCompact = analyzeTranscriptCache(compactPath, { conversationId: "conv-compact", env: sb.env });
    assert.equal(postCompact.model, "gemini-4-neon-xhigh");
    assert.equal(postCompact.modelProfile.windowTokens, 512000);
    assert.equal(postCompact.compactionCount, 1);

    // Regression: JSON-array workspace_uris in conversation_summaries.db must not leave trailing '"]'
    const DatabaseSync = getDatabaseSync();
    const sumDb = new DatabaseSync(path.join(sb.agyDir, "conversation_summaries.db"));
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_uris TEXT,
        status TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER
      );
    `);
    sumDb
      .prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)")
      .run("conv-compact", "Test Session", JSON.stringify(["file:///tmp/project-alpha"]), "IDLE", "", 0);
    sumDb.close();

    const meta = readConversationMeta("conv-compact", { env: sb.env, transcriptPath: compactPath });
    assert.equal(meta.workspaceName, "project-alpha");
    assert.equal(meta.title, "Test Session");
  } finally {
    sb.cleanup();
  }
});

test("MCP stdio server serves initialize, tools/list, batch_search, read_slices, apply_edits, and run_checks", async () => {
  const sb = makeSandbox();
  let proc = null;
  try {
    const samplePath = path.join(sb.workDir, "demo.mjs");
    fs.writeFileSync(samplePath, "export function greet(name) {\n  return `hi ${name}`;\n}\n", "utf8");

    proc = spawn(process.execPath, [path.join(REPO_ROOT, "src/mcp/server.mjs")], {
      env: sb.env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    const pending = new Map();
    let buf = "";
    proc.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const idx = buf.indexOf("\n");
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 8000);
        pending.set(id, (msg) => {
          clearTimeout(t);
          resolve(msg);
        });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    const init = await rpc(1, "initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.result.serverInfo.name, "agy-pulse");

    const list = await rpc(2, "tools/list");
    const names = list.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["apply_edits", "batch_search", "read_slices", "run_checks"]);

    // Guard against Antigravity toolbox builder injecting duplicate "toolSummary" into required[]
    for (const tool of list.result.tools) {
      const schema = tool.inputSchema;
      assert.equal(schema.type, "object");
      assert.equal("toolSummary" in (schema.properties || {}), false, `${tool.name} must not declare toolSummary`);
      const req = Array.isArray(schema.required) ? schema.required : [];
      assert.equal(req.includes("toolSummary"), false, `${tool.name}.required must not include toolSummary`);
      const simulatedHostReq = [...req, "toolSummary"];
      assert.equal(new Set(simulatedHostReq).size, simulatedHostReq.length, `${tool.name} host-augmented required must be unique`);
      for (const [k, prop] of Object.entries(schema.properties || {})) {
        assert.ok(prop && Object.keys(prop).length > 0, `${tool.name}.properties.${k} must not be empty schema`);
        assert.equal("oneOf" in prop, false, `${tool.name}.properties.${k} must avoid oneOf`);
      }
    }

    const search = await rpc(3, "tools/call", {
      name: "batch_search",
      arguments: {
        cwd: sb.workDir,
        toolSummary: "Search greet",
        queries: [
          { type: "text", pattern: "greet" },
          { type: "text", pattern: "greet", path: "demo.mjs" },
          { type: "text", pattern: "greet", path: "does-not-exist" },
          { type: "git", pattern: "diff --output=/tmp/evil.txt" },
          { type: "git", pattern: "branch unauthorized-branch" }
        ]
      }
    });
    assert.match(search.result.content[0].text, /demo\.mjs/);
    assert.match(search.result.content[0].text, /path not found: does-not-exist/);
    assert.match(search.result.content[0].text, /Blocked mutating git flag/);
    assert.match(search.result.content[0].text, /Blocked mutating git branch/);

    const slice = await rpc(4, "tools/call", {
      name: "read_slices",
      arguments: {
        cwd: sb.workDir,
        toolSummary: "Outline and slice",
        outlines: ["demo.mjs"],
        lineRanges: ["demo.mjs:1-2"]
      }
    });
    assert.match(slice.result.content[0].text, /\[fn\] greet/);
    assert.match(slice.result.content[0].text, /1: export function greet/);

    // Atomic rollback check
    const badEdit = await rpc(5, "tools/call", {
      name: "apply_edits",
      arguments: {
        cwd: sb.workDir,
        toolSummary: "Should abort",
        edits: [
          { path: "demo.mjs", hunks: [{ target: "NON_EXISTENT", replacement: "x" }] }
        ]
      }
    });
    assert.equal(badEdit.result.isError, true);

    // Real edit (multi-entry on same file) + verify
    const goodEdit = await rpc(6, "tools/call", {
      name: "apply_edits",
      arguments: {
        cwd: sb.workDir,
        toolSummary: "Update greet",
        edits: [
          { path: "demo.mjs", hunks: [{ target: "hi ${name}", replacement: "hello ${name}" }] },
          { path: "demo.mjs", hunks: [{ target: "export function greet", replacement: "export function greetUser" }] }
        ],
        verify: "node -e \"console.log('verify-ok')\""
      }
    });
    assert.ok(!goodEdit.result.isError);
    assert.match(goodEdit.result.content[0].text, /verify-ok/);
    const updatedDemo = fs.readFileSync(samplePath, "utf8");
    assert.match(updatedDemo, /hello \$\{name\}/);
    assert.match(updatedDemo, /function greetUser/);

    const check = await rpc(7, "tools/call", {
      name: "run_checks",
      arguments: {
        cwd: sb.workDir,
        toolSummary: "Echo test",
        commands: [{ name: "c1", command: "node -e \"console.log('pong')\"" }]
      }
    });
    assert.match(check.result.content[0].text, /\[PASS\] c1/);
    assert.match(check.result.content[0].text, /pong/);

    proc.stdin.end();
    await new Promise((r) => proc.on("close", r));
  } finally {
    if (proc && proc.exitCode === null) {
      try {
        proc.kill();
      } catch {}
      await new Promise((r) => {
        const t = setTimeout(r, 1500);
        proc.once("close", () => {
          clearTimeout(t);
          r();
        });
      });
    }
    sb.cleanup();
  }
});

test("hooks enforce dedup, diff-read, failed-edit unlock, large-file guard, and multi-session anti-hijack", () => {
  const sb = makeSandbox();
  try {
    fs.writeFileSync(path.join(sb.workDir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "echo ok" } }));
    const sess = runHookScript("src/hooks/session-start.mjs", { conversation_id: "conv-A", cwd: sb.workDir }, sb.env);
    assert.match(sess.systemMessage, /\[agy-pulse scripts\] test/);

    // 0. Antigravity native toolCall payload must return explicit decision:"allow" / "deny"
    const nativeAllow = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-A", cwd: sb.workDir }, toolCall: { name: "run_command", args: { CommandLine: "echo hi" } } },
      sb.env
    );
    assert.equal(nativeAllow.decision, "allow");

    // 1. Medium/normal file read -> dedup -> edit -> State-3 diff-read
    const fileA = path.join(sb.workDir, "module.js");
    const linesA = Array.from({ length: 180 }, (_, i) => `export const item${i} = "value_${i}_${"a".repeat(20)}";`);
    fs.writeFileSync(fileA, `${linesA.join("\n")}\n`, "utf8");

    const r1 = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: fileA } },
      sb.env
    );
    assert.equal(r1.hookSpecificOutput?.permissionDecision, undefined);

    const r2 = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: fileA } },
      sb.env
    );
    assert.equal(r2.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(r2.hookSpecificOutput.permissionDecisionReason, /Read dedup/);

    // PostToolUse failed edit unlocks dedup
    runHookScript(
      "src/hooks/post-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "edit_file", tool_input: { Path: fileA }, tool_response: { error: "target not found" } },
      sb.env
    );
    const r3 = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: fileA } },
      sb.env
    );
    assert.equal(r3.hookSpecificOutput?.permissionDecision, undefined);

    // Modify file -> State-3 compact diff-read
    linesA[50] = 'export const item50 = "UPDATED_VALUE";';
    fs.writeFileSync(fileA, `${linesA.join("\n")}\n`, "utf8");
    const r4 = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: fileA } },
      sb.env
    );
    assert.equal(r4.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(r4.hookSpecificOutput.permissionDecisionReason, /Compact diff/);
    assert.match(r4.hookSpecificOutput.permissionDecisionReason, /UPDATED_VALUE/);

    // Pagination safety: file <24KB but >800 lines must NOT block reading lines 801-850 or ByteOffset continuations
    const longShortFile = path.join(sb.workDir, "long-short.txt");
    fs.writeFileSync(longShortFile, Array.from({ length: 900 }, (_, i) => `l${i}`).join("\n"), "utf8");
    const p1 = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: longShortFile } },
      sb.env
    );
    assert.equal(p1.hookSpecificOutput?.permissionDecision, undefined);
    const p2 = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: longShortFile, StartLine: 801, EndLine: 850 } },
      sb.env
    );
    assert.equal(p2.hookSpecificOutput?.permissionDecision, undefined);
    const p3 = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: longShortFile, ByteOffset: 4096 } },
      sb.env
    );
    assert.equal(p3.hookSpecificOutput?.permissionDecision, undefined);

    // Large file blind read blocked with outline
    const bigFile = path.join(sb.workDir, "huge.mjs");
    fs.writeFileSync(bigFile, `export function hugeEntry() {}\n${"// pad\n".repeat(9000)}`, "utf8");
    const rBig = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: bigFile } },
      sb.env
    );
    assert.equal(rBig.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(rBig.hookSpecificOutput.permissionDecisionReason, /hugeEntry/);

    // Multi-session anti-hijack: conv-A has newer user input than conv-B
    const now = Date.now();
    writeFakeTranscript(sb.agyDir, "conv-A", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(now - 5000).toISOString(), content: "hi" }
    ]);
    writeFakeTranscript(sb.agyDir, "conv-B", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(now - 60000).toISOString(), content: "older" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(now - 1000).toISOString(), input_tokens: 1000, cache_read_tokens: 9000 }
    ]);
    const preInvRes = runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-A", cwd: sb.workDir }, sb.env);
    assert.equal(preInvRes.decision, "allow");
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-B", cwd: sb.workDir }, sb.env);

    const store = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    assert.equal(store.getMeta("last_active_conv"), "conv-A");
    store.close();

    // Brand-new main conversation (transcript not written yet) must immediately become last_active_conv
    const brandNewPre = runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-brand-new", cwd: sb.workDir }, sb.env);
    assert.equal(brandNewPre.decision, "allow");
    const storeAfterNew = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    assert.equal(storeAfterNew.getMeta("last_active_conv"), "conv-brand-new");
    storeAfterNew.close();

    // Idle wake-up guard: default TTL is 900s (15 min) — allow at 600s idle, block isolated SYSTEM_MESSAGE at >900s idle
    const withinTtlTs = Date.now() - 600000;
    writeFakeTranscript(sb.agyDir, "conv-idle-within", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(withinTtlTs - 1000).toISOString(), content: "hi" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(withinTtlTs).toISOString(), model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 140000 },
      { step_index: 3, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(Date.now() - 1000).toISOString(), content: "[Notice] server restarted" }
    ]);
    const idleWithinAllow = runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-idle-within", cwd: sb.workDir }, sb.env);
    assert.equal(idleWithinAllow.decision, "allow");

    const oldTs = Date.now() - 1000000;
    writeFakeTranscript(sb.agyDir, "conv-idle-ok", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(oldTs - 1000).toISOString(), content: "hi" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(oldTs).toISOString(), model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 140000 }
    ]);
    const idleAllow = runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-idle-ok", cwd: sb.workDir }, sb.env);
    assert.equal(idleAllow.decision, "allow");

    writeFakeTranscript(sb.agyDir, "conv-idle-sys", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(oldTs - 1000).toISOString(), content: "hi" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(oldTs).toISOString(), model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 140000 },
      { step_index: 3, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(Date.now() - 1000).toISOString(), content: "[Notice] server restarted" }
    ]);
    const idleBlock = runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-idle-sys", cwd: sb.workDir }, sb.env);
    assert.equal(idleBlock.decision, "block");

    // Verify core diagnostic logs are recorded to runtime.jsonl in the sandbox dataDir
    const diagLogPath = path.join(sb.dataDir, "logs", "runtime.jsonl");
    assert.ok(fs.existsSync(diagLogPath), "expected runtime.jsonl diagnostic log to be created");
    const logText = fs.readFileSync(diagLogPath, "utf8");
    assert.match(logText, /"event":"pre_tool_action"/);
    assert.match(logText, /"kind":"read_guard_large"/);
    assert.match(logText, /"event":"idle_wakeup_guard"/);
  } finally {
    sb.cleanup();
  }
});

test("dashboard sidecar enforces loopback token, CSRF, 413, human-driven multi-session switching, and cost", async () => {
  const sb = makeSandbox();
  const now = Date.now();
  writeFakeTranscript(sb.agyDir, "conv-1", [
    { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(now - 30000).toISOString(), content: "one" },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(now - 20000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 100000, cache_read_tokens: 900000, output_tokens: 10000 }
  ]);
  writeFakeTranscript(sb.agyDir, "conv-2", [
    { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(now - 10000).toISOString(), content: "two" },
    { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(now - 5000).toISOString(), model: "claude-sonnet-5-5-high", input_tokens: 50000, cache_read_tokens: 450000, output_tokens: 5000 }
  ]);

  const fakeLauncher = {
    supported: true,
    platform: process.platform,
    dismissed: false,
    isRunning: () => false,
    launch: () => ({ ok: true }),
    stop: () => ({ ok: true })
  };

  const ctrl = createDashboardController({ dataDir: sb.dataDir, env: sb.env, islandLauncher: fakeLauncher });
  const bridge = await ctrl.startBridgeServer(0);
  try {
    // Missing token -> 401
    const unauth = await fetch(`${bridge.url}/api/status`);
    assert.equal(unauth.status, 401);

    // Cross-site header -> 403
    const csrf = await fetch(`${bridge.url}/api/status`, {
      headers: { "X-Pulse-Token": bridge.token, "Sec-Fetch-Site": "cross-site" }
    });
    assert.equal(csrf.status, 403);

    // Oversized body -> 413
    const big = await fetch(`${bridge.url}/api/status`, {
      method: "POST",
      headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(70000) })
    });
    assert.equal(big.status, 413);

    // Side pane explicitly queries conv-1 -> returns conv-1 with estimated API cost & cache savings
    const sig1 = now + 1000;
    const stPane1 = await (
      await fetch(`${bridge.url}/api/status`, {
        method: "POST",
        headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: "conv-1", focused: true, visible: true, signalAtMs: sig1 })
      })
    ).json();
    assert.equal(stPane1.conversationId, "conv-1");
    // gemini-4-neon: in=3, cacheRead=0.15, out=15 -> spent = 0.30 + 0.135 + 0.15 = 0.585
    // No guardrail savings triggered yet -> plugin savedTotalUsd MUST be 0 (never count baseline cloud cache discount)
    assert.ok(Math.abs(stPane1.cost.spentUsd - 0.585) < 0.002, `unexpected spentUsd: ${stPane1.cost.spentUsd}`);
    assert.equal(stPane1.cost.savedTotalUsd, 0);
    assert.ok(Array.isArray(stPane1.recentSessions) && stPane1.recentSessions.length >= 2);

    // Record a guardrail saving before the model turn in conv-1 -> computes direct input + subsequent turn reuse savings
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
    // 100k tokens saved: direct = 0.1 * $3 = $0.30, reuse across 1 following turn = 0.1 * 1 * $0.15 = $0.015 -> $0.315
    assert.ok(Math.abs(stAfterGuard.cost.directSavedUsd - 0.3) < 0.002, `direct=${stAfterGuard.cost.directSavedUsd}`);
    assert.ok(Math.abs(stAfterGuard.cost.reuseSavedUsd - 0.015) < 0.002, `reuse=${stAfterGuard.cost.reuseSavedUsd}`);
    assert.ok(Math.abs(stAfterGuard.cost.savedTotalUsd - 0.315) < 0.002, `savedTotal=${stAfterGuard.cost.savedTotalUsd}`);

    // Background tool loop updating conv-2 without newer user message MUST NOT hijack floating island
    ctrl.store.setMeta("last_active_conv", "conv-2");
    ctrl.store.setMeta("last_active_user_at_ms", sig1 - 500);
    const islandStable = await (
      await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })
    ).json();
    assert.equal(islandStable.conversationId, "conv-1");

    // Genuine newer human message in conv-2 smoothly switches floating island to conv-2 (even without conv-2 side pane open)
    ctrl.store.setMeta("last_active_conv", "conv-2");
    ctrl.store.setMeta("last_active_user_at_ms", sig1 + 2000);
    const islandByUserMsg = await (
      await fetch(`${bridge.url}/api/status`, { headers: { "X-Pulse-Token": bridge.token } })
    ).json();
    assert.equal(islandByUserMsg.conversationId, "conv-2");

    // Manual selection from floating island switches back to conv-1 immediately
    const selRes = await (
      await fetch(`${bridge.url}/api/island`, {
        method: "POST",
        headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "selectConversation", conversationId: "conv-1" })
      })
    ).json();
    assert.equal(selRes.ok, true);
    assert.equal(selRes.status.conversationId, "conv-1");

    // Locale switch syncs and persists across pane & island
    const locEn = await fetch(`${bridge.url}/api/island`, {
      method: "POST",
      headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "setLocale", value: "en" })
    });
    const locEnJson = await locEn.json();
    assert.equal(locEnJson.locale, "en");
    assert.equal(locEnJson.status.locale, "en");

    const locZh = await fetch(`${bridge.url}/api/island`, {
      method: "POST",
      headers: { "X-Pulse-Token": bridge.token, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "setLocale", value: "zh" })
    });
    const locZhJson = await locZh.json();
    assert.equal(locZhJson.locale, "zh");
    assert.equal(locZhJson.status.locale, "zh");

    // Verify bundled HTML includes dedicated toolbar, cost strip, 20-turn spectrum, EN/ZH switcher, and no lock button
    const paneHtml = await (await fetch(`${bridge.url}/pane?token=${bridge.token}`)).text();
    assert.match(paneHtml, /role="toolbar"/);
    assert.match(paneHtml, /id="pop-cost-spent"/);
    assert.match(paneHtml, /id="pop-cost-saved"/);
    assert.match(paneHtml, /id="btn-lang-en"/);
    assert.match(paneHtml, /id="btn-lang-zh"/);
    assert.doesNotMatch(paneHtml, /id="btn-lock"/);
    // Ensure String.prototype.replace did not swallow `$$` in fmtUsd template literals
    assert.match(paneHtml, /return `\$\$\{v\.toFixed\(2\)\}`/);
    // Spectrum axis matches the 20-column bar grid & low-hit / bust / dialogue avoid harsh coral red
    assert.match(paneHtml, /\.spec-axis\s*\{[^}]*grid-template-columns:\s*repeat\(20,\s*minmax\(0,\s*1fr\)\)[^}]*padding:\s*0 8px;/s);
    assert.match(paneHtml, /\.spec-bar\.cold\s*\{\s*background:\s*var\(--slate\);\s*\}/);
    assert.match(paneHtml, /\.spec-col\.selected\s+\.spec-bar\s*\{[^}]*box-shadow:\s*inset 0 0 0 1\.5px var\(--text\)/s);
    assert.doesNotMatch(paneHtml, /scaleY\(1\.04\)/);
    assert.doesNotMatch(paneHtml, /--coral/);
    const islandHtml = await (await fetch(`${bridge.url}/island.html?token=${bridge.token}`)).text();
    assert.match(islandHtml, /id="m-lang"/);
    assert.match(islandHtml, /id="session-switcher"/);
    assert.match(islandHtml, /id="cost-spent"/);
    assert.doesNotMatch(islandHtml, /id="m-lock"/);
    assert.doesNotMatch(islandHtml, /--coral/);
  } finally {
    await ctrl.close();
    sb.cleanup();
  }
});

test("hybrid pricing uses builtin without network, fetches unknown models remotely, and sums multi-model + subagent costs across compactions", async () => {
  const sb = makeSandbox();
  let remoteHits = 0;
  const mockServer = http.createServer((_req, res) => {
    remoteHits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        "gemini/gemini-9-future": {
          input_cost_per_token: 6e-6,
          output_cost_per_token: 30e-6,
          cache_read_input_token_cost: 0.3e-6
        }
      })
    );
  });
  await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
  const mockUrl = `http://127.0.0.1:${mockServer.address().port}/prices.json`;
  const netEnv = { ...sb.env, AGY_PULSE_NO_NETWORK: "0" };

  try {
    // 1. Built-in model resolves immediately with ZERO network requests
    const builtinRes = resolveModelPricing("gemini-4-neon-xhigh", {
      config: { pricingAutoFetch: true, pricingUrl: mockUrl },
      dataDir: sb.dataDir,
      env: netEnv,
      allowRemoteFetch: true
    });
    assert.equal(builtinRes.source, "builtin");
    assert.equal(builtinRes.pricing.in, 3);
    assert.equal(remoteHits, 0);

    // 2. User config override beats builtin
    const cfgRes = resolveModelPricing("gemini-4-neon-xhigh", {
      config: { modelPricing: { "gemini-4-neon": { in: 9, out: 45, cacheRead: 0.9 } } },
      dataDir: sb.dataDir,
      env: netEnv
    });
    assert.equal(cfgRes.source, "config");
    assert.equal(cfgRes.pricing.in, 9);

    // 3. Tiered >200k pricing on gemini-3.1-pro
    const g31 = resolveModelPricing("gemini-3.1-pro-preview", { dataDir: sb.dataDir, env: sb.env });
    const cOver200k = computeTurnCostUsd(
      { totalInput: 250000, uncachedTokens: 50000, cachedTokens: 200000, outputTokens: 10000 },
      g31.pricing
    );
    // >200k: in=4, cacheRead=0.4, out=18 -> 0.2 + 0.08 + 0.18 = 0.46
    assert.ok(Math.abs(cOver200k.spentUsd - 0.46) < 0.001);

    // 4. Unknown future model triggers remote fetch and caches into pricing-cache.json
    const fetchResult = await refreshRemotePricingCache({ dataDir: sb.dataDir, env: netEnv, pricingUrl: mockUrl });
    assert.equal(fetchResult.ok, true);
    assert.equal(remoteHits, 1);
    const futureRes = resolveModelPricing("gemini-9-future-xhigh", {
      config: { pricingAutoFetch: true, pricingUrl: mockUrl },
      dataDir: sb.dataDir,
      env: netEnv,
      allowRemoteFetch: true
    });
    assert.equal(futureRes.source, "remote_cache");
    assert.equal(futureRes.pricing.in, 6);
    assert.equal(futureRes.pricing.out, 30);
    assert.equal(futureRes.pricing.cacheRead, 0.3);

    // 5. Multi-model switch + compaction checkpoint + 25 turns -> full cost summed, recentTurns capped at 20
    const base = Date.now() - 300000;
    const lines = [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "start" },
      // Pre-compaction turn with gemini-4-neon (spent = 100k*3 + 0 + 10k*15 = $0.45)
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 1000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 100000, cache_read_tokens: 0, output_tokens: 10000 },
      { step_index: 3, source: "SYSTEM", type: "CHECKPOINT", created_at: new Date(base + 2000).toISOString(), content: "compact" }
    ];
    // 24 post-compaction turns on claude-sonnet-5-5-high (each: 10k uncached * $2 + 90k cached * $0.1 + 1k out * $10 = 0.02 + 0.009 + 0.01 = $0.039)
    for (let i = 0; i < 24; i++) {
      lines.push({
        step_index: 4 + i,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 5000 + i * 2000).toISOString(),
        model: "claude-sonnet-5-5-high",
        input_tokens: 10000,
        cache_read_tokens: 90000,
        output_tokens: 1000
      });
    }
    const mainPath = writeFakeTranscript(sb.agyDir, "conv-multi-model", lines);

    // Add a subagent via conversation_summaries.db (spent on gemini-4-hydrogen: 100k*$1.5 + 0 + 10k*$7.5 = $0.225)
    writeFakeTranscript(sb.agyDir, "conv-sub-1", [
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 10000).toISOString(), model: "gemini-4-hydrogen-high", input_tokens: 100000, cache_read_tokens: 0, output_tokens: 10000 }
    ]);
    const DatabaseSync = getDatabaseSync();
    const sdb = new DatabaseSync(path.join(sb.agyDir, "conversation_summaries.db"));
    sdb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
    `);
    sdb.prepare("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?)").run(
      "conv-multi-model",
      "Main Multi",
      '["file:///tmp/demo"]',
      ""
    );
    sdb.prepare("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, 1)").run(
      "conv-sub-1",
      "Sub Research",
      '["file:///tmp/demo"]',
      "conv-multi-model"
    );
    sdb.close();

    const analysis = analyzeTranscriptCache(mainPath, {
      conversationId: "conv-multi-model",
      dataDir: sb.dataDir,
      env: sb.env
    });
    assert.equal(analysis.recentTurns.length, 20);
    // Main = 0.45 + 24 * 0.039 = 1.386; Sub = 0.225; Total = 1.611
    assert.ok(Math.abs(analysis.cost.mainSpentUsd - 1.386) < 0.002, `mainSpentUsd=${analysis.cost.mainSpentUsd}`);
    assert.ok(Math.abs(analysis.cost.subagentSpentUsd - 0.225) < 0.002, `subSpentUsd=${analysis.cost.subagentSpentUsd}`);
    assert.ok(Math.abs(analysis.cost.spentUsd - 1.611) < 0.002, `spentUsd=${analysis.cost.spentUsd}`);
    assert.equal(analysis.cost.modelsUsedCount, 3);
    assert.ok(Math.abs(computeTranscriptCost(mainPath, { dataDir: sb.dataDir, env: sb.env }).spentUsd - 1.386) < 0.002);
  } finally {
    await new Promise((r) => mockServer.close(() => r()));
    sb.cleanup();
  }
});

test("installer install, doctor, and uninstall lifecycle in isolated dirs", () => {
  const sb = makeSandbox();
  try {
    const ins = installPlugin({ env: sb.env, silent: true });
    assert.equal(ins.ok, true);
    assert.ok(fs.existsSync(path.join(ins.targetDir, "plugin.json")));
    assert.ok(fs.existsSync(path.join(ins.targetDir, "sidecars/dashboard/sidecar.json")));

    const doc = runDoctor({ env: sb.env });
    assert.equal(doc.ok, true);
    assert.equal(doc.checks.find((c) => c.name === "plugin_install").ok, true);

    const un = uninstallPlugin({ env: sb.env, purge: true, silent: true });
    assert.equal(un.removedPlugin, true);
    assert.equal(un.removedData, true);
  } finally {
    sb.cleanup();
  }
});

test("per-file read-slice savings budget prevents inflation and post-compact spectrum stays continuous", () => {
  const sb = makeSandbox();
  try {
    // 1. Sequential read_head_cap + read_slices on the same unchanged file must deduct rather than double-count
    const store = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    store.open();
    const targetFile = path.join(sb.workDir, "cache-analyzer.mjs");
    store.setSessionModel("conv-budget", "gemini-4-neon-xhigh");

    store.recordFileReadSaving({
      sessionId: "conv-budget",
      kind: "read_head_cap",
      tool: "read_file",
      filePath: targetFile,
      fileSize: 30000,
      returnedBytes: 9000
    });
    assert.equal(store.getSavingsSummary("conv-budget").session.savedBytes, 21000);
    assert.equal(store.getSavingsSummary("conv-budget").session.eventCount, 1);

    // Follow-up read_slices on the same file reduces remaining unread budget
    store.recordFileReadSaving({
      sessionId: "conv-budget",
      kind: "mcp_read_slices",
      tool: "read_slices",
      filePath: targetFile,
      fileSize: 30000,
      returnedBytes: 10000
    });
    assert.equal(store.getSavingsSummary("conv-budget").session.savedBytes, 11000);
    assert.equal(store.getSavingsSummary("conv-budget").session.eventCount, 1);

    // Reading the rest of the file zeroes out net savings and hides it from active summaries
    store.recordFileReadSaving({
      sessionId: "conv-budget",
      kind: "mcp_read_slices",
      tool: "read_slices",
      filePath: targetFile,
      fileSize: 30000,
      returnedBytes: 13000
    });
    assert.equal(store.getSavingsSummary("conv-budget").session.savedBytes, 0);
    assert.equal(store.getSavingsSummary("conv-budget").session.eventCount, 0);
    assert.equal(store.getSessionSavingEvents("conv-budget").length, 0);

    // Extra slice after reaching 0 must NOT bounce back to a fresh saving
    store.recordFileReadSaving({
      sessionId: "conv-budget",
      kind: "mcp_read_slices",
      tool: "read_slices",
      filePath: targetFile,
      fileSize: 30000,
      returnedBytes: 2000
    });
    assert.equal(store.getSavingsSummary("conv-budget").session.savedBytes, 0);

    // After /compact invalidates session reads, a new slice starts a fresh window budget
    store.invalidateSessionReads("conv-budget");
    store.recordFileReadSaving({
      sessionId: "conv-budget",
      kind: "mcp_read_slices",
      tool: "read_slices",
      filePath: targetFile,
      fileSize: 30000,
      returnedBytes: 4000
    });
    assert.equal(store.getSavingsSummary("conv-budget").session.savedBytes, 26000);
    store.close();

    // 2. Post-compaction spectrum keeps prior turns, marks cold start cleanly without bust, and gates hasCacheSample
    const base = Date.now() - 120_000;
    const entries = [
      {
        step_index: 10,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 100000,
        cache_read_tokens: 0,
        output_tokens: 400
      },
      {
        step_index: 11,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 10_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 5000,
        cache_read_tokens: 100000,
        output_tokens: 400
      },
      {
        step_index: 12,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 20_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 4000,
        cache_read_tokens: 105000,
        output_tokens: 400
      },
      {
        step_index: 13,
        source: "SYSTEM",
        type: "CHECKPOINT",
        created_at: new Date(base + 30_000).toISOString()
      },
      {
        step_index: 14,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 40_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 40000,
        cache_read_tokens: 0,
        output_tokens: 500
      }
    ];
    const tPath = writeFakeTranscript(sb.agyDir, "conv-post-compact-ui", entries);
    const firstPost = analyzeTranscriptCache(tPath, { conversationId: "conv-post-compact-ui", env: sb.env });
    assert.equal(firstPost.turnCount, 1);
    assert.equal(firstPost.currentContextTokens, 40000);
    assert.equal(firstPost.hasCacheSample, false);
    assert.equal(firstPost.bustCount, 0);
    assert.equal(firstPost.recentTurns.length, 4);
    assert.equal(firstPost.recentTurns[0].isColdStart, true);
    assert.equal(firstPost.recentTurns[3].stepIndex, 14);
    assert.equal(firstPost.recentTurns[3].afterCompaction, true);
    assert.equal(firstPost.recentTurns[3].isColdStart, true);
    assert.equal(firstPost.recentTurns[3].isBust, false);

    // Next warm turn activates hasCacheSample with high hit rate
    entries.push({
      step_index: 15,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: new Date(base + 50_000).toISOString(),
      model: "gemini-4-neon-xhigh",
      input_tokens: 2500,
      cache_read_tokens: 40000,
      output_tokens: 400
    });
    writeFakeTranscript(sb.agyDir, "conv-post-compact-ui", entries);
    const secondPost = analyzeTranscriptCache(tPath, { conversationId: "conv-post-compact-ui", env: sb.env });
    assert.equal(secondPost.turnCount, 2);
    assert.equal(secondPost.hasCacheSample, true);
    assert.ok(secondPost.weightedHitRate > 0.9, `weightedHitRate=${secondPost.weightedHitRate}`);
    assert.equal(secondPost.recentTurns.length, 5);
    assert.equal(secondPost.recentTurns[4].isColdStart, false);
    assert.equal(secondPost.recentTurns[4].afterCompaction, false);

    // 3. read_head_cap uses measured head bytes instead of fixed 16000 estimate
    const shortLineFile = path.join(sb.workDir, "medium-short-lines.js");
    fs.writeFileSync(shortLineFile, `${Array.from({ length: 1200 }, (_, i) => `const v${i} = ${i}; // short`).join("\n")}\n`);
    const capOut = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      {
        common: { conversationId: "conv-head-cap", cwd: sb.workDir },
        toolCall: { name: "read_file", args: { Path: shortLineFile } }
      },
      sb.env
    );
    assert.equal(capOut.overwrite.EndLine, 250);
    const logLines = fs
      .readFileSync(path.join(sb.dataDir, "logs", "runtime.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const capLog = logLines.find((l) => l.event === "pre_tool_action" && l.kind === "read_head_cap");
    assert.ok(capLog, "expected read_head_cap diag log");
    assert.ok(capLog.returnedBytes > 0 && capLog.returnedBytes < 10000, `expected measured <10KB, got ${capLog.returnedBytes}`);
  } finally {
    sb.cleanup();
  }
});

test("memory optimizations: incremental mtime cache invalidates on append, chunked UTF-8 cost scan stays exact, and macOS island avoids WebKit/CGColor", () => {
  const sb = makeSandbox();
  try {
    const base = Date.now() - 40_000;
    // Build a >300 KB transcript with multibyte Chinese payloads spanning the 256 KB chunk boundary
    const padText = "中文边界测试内容".repeat(400);
    const entries = [];
    for (let i = 0; i < 40; i++) {
      entries.push({
        step_index: i * 2 + 1,
        source: "MODEL",
        type: "GENERIC",
        created_at: new Date(base + i * 500).toISOString(),
        content: padText
      });
    }
    entries.push({
      step_index: 90,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: new Date(base + 25_000).toISOString(),
      model: "gemini-4-neon-xhigh",
      input_tokens: 10000,
      cache_read_tokens: 40000,
      output_tokens: 1000
    });
    const tPath = writeFakeTranscript(sb.agyDir, "conv-chunk-cache", entries);
    assert.ok(fs.statSync(tPath).size > 260 * 1024, "fixture should exceed 256 KB chunk size");

    const costRes = computeTranscriptCost(tPath, { dataDir: sb.dataDir, env: sb.env, allowRemoteFetch: false });
    assert.equal(costRes.turnCount, 1);
    assert.ok(costRes.spentUsd > 0);

    const a1 = analyzeTranscriptCache(tPath, { conversationId: "conv-chunk-cache", dataDir: sb.dataDir, env: sb.env });
    const a2 = analyzeTranscriptCache(tPath, { conversationId: "conv-chunk-cache", dataDir: sb.dataDir, env: sb.env });
    assert.equal(a1.currentContextTokens, 50000);
    assert.equal(a2.currentContextTokens, 50000);
    // Cached arrays are reused when mtime/size are unchanged
    assert.equal(a1.recentTurns, a2.recentTurns);

    const brief1 = summarizeConversationBrief({ conversationId: "conv-chunk-cache", transcriptPath: tPath }, { env: sb.env });
    assert.equal(brief1.currentContextTokens, 50000);

    // Appending a new turn invalidates both analysis & brief caches immediately
    entries.push({
      step_index: 92,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: new Date(base + 30_000).toISOString(),
      model: "gemini-4-neon-xhigh",
      input_tokens: 3000,
      cache_read_tokens: 50000,
      output_tokens: 500
    });
    writeFakeTranscript(sb.agyDir, "conv-chunk-cache", entries);

    const a3 = analyzeTranscriptCache(tPath, { conversationId: "conv-chunk-cache", dataDir: sb.dataDir, env: sb.env });
    assert.equal(a3.currentContextTokens, 53000);
    assert.equal(a3.turnCount, 2);
    const brief2 = summarizeConversationBrief({ conversationId: "conv-chunk-cache", transcriptPath: tPath }, { env: sb.env });
    assert.equal(brief2.currentContextTokens, 53000);

    // Pure native AppKit macOS island must not import WebKit/WKWebView or call CGColor (ARM64e PAC safety)
    const macIslandSrc = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/island-mac.js"), "utf8");
    assert.doesNotMatch(macIslandSrc, /WebKit|WKWebView/);
    assert.doesNotMatch(macIslandSrc, /\.CGColor\b/);
    assert.match(macIslandSrc, /NSTrackingArea/);
    assert.match(macIslandSrc, /NSWorkspaceDidActivateApplicationNotification/);
  } finally {
    sb.cleanup();
  }
});

test("audit regressions: security, pricing null/SSRF, idle-guard subagent safety, dedup/unlock, sidecar isolation, and Windows island", async () => {
  const sb = makeSandbox();
  try {
    // 1. Security: NTFS ADS / trailing dot / expanded secret patterns / safe convId / UTF-8 clip
    assert.equal(detectSensitiveFile(path.join(sb.workDir, ".env::$DATA")).sensitive, true);
    assert.equal(detectSensitiveFile(path.join(sb.workDir, ".env.")).sensitive, true);
    assert.equal(detectSensitiveFile(path.join(sb.workDir, ".envrc")).sensitive, true);
    assert.equal(detectSensitiveFile(path.join(sb.workDir, "prod.env")).sensitive, true);
    assert.equal(detectSensitiveFile(path.join(sb.workDir, ".env.example")).sensitive, false);
    const jwtSample = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    assert.match(redactSecrets(`tok=${jwtSample} aws=ASIAIOSFODNN7EXAMPLE`).text, /\[REDACTED\].*\[REDACTED\]/);
    assert.equal(isSafeConversationId("../escape"), false);
    assert.equal(isSafeConversationId("conv-valid_123"), true);
    const clippedCn = clipUtf8("中文测试".repeat(300), 120, "...");
    assert.ok(Buffer.byteLength(clippedCn, "utf8") <= 120);
    assert.ok(!clippedCn.includes("\uFFFD"));

    // 2. Pricing: null fields must not turn cacheRead into $0; SSRF private HTTPS URLs must be rejected
    const mockNullServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          "gemini-9-null-test": {
            input_cost_per_token: 0.000004,
            output_cost_per_token: 0.00002,
            cache_read_input_token_cost: null,
            input_cost_per_token_above_200k_tokens: null,
            cache_read_input_token_cost_above_200k_tokens: null
          }
        })
      );
    });
    await new Promise((r) => mockNullServer.listen(0, "127.0.0.1", r));
    try {
      const mPort = mockNullServer.address().port;
      const netEnv = { ...sb.env, AGY_PULSE_NO_NETWORK: "0" };
      const fetched = await refreshRemotePricingCache({
        dataDir: sb.dataDir,
        env: netEnv,
        pricingUrl: `http://127.0.0.1:${mPort}/prices.json`
      });
      assert.equal(fetched.ok, true);
      const resolved = resolveModelPricing("gemini-9-null-test", { dataDir: sb.dataDir, env: netEnv });
      assert.equal(resolved.pricing.in, 4);
      assert.equal(resolved.pricing.cacheRead, 0.4, "null cacheRead must fall back to 10% of input price, not $0");
      assert.equal(resolved.pricing.in200k, undefined);
      assert.equal(resolved.pricing.cacheRead200k, undefined);

      const ssrf1 = await refreshRemotePricingCache({ dataDir: sb.dataDir, env: netEnv, pricingUrl: "https://169.254.169.254/latest" });
      assert.equal(ssrf1.ok, false);
      const ssrf2 = await refreshRemotePricingCache({ dataDir: sb.dataDir, env: netEnv, pricingUrl: "https://127.0.0.1/secret" });
      assert.equal(ssrf2.ok, false);
    } finally {
      await new Promise((r) => mockNullServer.close(r));
    }

    // 3. Idle wake-up notice classifier must allow subagent/task completions and block system idle notices
    assert.equal(
      isIdleSystemNotice("[Message] timestamp=2026-12-07T10:00:00Z sender=5cb84c86-0827/task-12 priority=MESSAGE_PRIORITY_HIGH content=Task id 12 finished"),
      false
    );
    assert.equal(
      isIdleSystemNotice("[Message] timestamp=2026-12-07T10:00:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have finished"),
      true
    );

    // 4. pbtxt octal UTF-8 title decoding + Anthropic token normalization + ERROR status unlock
    const annDir = path.join(sb.agyDir, "annotations");
    fs.mkdirSync(annDir, { recursive: true });
    // "\346\265\213\350\257\225" == "测试" in UTF-8 octal escapes
    fs.writeFileSync(path.join(annDir, "conv-octal.pbtxt"), 'title:"\\346\\265\\213\\350\\257\\225标题"\n', "utf8");
    assert.equal(readConversationMeta("conv-octal", { env: sb.env }).title, "测试标题");

    const now = Date.now();
    const editTarget = path.join(sb.workDir, "target.mjs");
    fs.writeFileSync(editTarget, "export const a = 1;\n".repeat(400), "utf8");
    const tAnth = writeFakeTranscript(sb.agyDir, "conv-anth", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(now - 5000).toISOString(),
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 1000, cache_read_input_tokens: 9000, cache_creation_input_tokens: 500, output_tokens: 200 },
        tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify(editTarget) } }]
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        error: "replace failed",
        created_at: new Date(now - 4000).toISOString(),
        content: ""
      }
    ]);
    const anthAnalysis = analyzeTranscriptCache(tAnth, { conversationId: "conv-anth", dataDir: sb.dataDir, env: sb.env });
    assert.equal(anthAnalysis.currentContextTokens, 10500);
    assert.equal(anthAnalysis.lastTurnCachedTokens, 9000);
    const anthState = inspectTranscriptReadState(tAnth);
    assert.equal(anthState.failedEdits.length, 1);
    assert.equal(anthState.failedEdits[0].path, editTarget);

    // 5. read_head_cap second un-ranged read must hit State-2 Dedup; failed-edit unlock clears snapshots too
    const medFile = path.join(sb.workDir, "medium.mjs");
    fs.writeFileSync(medFile, Array.from({ length: 420 }, (_, i) => `export const v${i} = "${"x".repeat(60)}";`).join("\n"), "utf8");
    const cap1 = runHookScript("src/hooks/pre-tool-use.mjs", { conversation_id: "conv-cap", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: medFile } }, sb.env);
    assert.equal(cap1.hookSpecificOutput?.updatedInput?.EndLine, 250);
    const cap2 = runHookScript("src/hooks/pre-tool-use.mjs", { conversation_id: "conv-cap", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: medFile } }, sb.env);
    assert.equal(cap2.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(cap2.hookSpecificOutput?.permissionDecisionReason || "", /Read dedup/);

    const stUnlock = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    stUnlock.upsertSnapshot({ sessionId: "conv-u", absPath: editTarget, mtimeMs: 1, fileSize: 100, sha256: "abc", content: "old", fullReadSeq: 1 });
    stUnlock.unlockFileReadForFailedEdit("conv-u", editTarget);
    assert.equal(stUnlock.getSnapshot("conv-u", editTarget), null);
    // Savings events with empty model must never emit "" key in byModel (breaks PowerShell 5.1 ConvertFrom-Json)
    stUnlock.recordSaving({ sessionId: "conv-empty-model", kind: "mcp_run_checks", tool: "run_checks", rawBytes: 4000, returnedBytes: 1000, model: "" });
    const emptyModelSummary = stUnlock.getSavingsSummary("conv-empty-model");
    assert.equal(Object.prototype.hasOwnProperty.call(emptyModelSummary.lifetime.byModel, ""), false);
    assert.ok(emptyModelSummary.lifetime.byModel.unknown);
    // WAL autocheckpoint tightened to 200 pages and unchanged session meta skips redundant writes within 24h,
    // while refreshing stale (>24h) timestamps so 7-day pruneStale does not drop active long sessions
    assert.equal(stUnlock.db.prepare("PRAGMA wal_autocheckpoint").get().wal_autocheckpoint, 200);
    stUnlock.setSessionModel("conv-dedup-meta", "gemini-4-neon");
    const backdatedRecent = Date.now() - 60_000;
    stUnlock.db.prepare("UPDATE meta SET updated_at_ms = ? WHERE key = ?").run(backdatedRecent, "model:conv-dedup-meta");
    stUnlock.setSessionModel("conv-dedup-meta", "gemini-4-neon");
    const m2 = stUnlock.getTimedMeta("model:conv-dedup-meta");
    assert.equal(m2.updatedAtMs, backdatedRecent);
    const backdatedStale = Date.now() - 25 * 3600 * 1000;
    stUnlock.db.prepare("UPDATE meta SET updated_at_ms = ? WHERE key = ?").run(backdatedStale, "model:conv-dedup-meta");
    stUnlock.setSessionModel("conv-dedup-meta", "gemini-4-neon");
    const m3 = stUnlock.getTimedMeta("model:conv-dedup-meta");
    assert.ok(m3.updatedAtMs > backdatedStale + 1000);
    stUnlock.close();

    // 6. batch_search blocks --no-index and hides .env under sensitiveFileGuard=deny
    fs.writeFileSync(path.join(sb.workDir, ".env"), "SECRET_TOKEN=supersecretvalue123456\n", "utf8");
    const prevGuard = process.env.AGY_PULSE_SENSITIVE_FILE_GUARD;
    process.env.AGY_PULSE_SENSITIVE_FILE_GUARD = "deny";
    try {
      const bs = await executeBatchSearch({
        cwd: sb.workDir,
        queries: [
          { type: "git", pattern: "diff --no-index a b" },
          { type: "text", pattern: "SECRET_TOKEN" },
          { type: "text", pattern: "SECRET_TOKEN", path: ".env" }
        ]
      });
      assert.match(bs.text, /Blocked mutating git flag/);
      assert.doesNotMatch(bs.text, /supersecretvalue123456/);
      assert.match(bs.text, /blocked by sensitiveFileGuard/);
    } finally {
      if (prevGuard === undefined) delete process.env.AGY_PULSE_SENSITIVE_FILE_GUARD;
      else process.env.AGY_PULSE_SENSITIVE_FILE_GUARD = prevGuard;
    }

    // 7. Sidecar: explicit new conversation without transcript must not bleed stale session; GET ?focused=false stays false
    writeFakeTranscript(sb.agyDir, "conv-old-bleed", [
      { step_index: 1, source: "USER", type: "USER_INPUT", created_at: new Date(now - 30000).toISOString(), content: "hi" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(now - 20000).toISOString(), model: "gemini-4-neon", input_tokens: 8000, cache_read_tokens: 12000, output_tokens: 300 }
    ]);
    const fakeLauncher = { supported: false, platform: process.platform, dismissed: false, isRunning: () => false, launch: () => ({ ok: false }), stop: () => ({ ok: true }) };
    const ctrl = createDashboardController({ dataDir: sb.dataDir, env: sb.env, islandLauncher: fakeLauncher });
    try {
      const brandNew = ctrl.getStatus({ conversationId: "conv-brand-new-no-file", focused: true, visible: true });
      assert.equal(brandNew.empty, true);
      assert.equal(brandNew.conversationId, "");
      ctrl.getStatus({ conversationId: "conv-old-bleed", focused: "false", visible: "false" });
      assert.equal(ctrl.store.getMeta("island_panel_conv", ""), "");
    } finally {
      await ctrl.close();
    }

    // 8. Installer safety guard rejects repo root and non-agy-pulse uninstall
    const bogusPluginDir = path.join(sb.root, "bogus-cfg", "plugins", "agy-pulse");
    fs.mkdirSync(bogusPluginDir, { recursive: true });
    fs.writeFileSync(path.join(bogusPluginDir, "plugin.json"), JSON.stringify({ name: "other-plugin" }), "utf8");
    assert.throws(() => uninstallPlugin({ env: { ...sb.env, ANTIGRAVITY_CONFIG_DIR: path.join(sb.root, "bogus-cfg") }, silent: true }), /expected "agy-pulse"/);

    // 9. Windows Dynamic Island script fixes: {0:0.0}k format, loopback guard, Mutex, WS_EX_NOACTIVATE, light palette
    const winIslandSrc = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/island-win.ps1"), "utf8");
    assert.doesNotMatch(winIslandSrc, /\{0:0\.1\}k/);
    assert.match(winIslandSrc, /\{0:0\.0\}k/);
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
    const sidecarAppSrc = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/ui/app.js"), "utf8");
    assert.match(sidecarAppSrc, /isPanelLayoutVisible/);
    assert.match(sidecarAppSrc, /ResizeObserver/);

    // 10. apply_edits must match LF hunks on CRLF files and preserve CRLF endings
    const crlfFile = path.join(sb.workDir, "crlf.txt");
    fs.writeFileSync(crlfFile, "line1\r\nline2\r\nline3\r\n", "utf8");
    const crlfRes = await executeApplyEdits({
      cwd: sb.workDir,
      edits: [{ path: "crlf.txt", hunks: [{ target: "line1\nline2", replacement: "line1\nLINE2" }] }]
    });
    assert.equal(crlfRes.isError, false);
    assert.equal(fs.readFileSync(crlfFile, "utf8"), "line1\r\nLINE2\r\nline3\r\n");

    if (process.platform === "win32") {
      const psOut = spawnSync(
        "powershell",
        ["-NoProfile", "-Command", "$inv=[System.Globalization.CultureInfo]::InvariantCulture; [string]::Format($inv,'{0:0.0}k',120000/1000.0) + '|' + [string]::Format($inv,'{0:0.0}k',34500/1000.0)"],
        { encoding: "utf8", windowsHide: true }
      );
      assert.equal(psOut.status, 0);
      assert.equal(psOut.stdout.trim(), "120.0k|34.5k");
      // run_checks must flush PowerShell Format-Table (Select-Object) output before exiting
      const tblRes = await executeRunChecks({
        cwd: sb.workDir,
        commands: [{ name: "tbl", command: "Get-ChildItem | Select-Object Name" }],
        outputMode: "full"
      });
      assert.match(tblRes.text, /\[PASS\] tbl/);
      assert.match(tblRes.text, /crlf\.txt/);
    }
  } finally {
    sb.cleanup();
  }
});

test("regressions: full-prefix large-delta non-bust, subagent island isolation, cwd-based MCP attribution, and 400-line guard prompt", async () => {
  const sb = makeSandbox();
  try {
    const base = Date.now() - 120_000;

    // 1. Full prefix reuse + large delta (<70% hitRate) must NOT be classified as a bust,
    //    while genuine prefix loss (replica drift / miss) must still be flagged.
    const tPath = writeFakeTranscript(sb.agyDir, "conv-prefix-reuse", [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(base).toISOString(),
        content: "start"
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 1_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 31344,
        cache_read_tokens: 0,
        output_tokens: 800
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 12_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 14297,
        cache_read_tokens: 31345,
        output_tokens: 600
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 22_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 35000,
        cache_read_tokens: 15000,
        output_tokens: 400
      }
    ]);
    const analyzed = analyzeTranscriptCache(tPath, { conversationId: "conv-prefix-reuse", env: sb.env });
    assert.equal(analyzed.recentTurns[1].stepIndex, 3);
    assert.equal(analyzed.recentTurns[1].prefixReuseRate, 1);
    assert.equal(analyzed.recentTurns[1].isBust, false);
    assert.equal(analyzed.recentTurns[2].stepIndex, 4);
    assert.equal(analyzed.recentTurns[2].isBust, true);
    assert.equal(analyzed.recentTurns[2].bustCause, "prefix_change");
    assert.equal(analyzed.bustCount, 1);

    // 2. SessionStart for a brand-new subagent must NOT overwrite last_active_conv,
    //    and sidecar resolveTargetConversation must never switch the island to a subagent.
    const repoA = path.join(sb.root, "repo-a");
    const repoB = path.join(sb.root, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.writeFileSync(path.join(repoA, "a.js"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoB, "b.js"), "export const b = 2;\n", "utf8");

    writeFakeTranscript(sb.agyDir, "conv-main-a", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base + 30_000).toISOString(), content: "work A" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 31_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 20000, cache_read_tokens: 0, output_tokens: 200 }
    ]);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-main-a", cwd: repoA }, sb.env);

    // Subagent triggers SessionStart BEFORE its transcript/summary exists
    runHookScript("src/hooks/session-start.mjs", { conversation_id: "conv-sub-new", cwd: repoA }, sb.env);
    const storeCheck = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    try {
      assert.equal(storeCheck.getMeta("last_active_conv"), "conv-main-a");
      assert.equal(storeCheck.resolveSessionWorkspace("conv-sub-new"), "");
    } finally {
      storeCheck.close();
    }

    // Even if last_active_conv is polluted with a subagent ID, Floating Island skips it
    writeFakeTranscript(sb.agyDir, "conv-sub-new", [
      { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(base + 35_000).toISOString(), content: "[Message] sender=conv-main-a recipient=conv-sub-new task" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 36_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 15000, cache_read_tokens: 0, output_tokens: 100 }
    ]);
    const fakeLauncher = { supported: false, platform: process.platform, dismissed: false, isRunning: () => false, launch: () => ({ ok: false }), stop: () => ({ ok: true }) };
    const ctrl = createDashboardController({ dataDir: sb.dataDir, env: sb.env, islandLauncher: fakeLauncher });
    try {
      ctrl.store.setMeta("last_active_conv", "conv-sub-new");
      ctrl.store.setMeta("last_active_user_at_ms", base + 40_000);
      const islandStatus = ctrl.getStatus({});
      assert.equal(islandStatus.conversationId, "conv-main-a");
    } finally {
      await ctrl.close();
    }

    // 3. Concurrent multi-workspace MCP calls attribute sessionId by cwd/path rather than clobbering last_active_conv
    writeFakeTranscript(sb.agyDir, "conv-main-b", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base + 45_000).toISOString(), content: "work B" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 46_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 22000, cache_read_tokens: 0, output_tokens: 200 }
    ]);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-main-b", cwd: repoB }, sb.env);

    const dbStore = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    try {
      assert.equal(dbStore.getMeta("last_active_conv"), "conv-main-b");
      assert.equal(dbStore.findSessionForCwd(repoA, { preferredSessionId: "conv-main-b" }), "conv-main-a");
      assert.equal(dbStore.findSessionForCwd(path.join(repoA, "sub", "dir"), { preferredSessionId: "conv-main-b" }), "conv-main-a");
      assert.equal(dbStore.findSessionForCwd(repoB, { preferredSessionId: "conv-main-b" }), "conv-main-b");
    } finally {
      dbStore.close();
    }

    // End-to-end MCP server call for repoA while last_active_conv is conv-main-b must log sessionId=conv-main-a
    const mcpProc = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "src/mcp/server.mjs")],
      {
        input:
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n` +
          `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "batch_search", arguments: { cwd: repoA, queries: [{ type: "text", pattern: "export const a" }] } } })}\n`,
        encoding: "utf8",
        env: sb.env,
        timeout: 8000,
        windowsHide: true
      }
    );
    assert.equal(mcpProc.status, 0);
    const diagText = fs.readFileSync(path.join(sb.dataDir, "logs", "runtime.jsonl"), "utf8");
    const toolCallLine = diagText
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .find((r) => r.comp === "mcp" && r.event === "tool_call" && r.tool === "batch_search");
    assert.ok(toolCallLine, "expected mcp tool_call log entry");
    assert.equal(toolCallLine.sessionId, "conv-main-a");

    // 4. Oversized explicit range (>400 lines) and blind read on large files both advertise the <= 400-line cap
    const hugeVue = path.join(sb.workDir, "BigView.vue");
    fs.writeFileSync(hugeVue, `<script setup>\n${"const x = 'padding_text_line';\n".repeat(2000)}</script>\n`, "utf8");
    const overRange = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-main-a", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: hugeVue, StartLine: 1, EndLine: 680 } },
      sb.env
    );
    assert.equal(overRange.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(overRange.hookSpecificOutput.permissionDecisionReason, /680 lines > 400-line limit/);
    assert.match(overRange.hookSpecificOutput.permissionDecisionReason, /<= 400 lines/);

    const blindLarge = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-main-a", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: hugeVue } },
      sb.env
    );
    assert.equal(blindLarge.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(blindLarge.hookSpecificOutput.permissionDecisionReason, /<= 400 lines/);
  } finally {
    sb.cleanup();
  }
});

test("v1.2 regressions: version sync, mac lock & selfDismiss race, pricing cooldown, batch_search fallback, subagent recovery, and nested cwd attribution", async () => {
  const sb = makeSandbox("agy-pulse-v12-");
  try {
    // 1. Single-source version sync across package.json, plugin.json, version.mjs, UI, MCP, sidecar, and diag log
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
    assert.equal(pkg.version, "1.2.1");
    assert.equal(plugin.version, pkg.version);
    assert.equal(APP_VERSION, pkg.version);
    assert.equal(APP_VERSION_LABEL, "v1.2.1");
    assert.equal(formatVersionLabel("1.2.0"), "v1.2");
    assert.equal(formatVersionLabel("1.2.3"), "v1.2.3");
    assert.equal(formatVersionLabel("1.2.0-rc.1"), "v1.2.0-rc.1");

    const indexHtml = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/ui/index.html"), "utf8");
    const appJs = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/ui/app.js"), "utf8");
    assert.match(indexHtml, new RegExp(`id="pop-version"[^>]*>${APP_VERSION_LABEL.replace(/\./g, "\\.")}<`));
    assert.match(appJs, /getElementById\("pop-version"\)/);
    assert.match(appJs, /x\.bustCause/);
    assert.match(appJs, /function fmtTurnTime\(/);
    assert.match(appJs, /fmtTurnTime\(turn\.tsMs\)/);
    assert.match(appJs, /x\.tsMs \|\| 0/);

    const winPs1 = fs.readFileSync(path.join(REPO_ROOT, "sidecars/dashboard/island-win.ps1"), "utf8");
    assert.match(winPs1, /Get-Content \$cfgPath -Raw -Encoding UTF8/);
    assert.match(winPs1, /Get-Content \$posPath -Raw -Encoding UTF8/);

    // 2. macOS lock cleanup refuses expectedPid=0, corrupted JSON, or PID mismatch
    if (process.platform === "darwin") {
      const lockPath = path.join(sb.dataDir, "island-mac.lock");
      const launcher = new IslandLauncher({ dataDir: sb.dataDir, env: sb.env });
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 424242 }), "utf8");
      launcher._cleanMacLock(0);
      assert.equal(fs.existsSync(lockPath), true, "expectedPid=0 must never remove active lock");
      launcher._cleanMacLock(111111);
      assert.equal(fs.existsSync(lockPath), true, "mismatched PID must not remove lock");
      fs.writeFileSync(lockPath, "{broken-json", "utf8");
      launcher._cleanMacLock(424242);
      assert.equal(fs.existsSync(lockPath), true, "corrupted JSON lock must not be blindly unlinked");
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 424242 }), "utf8");
      launcher._cleanMacLock(424242);
      assert.equal(fs.existsSync(lockPath), false, "matching PID must remove lock");
    }

    // 3. selfDismiss 300ms timer must be cancelled on rapid relaunch so the new island is not killed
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
      assert.equal(emptyStatus.version, APP_VERSION);
      assert.equal(emptyStatus.versionLabel, APP_VERSION_LABEL);
      assert.equal(emptyStatus.hasCacheSample, false);

      await ctrl.startBridgeServer(0);
      ctrl.handleIslandAction({ action: "dismiss", selfDismiss: true });
      await new Promise((r) => setTimeout(r, 40));
      ctrl.handleIslandAction({ action: "launch" });
      await new Promise((r) => setTimeout(r, 340));
      assert.equal(stopCalls, 0, "stale selfDismiss timer must not kill relaunched island");
      assert.equal(mockLauncher.child?.pid, 1002);

      // Explicit subagent reqConv must not overwrite island_panel_conv
      const baseMs = Date.now() - 120_000;
      writeFakeTranscript(sb.agyDir, "conv-main-pin", [
        { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(baseMs).toISOString(), content: "main" },
        { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(baseMs + 1000).toISOString(), model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 0, output_tokens: 100 }
      ]);
      // Long (>18KB) first-line SYSTEM_MESSAGE subagent transcript to verify >4KB/16KB fallback detection
      const hugeSubPrompt = "x".repeat(20_000);
      const subPath = writeFakeTranscript(sb.agyDir, "conv-sub-huge", [
        { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(baseMs + 2000).toISOString(), content: `[Message] sender=conv-main-pin recipient=conv-sub-huge ${hugeSubPrompt}` },
        { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(baseMs + 3000).toISOString(), model: "gemini-4-neon", input_tokens: 8000, cache_read_tokens: 0, output_tokens: 50 }
      ]);
      const headDet = detectSubagentFromTranscriptHead(subPath);
      assert.equal(headDet.isSubagent, true);
      assert.equal(headDet.parentConversationId, "conv-main-pin");

      const pinMain = ctrl.getStatus({ conversationId: "conv-main-pin", focused: true, visible: true, signalAtMs: baseMs + 5000 });
      assert.equal(pinMain.versionLabel, APP_VERSION_LABEL);
      ctrl.getStatus({ conversationId: "conv-sub-huge", focused: true, visible: true, signalAtMs: baseMs + 9000 });
      assert.equal(ctrl.store.getMeta("island_panel_conv"), "conv-main-pin");
    } finally {
      await ctrl.close();
    }

    // 4. Pricing SSRF ::/96 block + offline/invalid URL enters cooldown (no cache bust storm) + null input_cost skipped
    const badRes = await refreshRemotePricingCache({ dataDir: sb.dataDir, env: sb.env, pricingUrl: "https://[::127.0.0.1]/prices.json" });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error, "invalid_pricing_url");
    const cooled = resolveModelPricing("unknown-brand-new-model-v9", {
      dataDir: sb.dataDir,
      env: sb.env,
      allowRemoteFetch: true,
      config: { pricingUrl: "https://[::127.0.0.1]/prices.json" }
    });
    assert.equal(cooled.remoteFetchPending, false, "rejected pricingUrl must enter fail cooldown");

    const nullPriceSrv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          "gemini-99-null-in": { input_cost_per_token: null, output_cost_per_token: 0.00001 },
          "gemini-99-valid": { input_cost_per_token: 0.000002, output_cost_per_token: 0.000008 }
        })
      );
    });
    await new Promise((r) => nullPriceSrv.listen(0, "127.0.0.1", r));
    const nullPricePort = nullPriceSrv.address().port;
    const priceDir2 = path.join(sb.root, "price-null");
    try {
      const rNull = await refreshRemotePricingCache({
        dataDir: priceDir2,
        env: sb.env,
        pricingUrl: `http://127.0.0.1:${nullPricePort}/prices.json`
      });
      assert.equal(rNull.ok, true);
      assert.equal(rNull.count, 1);
      const skipped = resolveModelPricing("gemini-99-null-in", { dataDir: priceDir2, env: sb.env, allowRemoteFetch: false });
      assert.equal(skipped.source, "fallback");
      const valid = resolveModelPricing("gemini-99-valid", { dataDir: priceDir2, env: sb.env, allowRemoteFetch: false });
      assert.equal(valid.source, "remote_cache");
      assert.equal(valid.pricing.in, 2);
    } finally {
      await new Promise((r) => nullPriceSrv.close(r));
    }

    // 5. Post-compaction first turn prefixReuseRate must use its own hitRate, not pre-compaction totalInput
    const tCompactBase = Date.now() - 60_000;
    const compactPath = writeFakeTranscript(sb.agyDir, "conv-compact-reuse", [
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(tCompactBase).toISOString(), model: "gemini-4-neon", input_tokens: 180000, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 2, source: "SYSTEM", type: "CHECKPOINT", created_at: new Date(tCompactBase + 5000).toISOString(), content: "compacted" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(tCompactBase + 10000).toISOString(), model: "gemini-4-neon", input_tokens: 5000, cache_read_tokens: 20000, output_tokens: 200 }
    ]);
    const compactAnalysis = analyzeTranscriptCache(compactPath, { conversationId: "conv-compact-reuse", dataDir: sb.dataDir, env: sb.env });
    const postCompactTurn = compactAnalysis.recentTurns.find((t) => t.stepIndex === 3);
    assert.equal(postCompactTurn.afterCompaction, true);
    assert.equal(postCompactTurn.hitRate, 0.8);
    assert.equal(postCompactTurn.prefixReuseRate, 0.8);

    // 6. batch_search Node fallback globs (**/* and {*.js,*.ts}), safe regex, git hardening, and sensitive context filter
    const searchDir = path.join(sb.root, "search-proj");
    fs.mkdirSync(path.join(searchDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(searchDir, "root.js"), "export function alpha() { return 1; }\n", "utf8");
    fs.writeFileSync(path.join(searchDir, "sub", "nested.ts"), "export function beta() { return 2; }\n", "utf8");
    fs.writeFileSync(path.join(searchDir, "secrets.yaml"), "header: true\napi_key: supersecret999\nfooter: true\n", "utf8");

    const prevSens = process.env.AGY_PULSE_SENSITIVE_FILE_GUARD;
    process.env.AGY_PULSE_SENSITIVE_FILE_GUARD = "deny";
    try {
      const fb = await executeBatchSearch(
        {
          cwd: searchDir,
          queries: [
            { type: "glob", pattern: "**/*.js" },
            { type: "glob", pattern: "{*.js,*.ts}" },
            { type: "regex", pattern: "(?:export\\s+)?function\\s+\\w+" },
            { type: "git", pattern: "branch --set-upstream-to=origin/main" },
            { type: "git", pattern: "branch -df main" }
          ]
        },
        { rgBin: "" }
      );
      assert.match(fb.text, /root\.js/);
      assert.match(fb.text, /sub\/nested\.ts/);
      assert.match(fb.text, /export function alpha/);
      assert.doesNotMatch(fb.text, /Blocked unsafe\/complex regex/);
      assert.equal((fb.text.match(/Blocked mutating git flag/g) || []).length, 2);

      const rgCtx = await executeBatchSearch({
        cwd: searchDir,
        queries: [{ type: "text", pattern: "header", contextLines: 1 }]
      });
      assert.doesNotMatch(rgCtx.text, /supersecret999/);
      assert.doesNotMatch(rgCtx.text, /secrets\.yaml/);
    } finally {
      if (prevSens === undefined) delete process.env.AGY_PULSE_SENSITIVE_FILE_GUARD;
      else process.env.AGY_PULSE_SENSITIVE_FILE_GUARD = prevSens;
    }

    // 7. Nested workspace attribution picks more specific child workspace over preferred parent workspace
    const monoRoot = path.join(sb.root, "mono");
    const monoPkg = path.join(monoRoot, "pkg-a");
    fs.mkdirSync(monoPkg, { recursive: true });
    fs.writeFileSync(path.join(monoPkg, "index.js"), "export const pkgA = true;\n", "utf8");
    const stNested = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    try {
      stNested.rememberSessionWorkspace("conv-mono-parent", monoRoot);
      stNested.rememberSessionWorkspace("conv-mono-child", monoPkg);
      stNested.setMeta("last_active_conv", "conv-mono-parent");
      assert.equal(
        stNested.findSessionForCwd(monoPkg, { preferredSessionId: "conv-mono-parent" }),
        "conv-mono-child"
      );
      // Root directory '/' must be ignored by rememberSessionWorkspace
      stNested.rememberSessionWorkspace("conv-root-bad", path.parse(monoRoot).root);
      assert.equal(stNested.resolveSessionWorkspace("conv-root-bad"), "");
    } finally {
      stNested.close();
    }

    // 8. MCP JSON-RPC batch support + serverInfo v1.2.0 + directory queries[0].path attribution + ver in runtime.jsonl
    const mcpBatch = spawnSync(process.execPath, [path.join(REPO_ROOT, "src/mcp/server.mjs")], {
      input:
        `${JSON.stringify([
          { jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2024-11-05" } },
          { jsonrpc: "2.0", id: 11, method: "ping" }
        ])}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { name: "batch_search", arguments: { queries: [{ type: "text", path: monoPkg, pattern: "pkgA" }] } }
        })}\n`,
      encoding: "utf8",
      env: sb.env,
      timeout: 8000,
      windowsHide: true
    });
    assert.equal(mcpBatch.status, 0);
    const outLines = mcpBatch.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(Array.isArray(outLines[0]), "JSON-RPC batch request must return JSON array response");
    assert.equal(outLines[0][0].result.serverInfo.version, APP_VERSION);
    assert.equal(outLines[0][1].id, 11);

    const logLines = fs
      .readFileSync(path.join(sb.dataDir, "logs", "runtime.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const dirAttrLog = logLines.find((r) => r.comp === "mcp" && r.event === "tool_call" && r.tool === "batch_search");
    assert.ok(dirAttrLog, "expected mcp tool_call log");
    assert.equal(dirAttrLog.ver, APP_VERSION_LABEL);
    assert.equal(dirAttrLog.sessionId, "conv-mono-child");
    assert.equal(dirAttrLog.attribution, "cwd_match");

    // 9. Subagent pre-invocation pollution self-recovery
    const nowRec = Date.now();
    writeFakeTranscript(sb.agyDir, "conv-real-main", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(nowRec - 5000).toISOString(), content: "main work" }
    ]);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-real-main", cwd: monoRoot }, sb.env);
    // Brand-new subagent arrives before its transcript exists (pollutes last_active_conv)
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-late-sub", cwd: monoRoot }, sb.env);
    // Subagent transcript is now flushed
    writeFakeTranscript(sb.agyDir, "conv-late-sub", [
      { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(nowRec - 2000).toISOString(), content: "[Message] sender=conv-real-main recipient=conv-late-sub run task" }
    ]);
    // Main session next tool-loop PreInvocation (no new user message) must immediately recover from polluted subagent
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-real-main", cwd: monoRoot }, sb.env);
    const stRec = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    try {
      assert.equal(stRec.getMeta("last_active_conv"), "conv-real-main");
      assert.equal(stRec.resolveSessionWorkspace("conv-late-sub"), "");
    } finally {
      stRec.close();
    }

    // 10. pbtxt Emoji surrogate pair preserved + apply_edits majority-LF preservation & store invalidation + post-tool verify text safety + cli-rules 45-line tail
    const annoDir = path.join(sb.agyDir, "annotations");
    fs.mkdirSync(annoDir, { recursive: true });
    fs.writeFileSync(path.join(annoDir, "conv-emoji.pbtxt"), 'title: "🚀 发布检查"\n', "utf8");
    const emojiMeta = readConversationMeta("conv-emoji", { env: sb.env });
    assert.equal(emojiMeta.title, "🚀 发布检查");

    const lfFile = path.join(sb.workDir, "mixed.js");
    fs.writeFileSync(lfFile, "const a = 1;\nconst b = 2;\r\nconst c = 3;\nconst d = 4;\n", "utf8");
    const stEdit = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    try {
      stEdit.upsertFileRead({ sessionId: "conv-real-main", absPath: lfFile, mtimeMs: 1, size: 50, isFull: true, startLine: 1, endLine: 4, turnSeq: 1 });
      const edRes = await executeApplyEdits(
        { cwd: sb.workDir, edits: [{ path: lfFile, hunks: [{ target: "const a = 1;", replacement: "const a = 2;" }] }] },
        { store: stEdit, sessionId: "conv-real-main" }
      );
      assert.equal(edRes.isError, false);
      const afterEdit = fs.readFileSync(lfFile, "utf8");
      assert.equal(afterEdit.startsWith("const a = 2;\n"), true, "majority-LF file must not convert LF lines to CRLF");
      assert.equal(stEdit.getFileRead("conv-real-main", lfFile), null, "apply_edits must invalidate cached file_read");
    } finally {
      stEdit.close();
    }

    // post-tool-use with apply_edits verify containing "0 failed" (string or MCP object) must invalidate, not unlock/drop snapshot
    const stPost = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    try {
      stPost.upsertSnapshot({ sessionId: "conv-real-main", absPath: lfFile, mtimeMs: 1, fileSize: 50, sha256: "abc", content: "const a = 1;\n", fullReadSeq: 1 });
    } finally {
      stPost.close();
    }
    runHookScript(
      "src/hooks/post-tool-use.mjs",
      {
        conversation_id: "conv-real-main",
        cwd: sb.workDir,
        tool_name: "apply_edits",
        tool_input: { edits: [{ path: lfFile }] },
        tool_response: { content: [{ type: "text", text: "edit mixed.js (1 change)\n\n--- Verify ---\n10 passed, 0 failed" }] }
      },
      sb.env
    );
    const stPostCheck = new StateStore({ dbPath: path.join(sb.dataDir, "pulse.db") });
    try {
      assert.ok(stPostCheck.getSnapshot("conv-real-main", lfFile), "verify '0 failed' must not clear snapshot");
    } finally {
      stPostCheck.close();
    }

    const lines45 = Array.from({ length: 45 }, (_, i) => `line-${i + 1}-${"x".repeat(70)}`).join("\n");
    const compacted45 = compactCliOutput(lines45, { rule: "git-log", maxBytes: 3200 });
    assert.equal(compacted45.compacted, true);
    assert.match(compacted45.text, /line-45-/);
  } finally {
    sb.cleanup();
  }
});
