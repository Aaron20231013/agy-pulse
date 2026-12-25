import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { terminateChildTree } from "../src/core/shell-exec.mjs";
import { APP_VERSION, APP_VERSION_LABEL } from "../src/core/version.mjs";
import { executeApplyEdits } from "../src/mcp/apply-edits.mjs";
import { matchTranscriptCallerForMcpCall, unwrapTranscriptArg } from "../src/mcp/attribution.mjs";
import { executeBatchSearch } from "../src/mcp/batch-search.mjs";
import { allocateSectionBudgets, resolveBatchMaxChars } from "../src/mcp/budget.mjs";
import { executeReadSlices } from "../src/mcp/read-slices.mjs";
import { executeRunChecks } from "../src/mcp/run-checks.mjs";
import { makeSandbox, readDiagLogs, REPO_ROOT, runHookScript, seedSummariesDb, withStore, writeFakeTranscript } from "./helpers.mjs";

test("MCP stdio server: initialize, flat schemas, parse error -32700, explicit isError, tools, and JSON-RPC batch", async () => {
  const sb = makeSandbox("agy-mcp-stdio-");
  let proc = null;
  try {
    const samplePath = path.join(sb.workDir, "demo.mjs");
    fs.writeFileSync(samplePath, "export function greet(name) {\n  return `hi ${name}`;\n}\n", "utf8");

    proc = spawn(process.execPath, [path.join(REPO_ROOT, "src/mcp/server.mjs")], {
      env: sb.env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    const pending = new Map();
    const untagged = [];
    let buf = "";
    proc.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const idx = buf.indexOf("\n");
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        } else {
          untagged.push(msg);
        }
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 30000);
        pending.set(id, (msg) => {
          clearTimeout(t);
          resolve(msg);
        });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    // Invalid JSON must return JSON-RPC -32700 Parse error
    proc.stdin.write("{invalid-json\n");

    const init = await rpc(1, "initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.result.serverInfo.name, "agy-pulse");
    assert.equal(init.result.serverInfo.version, APP_VERSION);
    assert.ok(untagged.some((m) => m.error?.code === -32700), "invalid JSON must emit -32700 Parse error");

    const list = await rpc(2, "tools/list");
    const names = list.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["apply_edits", "batch_search", "read_slices", "run_checks"]);

    for (const tool of list.result.tools) {
      const schema = tool.inputSchema;
      assert.equal(schema.type, "object");
      assert.equal("toolSummary" in (schema.properties || {}), false, `${tool.name} must not declare toolSummary`);
      const req = Array.isArray(schema.required) ? schema.required : [];
      assert.equal(req.includes("toolSummary"), false, `${tool.name}.required must not include toolSummary`);
      for (const [k, prop] of Object.entries(schema.properties || {})) {
        assert.ok(prop && Object.keys(prop).length > 0, `${tool.name}.properties.${k} must not be empty schema`);
        assert.equal("oneOf" in prop, false, `${tool.name}.properties.${k} must avoid oneOf`);
      }
    }

    const search = await rpc(3, "tools/call", {
      name: "batch_search",
      arguments: {
        cwd: sb.workDir,
        queries: [
          { type: "text", pattern: "greet" },
          { type: "text", pattern: "greet", path: "demo.mjs" },
          { type: "text", pattern: "greet", path: "does-not-exist" },
          { type: "git", pattern: "diff --output=/tmp/evil.txt" },
          { type: "git", pattern: "branch unauthorized-branch" }
        ]
      }
    });
    assert.equal(search.result.isError, false, "successful tool call must explicitly set isError: false");
    assert.match(search.result.content[0].text, /demo\.mjs/);
    assert.match(search.result.content[0].text, /path not found: does-not-exist/);
    assert.match(search.result.content[0].text, /Blocked mutating git flag/);
    assert.match(search.result.content[0].text, /Blocked mutating git branch/);

    const slice = await rpc(4, "tools/call", {
      name: "read_slices",
      arguments: { cwd: sb.workDir, outlines: ["demo.mjs"], lineRanges: ["demo.mjs:1-2"] }
    });
    assert.equal(slice.result.isError, false);
    assert.match(slice.result.content[0].text, /\[fn\] greet/);
    assert.match(slice.result.content[0].text, /1: export function greet/);

    const badEdit = await rpc(5, "tools/call", {
      name: "apply_edits",
      arguments: { cwd: sb.workDir, edits: [{ path: "demo.mjs", hunks: [{ target: "NON_EXISTENT", replacement: "x" }] }] }
    });
    assert.equal(badEdit.result.isError, true);

    const goodEdit = await rpc(6, "tools/call", {
      name: "apply_edits",
      arguments: {
        cwd: sb.workDir,
        edits: [
          { path: "demo.mjs", hunks: [{ target: "hi ${name}", replacement: "hello ${name}" }] },
          { path: "demo.mjs", hunks: [{ target: "export function greet", replacement: "export function greetUser" }] }
        ],
        verify: "node -e \"console.log('verify-ok')\""
      }
    });
    assert.equal(goodEdit.result.isError, false);
    assert.match(goodEdit.result.content[0].text, /verify-ok/);
    const updatedDemo = fs.readFileSync(samplePath, "utf8");
    assert.match(updatedDemo, /hello \$\{name\}/);
    assert.match(updatedDemo, /function greetUser/);

    const check = await rpc(7, "tools/call", {
      name: "run_checks",
      arguments: { cwd: sb.workDir, commands: [{ name: "c1", command: "node -e \"console.log('pong')\"" }] }
    });
    assert.equal(check.result.isError, false);
    assert.match(check.result.content[0].text, /\[PASS\] c1/);
    assert.match(check.result.content[0].text, /pong/);
    const logs = readDiagLogs(sb.dataDir).filter((e) => e.event === "tool_call");
    assert.ok(logs.some((e) => e.tool === "run_checks" && e.failedCount === 0 && e.timeoutCount === 0 && e.budgetBytes === 8800));
    assert.ok(logs.some((e) => e.failureStage === "validation" && e.writtenCount === 0));
    assert.ok(logs.some((e) => e.tool === "apply_edits" && e.writtenCount === 1 && e.verifyFailed === false));

    proc.stdin.end();
    await new Promise((r) => proc.on("close", r));
  } finally {
    if (proc && proc.exitCode === null) {
      terminateChildTree(proc, { sync: true });
      await new Promise((r) => {
        const t = setTimeout(r, 3000);
        proc.once("close", () => { clearTimeout(t); r(); });
      });
    }
    sb.cleanup();
  }
});

test("MCP batch_search: git per-subcommand flags, .env.example allowed, dash-digit dir .env blocked, and Node fallback globs", async () => {
  const sb = makeSandbox("agy-mcp-search-");
  try {
    const proj = path.join(sb.root, "search-proj");
    fs.mkdirSync(path.join(proj, "sub"), { recursive: true });
    fs.mkdirSync(path.join(proj, "app-12-cfg"), { recursive: true });
    fs.writeFileSync(path.join(proj, "root.js"), "export function alpha() { return 1; }\n", "utf8");
    fs.writeFileSync(path.join(proj, "sub", "nested.ts"), "export function beta() { return 2; }\n", "utf8");
    fs.writeFileSync(path.join(proj, ".env"), "SECRET_TOKEN=supersecretvalue123456\n", "utf8");
    fs.writeFileSync(path.join(proj, ".env.example"), "EXAMPLE_KEY=visible_placeholder_token\n", "utf8");
    fs.writeFileSync(path.join(proj, "secrets.yaml"), "header: true\napi_key: supersecret999\nfooter: true\n", "utf8");
    fs.writeFileSync(path.join(proj, "app-12-cfg", ".env"), "MARKER_DASH=1\nDASH_SECRET=should_never_leak_999\n", "utf8");

    const denyEnv = { ...sb.env, AGY_PULSE_SENSITIVE_FILE_GUARD: "deny" };

    // Real ripgrep path: blocks .env & secrets.yaml & app-12-cfg/.env context lines, allows .env.example
    const rgRes = await executeBatchSearch(
      {
        cwd: proj,
        queries: [
          { type: "git", pattern: "diff --no-index a b" },
          { type: "text", pattern: "SECRET_TOKEN" },
          { type: "text", pattern: "SECRET_TOKEN", path: ".env" },
          { type: "text", pattern: "visible_placeholder_token" },
          { type: "text", pattern: "header", contextLines: 1 },
          { type: "text", pattern: "MARKER_DASH", contextLines: 1 }
        ]
      },
      { env: denyEnv, dataDir: sb.dataDir }
    );
    assert.match(rgRes.text, /Blocked mutating git flag/);
    assert.doesNotMatch(rgRes.text, /supersecretvalue123456/);
    assert.match(rgRes.text, /blocked by sensitiveFileGuard/);
    assert.match(rgRes.text, /visible_placeholder_token/, ".env.example must remain searchable");
    assert.doesNotMatch(rgRes.text, /supersecret999/);
    assert.doesNotMatch(rgRes.text, /should_never_leak_999/, "app-12-cfg/.env context line must be filtered");

    // Per-subcommand git short flags: `git status -s` & `git log -s` allowed, `git branch -df` & `--set-upstream-to` blocked
    const gitRes = await executeBatchSearch(
      {
        cwd: REPO_ROOT,
        queries: [
          { type: "git", pattern: "status -s" },
          { type: "git", pattern: "log -s -n 1 --oneline" },
          { type: "git", pattern: "branch --set-upstream-to=origin/main" },
          { type: "git", pattern: "branch -df main" }
        ]
      },
      { env: denyEnv, dataDir: sb.dataDir }
    );
    assert.equal((gitRes.text.match(/Blocked mutating git flag/g) || []).length, 2);
    assert.match(gitRes.text, /### \[git status -s\]/);
    assert.match(gitRes.text, /### \[git log -s -n 1 --oneline\]/);

    // Pure Node fallback globs (**/* and {*.js,*.ts}) and safe regex
    const fb = await executeBatchSearch(
      {
        cwd: proj,
        queries: [
          { type: "glob", pattern: "**/*.js" },
          { type: "glob", pattern: "{*.js,*.ts}" },
          { type: "regex", pattern: "(?:export\\s+)?function\\s+\\w+" }
        ]
      },
      { rgBin: "", env: denyEnv, dataDir: sb.dataDir }
    );
    assert.match(fb.text, /root\.js/);
    assert.match(fb.text, /sub\/nested\.ts/);
    assert.match(fb.text, /export function alpha/);
    assert.doesNotMatch(fb.text, /Blocked unsafe\/complex regex/);
  } finally {
    sb.cleanup();
  }
});

test("MCP apply_edits, read_slices, run_checks head+tail capture, and workspace attribution", async () => {
  const sb = makeSandbox("agy-mcp-ops-");
  try {
    // 1. apply_edits CRLF preservation + CRLF hunk on pure-LF file + majority-LF preservation + store invalidation & failed unlock
    const crlfFile = path.join(sb.workDir, "crlf.txt");
    fs.writeFileSync(crlfFile, "line1\r\nline2\r\nline3\r\n", "utf8");
    const crlfRes = await executeApplyEdits(
      { cwd: sb.workDir, edits: [{ path: "crlf.txt", hunks: [{ target: "line1\nline2", replacement: "line1\nLINE2" }] }] },
      { env: sb.env, dataDir: sb.dataDir }
    );
    assert.equal(crlfRes.isError, false);
    assert.equal(fs.readFileSync(crlfFile, "utf8"), "line1\r\nLINE2\r\nline3\r\n");

    const pureLfFile = path.join(sb.workDir, "pure-lf.js");
    fs.writeFileSync(pureLfFile, "const x = 1;\nconst y = 2;\n", "utf8");
    const lfFromCrlf = await executeApplyEdits(
      { cwd: sb.workDir, edits: [{ path: "pure-lf.js", hunks: [{ target: "const x = 1;\r\nconst y = 2;", replacement: "const x = 10;\r\nconst y = 20;" }] }] },
      { env: sb.env, dataDir: sb.dataDir }
    );
    assert.equal(lfFromCrlf.isError, false);
    assert.equal(fs.readFileSync(pureLfFile, "utf8"), "const x = 10;\nconst y = 20;\n");

    const mixedFile = path.join(sb.workDir, "mixed.js");
    fs.writeFileSync(mixedFile, "const a = 1;\nconst b = 2;\r\nconst c = 3;\nconst d = 4;\n", "utf8");
    await withStore(sb.dataDir, async (st) => {
      st.upsertFileRead({ sessionId: "conv-edit", absPath: mixedFile, mtimeMs: 1, fileSize: 50, isFull: true, startLine: 1, endLine: 4, turnSeq: 1 });
      const edRes = await executeApplyEdits(
        { cwd: sb.workDir, edits: [{ path: mixedFile, hunks: [{ target: "const a = 1;", replacement: "const a = 2;" }] }] },
        { store: st, sessionId: "conv-edit", env: sb.env, dataDir: sb.dataDir }
      );
      assert.equal(edRes.isError, false);
      assert.equal(fs.readFileSync(mixedFile, "utf8").startsWith("const a = 2;\n"), true);
      assert.equal(st.getFileRead("conv-edit", mixedFile), null);

      // Failed edit unlocks cached snapshot
      st.upsertSnapshot({ sessionId: "conv-edit", absPath: mixedFile, mtimeMs: 2, fileSize: 50, sha256: "x", content: "old", fullReadSeq: 2 });
      const failRes = await executeApplyEdits(
        { cwd: sb.workDir, edits: [{ path: mixedFile, hunks: [{ target: "NO_SUCH_LINE", replacement: "z" }] }] },
        { store: st, sessionId: "conv-edit", env: sb.env, dataDir: sb.dataDir }
      );
      assert.equal(failRes.isError, true);
      assert.equal(st.getSnapshot("conv-edit", mixedFile), null);
    });

    // 2. read_slices warns & logs on sensitiveFileGuard=warn and skips outline_cache
    const envFile = path.join(sb.workDir, ".env.staging");
    fs.writeFileSync(envFile, "DB_PASS=ghp_abcdefghijklmnopqrstuvwxyz123456\n", "utf8");
    const sliceWarn = await executeReadSlices(
      { cwd: sb.workDir, lineRanges: [".env.staging:1-1"] },
      { env: { ...sb.env, AGY_PULSE_SENSITIVE_FILE_GUARD: "warn" }, dataDir: sb.dataDir }
    );
    assert.match(sliceWarn.text, /! Warning:/);
    assert.doesNotMatch(sliceWarn.text, /ghp_abcdef/);
    assert.ok(readDiagLogs(sb.dataDir).some((r) => r.event === "read_slices_sensitive_warn"));

    // 3. run_checks head+tail capture preserves tail summary past 2MB
    const bigOutRes = await executeRunChecks(
      {
        cwd: sb.workDir,
        commands: [
          {
            name: "big",
            command: "node -e \"console.log('HEAD_START'); const line = 'x'.repeat(75); for (let i=0;i<32000;i++) console.log(line); console.log('TAIL_END_MARKER');\"",
            timeoutSec: 90
          }
        ],
        outputMode: "compact"
      },
      { env: sb.env }
    );
    assert.match(bigOutRes.text, /\[PASS\] big/);
    assert.match(bigOutRes.text, /TAIL_END_MARKER/);
    assert.ok(bigOutRes.rawBytes > 2 * 1024 * 1024, "big output must exceed 2MB capture window");

    if (process.platform === "win32") {
      const tblRes = await executeRunChecks(
        { cwd: sb.workDir, commands: [{ name: "tbl", command: "Get-ChildItem | Select-Object Name" }], outputMode: "full" },
        { env: sb.env }
      );
      assert.match(tblRes.text, /\[PASS\] tbl/);
      assert.match(tblRes.text, /crlf\.txt/);
    }

    // 4. End-to-end JSON-RPC batch + nested cwd session attribution
    const base = Date.now() - 120_000;
    const monoRoot = path.join(sb.root, "mono");
    const monoPkg = path.join(monoRoot, "pkg-a");
    fs.mkdirSync(monoPkg, { recursive: true });
    fs.writeFileSync(path.join(monoPkg, "index.js"), "export const pkgA = true;\n", "utf8");

    writeFakeTranscript(sb.agyDir, "conv-mono-parent", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "root" }
    ]);
    writeFakeTranscript(sb.agyDir, "conv-mono-child", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base + 1000).toISOString(), content: "child" }
    ]);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-mono-parent", cwd: monoRoot }, sb.env);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-mono-child", cwd: monoPkg }, sb.env);
    withStore(sb.dataDir, (st) => st.setMeta("last_active_conv", "conv-mono-parent"));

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
      timeout: 30000,
      windowsHide: true
    });
    assert.equal(mcpBatch.status, 0);
    const outLines = mcpBatch.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(Array.isArray(outLines[0]));
    assert.equal(outLines[0][0].result.serverInfo.version, APP_VERSION);
    assert.equal(outLines[0][1].id, 11);

    const dirAttrLog = readDiagLogs(sb.dataDir).find((r) => r.comp === "mcp" && r.event === "tool_call" && r.tool === "batch_search");
    assert.ok(dirAttrLog);
    assert.equal(dirAttrLog.ver, APP_VERSION_LABEL);
    assert.equal(dirAttrLog.sessionId, "conv-mono-child");
    assert.equal(dirAttrLog.attribution, "cwd_match");

    // apply_edits propagates verify failure and all-failed bestEffort as isError: true
    const verifyFail = await executeApplyEdits(
      {
        cwd: sb.workDir,
        edits: [{ path: "verify-fail.txt", create: "hello\n", overwrite: true }],
        verify: "exit 1"
      },
      { env: sb.env }
    );
    assert.equal(verifyFail.isError, true);
    const bestEffortAllFail = await executeApplyEdits(
      {
        cwd: sb.workDir,
        bestEffort: true,
        edits: [{ path: "verify-fail.txt", hunks: [{ target: "MISSING_NEEDLE", replacement: "x" }] }]
      },
      { env: sb.env }
    );
    assert.equal(bestEffortAllFail.isError, true);
  } finally {
    sb.cleanup();
  }
});

test("MCP attribution: transcript_match resolves cross-repo & subagent callers, skips finished turns, and cwd_match honors transcript mtimeMs", async () => {
  const sb = makeSandbox("agy-mcp-attr-");
  try {
    assert.equal(unwrapTranscriptArg('"Inspect pay channel"'), "Inspect pay channel");
    assert.equal(unwrapTranscriptArg("Plain summary"), "Plain summary");
    assert.deepEqual(unwrapTranscriptArg('[{"command":"git status"}]'), [{ command: "git status" }]);
    assert.equal(unwrapTranscriptArg("[PASS] ok"), "[PASS] ok");

    const wsWork = path.join(sb.root, "knowledge-work");
    const wsOther = path.join(sb.root, "google-common");
    const siblingRepo = path.join(sb.root, "pay-channel");
    fs.mkdirSync(wsWork, { recursive: true });
    fs.mkdirSync(wsOther, { recursive: true });
    fs.mkdirSync(siblingRepo, { recursive: true });
    const siblingFile = path.join(siblingRepo, "ChannelService.java");
    fs.writeFileSync(siblingFile, `${Array.from({ length: 120 }, (_, i) => `// line ${i + 1} payment channel handler`).join("\n")}\n`, "utf8");

    const nowIso = new Date().toISOString();

    // 1. Cross-repo sibling call: conv-bg (knowledge-work) actively reads sibling pay-channel while conv-active (google-common) is last_active_conv
    writeFakeTranscript(sb.agyDir, "conv-bg-main", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "inspect pay-channel" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        tool_calls: [
          {
            name: "mcp_agy-pulse_pulse_read_slices",
            args: {
              cwd: JSON.stringify(siblingRepo),
              outlines: JSON.stringify(["ChannelService.java"]),
              toolSummary: JSON.stringify("Read pay channel handler")
            }
          }
        ]
      }
    ]);
    // Active preferred conversation already finished replying with plain text -> must NOT match
    writeFakeTranscript(sb.agyDir, "conv-active-other", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "upgrade service" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        tool_calls: [
          {
            name: "mcp_agy-pulse_pulse_read_slices",
            args: {
              cwd: JSON.stringify(siblingRepo),
              outlines: JSON.stringify(["ChannelService.java"]),
              toolSummary: JSON.stringify("Read pay channel handler")
            }
          }
        ]
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        content: "Finished replying."
      }
    ]);
    // 2. Brand-new subagent calling batch_search on siblingRepo (with truncated queries JSON in transcript, matched via toolSummary + cwd)
    writeFakeTranscript(sb.agyDir, "conv-sub-research", [
      { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: nowIso, content: "[Message] sender=conv-bg-main recipient=conv-sub-research" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-hydrogen-high",
        tool_calls: [
          {
            name: "mcp_agy-pulse_pulse_batch_search",
            args: {
              cwd: JSON.stringify(siblingRepo),
              queries: '[{"type":"text","pattern":"payment',
              toolSummary: JSON.stringify("Search payment channel handlers")
            }
          }
        ]
      }
    ]);
    // 3. Stale-meta workspace session whose transcript.jsonl was freshly modified (tests fixed getSessionTranscriptMtimeMs in cwd_match)
    const wsFreshTx = path.join(sb.root, "fresh-tx-repo");
    fs.mkdirSync(wsFreshTx, { recursive: true });
    fs.writeFileSync(path.join(wsFreshTx, "target.txt"), "hello world\n", "utf8");
    writeFakeTranscript(sb.agyDir, "conv-fresh-tx", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "work in fresh-tx-repo" }
    ]);

    seedSummariesDb(sb.agyDir, [
      { id: "conv-bg-main", title: "BG", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso },
      { id: "conv-active-other", title: "Other", status: "CASCADE_RUN_STATUS_IDLE", lastModifiedTime: nowIso }
      // Intentionally omit conv-sub-research from summaries DB to verify Tier-2 brain scan fallback
    ]);

    withStore(sb.dataDir, (st) => {
      st.rememberSessionWorkspace("conv-bg-main", wsWork);
      st.rememberSessionWorkspace("conv-active-other", wsOther);
      st.rememberSessionWorkspace("conv-fresh-tx", wsFreshTx);
      const staleTs = Date.now() - 10 * 60 * 1000;
      st.db.prepare("UPDATE meta SET updated_at_ms = ? WHERE key = ?").run(staleTs, "workspace:conv-fresh-tx");
      st.setMeta("last_active_conv", "conv-active-other");
      st.setMeta("last_active_user_at_ms", Date.now());
    });

    // Direct unit check on matchTranscriptCallerForMcpCall
    const directSub = matchTranscriptCallerForMcpCall(
      "batch_search",
      { cwd: siblingRepo, queries: [{ type: "text", pattern: "payment" }], toolSummary: "Search payment channel handlers" },
      { preferredSessionId: "conv-active-other", env: sb.env }
    );
    assert.equal(directSub?.sessionId, "conv-sub-research");
    assert.equal(directSub?.model, "gemini-4-hydrogen-high");

    // End-to-end stdio MCP calls verifying transcript_match (main + subagent) and cwd_match mtimeMs fallback
    const mcpCalls = spawnSync(process.execPath, [path.join(REPO_ROOT, "src/mcp/server.mjs")], {
      input:
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "read_slices",
            arguments: { cwd: siblingRepo, outlines: ["ChannelService.java"], toolSummary: "Read pay channel handler" }
          }
        })}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "batch_search",
            arguments: { cwd: siblingRepo, queries: [{ type: "text", pattern: "payment" }], toolSummary: "Search payment channel handlers" }
          }
        })}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "batch_search",
            arguments: { cwd: wsFreshTx, queries: [{ type: "text", pattern: "hello" }], toolSummary: "Unmatched summary fallback" }
          }
        })}\n`,
      encoding: "utf8",
      env: sb.env,
      timeout: 30000,
      windowsHide: true
    });
    assert.equal(mcpCalls.status, 0, mcpCalls.stderr);

    const logs = readDiagLogs(sb.dataDir).filter((r) => r.comp === "mcp" && r.event === "tool_call");
    assert.equal(logs.length, 3);
    const bySession = new Map(logs.map((r) => [r.sessionId, r]));
    assert.equal(bySession.get("conv-bg-main")?.attribution, "transcript_match");
    assert.equal(bySession.get("conv-sub-research")?.attribution, "transcript_match");
    assert.equal(bySession.get("conv-fresh-tx")?.attribution, "cwd_match");

    withStore(sb.dataDir, (st) => {
      const bgEv = st.getSessionSavingEvents("conv-bg-main");
      assert.equal(bgEv.length, 1);
      assert.equal(bgEv[0].model, "gemini-4-neon-high");
      assert.equal(st.getSessionSavingEvents("conv-active-other").length, 0);
      assert.equal(st.getSessionModel("conv-sub-research"), "gemini-4-hydrogen-high");
    });

    // Dual-root attribution: when antigravity-cli is fresher than antigravity IDE, an IDE caller still matches via transcript_match
    const dualHome = path.join(sb.root, "dual-home");
    const ideRoot = path.join(dualHome, ".gemini", "antigravity");
    const cliRoot = path.join(dualHome, ".gemini", "antigravity-cli");
    const dualEnv = { HOME: dualHome, USERPROFILE: dualHome };
    writeFakeTranscript(ideRoot, "conv-ide-caller", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "search dual" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        tool_calls: [
          {
            name: "mcp_agy-pulse_pulse_batch_search",
            args: {
              cwd: JSON.stringify(siblingRepo),
              toolSummary: JSON.stringify("Dual root IDE search")
            }
          }
        ]
      }
    ]);
    writeFakeTranscript(cliRoot, "conv-cli-idle", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "cli task" }
    ]);
    seedSummariesDb(ideRoot, [{ id: "conv-ide-caller", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso }]);
    seedSummariesDb(cliRoot, [{ id: "conv-cli-idle", status: "CASCADE_RUN_STATUS_IDLE", lastModifiedTime: nowIso }]);
    const futureTs = new Date(Date.now() + 20000);
    fs.utimesSync(path.join(cliRoot, "conversation_summaries.db"), futureTs, futureTs);

    const dualMatch = matchTranscriptCallerForMcpCall(
      "batch_search",
      { cwd: siblingRepo, toolSummary: "Dual root IDE search" },
      { env: dualEnv }
    );
    assert.equal(dualMatch?.sessionId, "conv-ide-caller");
  } finally {
    sb.cleanup();
  }
});

test("MCP water-filling budgets prevent trailing starvation and realistic savings baseline caps huge files", async () => {
  const sb = makeSandbox("agy-mcp-budget-");
  try {
    // 1. resolveBatchMaxChars & allocateSectionBudgets unit checks
    assert.equal(resolveBatchMaxChars(undefined, 1), 8800);
    assert.equal(resolveBatchMaxChars(undefined, 2), 10000);
    assert.equal(resolveBatchMaxChars(undefined, 6), 10000);
    assert.equal(resolveBatchMaxChars(99999, 1), 16000);
    assert.equal(resolveBatchMaxChars(100, 1), 512);

    // 1a. read_slices stays under the host budget unless the caller opts in
    const medSliceFile = path.join(sb.workDir, "medium-slice.mjs");
    fs.writeFileSync(medSliceFile, Array.from({ length: 145 }, (_, i) => `export const item_${i} = "${"v".repeat(42)}";`).join("\n"), "utf8");
    const medSliceRes = await executeReadSlices({ cwd: sb.workDir, lineRanges: ["medium-slice.mjs:1-145"] }, { env: sb.env });
    assert.equal(medSliceRes.truncated, true);
    assert.ok(medSliceRes.returnedBytes > 9000 && medSliceRes.returnedBytes <= 9800);
    assert.equal(medSliceRes.budgetBytes, 9800);
    assert.match(medSliceRes.text.split("\n")[1], /resume at L\d+/);
    const expanded = await executeReadSlices({ cwd: sb.workDir, lineRanges: ["medium-slice.mjs:1-145"], maxChars: 16000 }, { env: sb.env });
    assert.equal(expanded.truncated, false);
    assert.ok(expanded.returnedBytes > 10000 && expanded.returnedBytes <= 16000);

    const wf = allocateSectionBudgets(
      [
        { headerBytes: 20, bodyBytes: 200 },
        { headerBytes: 20, bodyBytes: 300 },
        { headerBytes: 20, bodyBytes: 15000 }
      ],
      4000,
      { separatorBytes: 2 }
    );
    assert.deepEqual(wf, [200, 300, 3436]);
    // Empty sections must not dilute tiny remaining budgets
    const wfEmpty = allocateSectionBudgets(
      [
        { headerBytes: 10, bodyBytes: 0 },
        { headerBytes: 10, bodyBytes: 0 },
        { headerBytes: 10, bodyBytes: 100 }
      ],
      36,
      { separatorBytes: 2 }
    );
    assert.deepEqual(wfEmpty, [0, 0, 2]);

    // 1b. run_checks compact mode strips ANSI escape codes even on short unclipped output
    const ansiCmd = "node -e \"console.log('\\x1b[32mANSI_OK\\x1b[0m')\"";
    const ansiCompact = await executeRunChecks(
      { cwd: sb.workDir, outputMode: "compact", commands: [{ name: "ansi", command: ansiCmd }] },
      { env: sb.env }
    );
    assert.match(ansiCompact.text, /ANSI_OK/);
    assert.ok(!ansiCompact.text.includes("\x1b["), "compact mode must strip ANSI codes on short outputs");
    const ansiFull = await executeRunChecks(
      { cwd: sb.workDir, outputMode: "full", commands: [{ name: "ansi", command: ansiCmd }] },
      { env: sb.env }
    );
    assert.ok(ansiFull.text.includes("\x1b[32m"), "full mode must preserve raw ANSI codes");

    // 2. run_checks outputMode=full and compact must NOT starve trailing commands when cmd1 floods output
    const bigFloodCmd = "node -e \"console.log('A'.repeat(24000))\"";
    const tinyAliveCmd = "node -e \"console.log('SECOND_CMD_ALIVE_MARKER')\"";
    for (const mode of ["full", "compact"]) {
      const res = await executeRunChecks(
        {
          cwd: sb.workDir,
          outputMode: mode,
          maxChars: 6000,
          commands: [
            { name: "flood", command: bigFloodCmd },
            { name: "alive", command: tinyAliveCmd }
          ]
        },
        { env: sb.env }
      );
      assert.match(res.text, /^Checks — 2 passed, 0 failed, 0 timed out/);
      assert.match(res.text, /\[PASS\] alive/);
      assert.match(res.text, /SECOND_CMD_ALIVE_MARKER/);
      assert.ok(Buffer.byteLength(res.text, "utf8") <= 6000, `mode=${mode} must stay within maxChars`);
      assert.equal(res.truncated, true);
    }

    // Single huge command rawBytes stays true, while savingsRawBytes caps at 64 KiB baseline
    const cappedCmdRes = await executeRunChecks(
      {
        cwd: sb.workDir,
        outputMode: "compact",
        commands: [{ name: "huge", command: "node -e \"console.log('Z'.repeat(120000))\"" }]
      },
      { env: sb.env }
    );
    assert.ok(cappedCmdRes.rawBytes >= 120000);
    assert.equal(cappedCmdRes.savingsRawBytes, 65536);

    // 3. read_slices: fair budget keeps trailing slice intact + shows exact truncation line coordinate
    const bigSqlPath = path.join(sb.workDir, "big-schema.sql");
    const sqlLines = Array.from({ length: 1800 }, (_, i) => `CREATE TABLE t_order_${String(i).padStart(4, "0")} (id BIGINT PRIMARY KEY, payload VARCHAR(255) DEFAULT '${"x".repeat(32)}');`);
    fs.writeFileSync(bigSqlPath, `${sqlLines.join("\n")}\n`, "utf8");
    const shortJavaPath = path.join(sb.workDir, "ShortService.java");
    fs.writeFileSync(shortJavaPath, "public class ShortService {\n  String marker = \"SECOND_SLICE_ALIVE\";\n}\n", "utf8");

    const fairSlice = await executeReadSlices(
      {
        cwd: sb.workDir,
        maxChars: 5000,
        lineRanges: ["big-schema.sql:1-300", "ShortService.java:1-3"]
      },
      { env: sb.env, dataDir: sb.dataDir }
    );
    assert.match(fairSlice.text, /SECOND_SLICE_ALIVE/);
    assert.match(fairSlice.text, /truncated at L\d+\/1800, \d+ lines omitted/);
    assert.ok(Buffer.byteLength(fairSlice.text, "utf8") <= 5000);
    assert.equal(fairSlice.truncated, true);

    // 4. batch_search: flooding first query must NOT starve second query
    const bigLog = path.join(sb.workDir, "flood.txt");
    fs.writeFileSync(bigLog, `${Array.from({ length: 200 }, (_, i) => `FLOOD_TOKEN_${i} ${"y".repeat(90)}`).join("\n")}\n`, "utf8");
    const needleFile = path.join(sb.workDir, "needle.txt");
    fs.writeFileSync(needleFile, "UNIQUE_SECOND_QUERY_HIT=1\n", "utf8");

    const fairSearch = await executeBatchSearch(
      {
        cwd: sb.workDir,
        maxChars: 4000,
        queries: [
          { type: "text", pattern: "FLOOD_TOKEN", maxResults: 200 },
          { type: "text", pattern: "UNIQUE_SECOND_QUERY_HIT" }
        ]
      },
      { env: sb.env, dataDir: sb.dataDir }
    );
    assert.match(fairSearch.text, /UNIQUE_SECOND_QUERY_HIT=1/);
    assert.ok(Buffer.byteLength(fairSearch.text, "utf8") <= 4000);
    assert.equal(fairSearch.truncated, true);

    // 5. End-to-end stdio MCP: explicit lineRanges on 180KB SQL file must NOT inflate savings_events;
    //    outlines caps raw_bytes at 46080 (45 KiB), and follow-up slice deducts from that outline saving.
    withStore(sb.dataDir, (st) => st.setMeta("last_active_conv", "conv-sql-check"));
    const runMcp = (rpcObj) =>
      spawnSync(process.execPath, [path.join(REPO_ROOT, "src/mcp/server.mjs")], {
        input: `${JSON.stringify(rpcObj)}\n`,
        encoding: "utf8",
        env: sb.env,
        timeout: 20000,
        windowsHide: true
      });

    // Step A: explicit small slice on big-schema.sql -> 0 phantom savings
    const rSliceOnly = runMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "read_slices", arguments: { cwd: sb.workDir, lineRanges: ["big-schema.sql:10-20"] } }
    });
    assert.equal(rSliceOnly.status, 0, rSliceOnly.stderr);
    withStore(sb.dataDir, (st) => {
      assert.equal(st.getSessionSavingEvents("conv-sql-check").length, 0, "explicit unclipped lineRanges must not claim whole-file savings");
    });

    // Step B: outline on big-schema.sql -> raw_bytes capped at 46080 (45 KiB), not ~180 KB
    const rOutline = runMcp({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "read_slices", arguments: { cwd: sb.workDir, outlines: ["big-schema.sql"] } }
    });
    assert.equal(rOutline.status, 0, rOutline.stderr);
    let savedAfterOutline = 0;
    withStore(sb.dataDir, (st) => {
      const row = st.db.prepare("SELECT raw_bytes, returned_bytes, saved_bytes FROM savings_events WHERE session_id = 'conv-sql-check'").get();
      assert.ok(row, "outline must record a saving row");
      assert.equal(row.raw_bytes, 46080, "outline baseline must cap at built-in read_file 45 KiB max");
      assert.ok(row.saved_bytes > 0);
      savedAfterOutline = row.saved_bytes;
    });

    // Step C: follow-up explicit slice deducts from the prior outline saving instead of adding a new row
    const rFollowUp = runMcp({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "read_slices", arguments: { cwd: sb.workDir, lineRanges: ["big-schema.sql:10-20"] } }
    });
    assert.equal(rFollowUp.status, 0, rFollowUp.stderr);
    withStore(sb.dataDir, (st) => {
      const rows = st.db.prepare("SELECT raw_bytes, returned_bytes, saved_bytes FROM savings_events WHERE session_id = 'conv-sql-check'").all();
      assert.equal(rows.length, 1);
      assert.ok(rows[0].saved_bytes < savedAfterOutline, "follow-up slice must deduct from prior outline saving");
    });

    // Step D: explicit huge clipped slice on a fresh session still caps raw_bytes at 46080 (45 KiB)
    withStore(sb.dataDir, (st) => st.setMeta("last_active_conv", "conv-sql-clipped-slice"));
    const rHugeSlice = runMcp({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "read_slices", arguments: { cwd: sb.workDir, maxChars: 2000, lineRanges: ["big-schema.sql:1-1800"] } }
    });
    assert.equal(rHugeSlice.status, 0, rHugeSlice.stderr);
    withStore(sb.dataDir, (st) => {
      const row = st.db.prepare("SELECT raw_bytes, returned_bytes, saved_bytes FROM savings_events WHERE session_id = 'conv-sql-clipped-slice'").get();
      assert.ok(row, "clipped explicit slice should record a saving row");
      assert.equal(row.raw_bytes, 46080, "clipped explicit slice baseline must cap at 45 KiB");
      assert.ok(row.saved_bytes > 0 && row.saved_bytes < 46080);
    });
  } finally {
    sb.cleanup();
  }
});

test("MCP attribution: truncated apply_edits matches concurrent callers without toolSummary and rejects mismatches", () => {
  const sb = makeSandbox("agy-mcp-trunc-attr-");
  try {
    const sharedRepo = path.join(sb.root, "shared-repo");
    fs.mkdirSync(sharedRepo, { recursive: true });
    const nowIso = new Date().toISOString();

    const longReplacementA = 'def add_comment_to_paragraph(\n    doc_root, c_root, "anchor\\u4e2d文"\n):\n    return doc_root\n' + "x".repeat(2000);
    const serializedA = JSON.stringify([
      {
        hunks: [{ replacement: longReplacementA, target: "def add_comment_to_paragraph(): pass" }],
        path: "scripts/edit_docx.py"
      }
    ]);
    // Truncate right inside the escaped \u4e2d sequence (no "path" survives in prefix)
    const cutIdxA = serializedA.indexOf("4e2d") + 2;
    const truncatedEditsA = `${serializedA.slice(0, cutIdxA)}\n<truncated 4180 bytes>`;

    const deleteTargetB = "LEGACY_BLOCK_START\nline_one = 1\nline_two = 2\n" + "y".repeat(2000);
    const serializedB = JSON.stringify([
      {
        hunks: [{ replacement: "", target: deleteTargetB }],
        path: "scripts/cleanup.py"
      }
    ]);
    const truncatedEditsB = `${serializedB.slice(0, 96)}\n<truncated 1950 bytes>`;

    const createBodyC = "# Release Notes 2026-12-10\n\n- Added fair water-filling budgets\n" + "z".repeat(1500);
    const serializedC = JSON.stringify([{ create: createBodyC, overwrite: true, path: "docs/release.md" }]);
    const truncatedEditsC = `${serializedC.slice(0, 72)}\n<truncated 1500 bytes>`;

    writeFakeTranscript(sb.agyDir, "conv-edit-a", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "edit docx" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        tool_calls: [
          {
            name: "mcp_agy-pulse_pulse_apply_edits",
            args: { cwd: JSON.stringify(sharedRepo), edits: truncatedEditsA, toolSummary: JSON.stringify("Edit docx script") }
          }
        ]
      }
    ]);
    writeFakeTranscript(sb.agyDir, "conv-edit-b", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "remove legacy" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        tool_calls: [
          {
            name: "mcp_agy-pulse_pulse_apply_edits",
            args: { cwd: JSON.stringify(sharedRepo), edits: truncatedEditsB, toolSummary: JSON.stringify("Delete legacy block") }
          }
        ]
      }
    ]);
    writeFakeTranscript(sb.agyDir, "conv-edit-c", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "create release notes" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-hydrogen-high",
        tool_calls: [
          {
            name: "mcp_agy-pulse_pulse_apply_edits",
            args: { cwd: JSON.stringify(sharedRepo), edits: truncatedEditsC, toolSummary: JSON.stringify("Create release notes") }
          }
        ]
      }
    ]);
    seedSummariesDb(sb.agyDir, [
      { id: "conv-edit-a", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso },
      { id: "conv-edit-b", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso },
      { id: "conv-edit-c", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso }
    ]);

    // Real Antigravity MCP tools/call strips toolSummary; matching must rely on cwd + truncated edits content
    const hitA = matchTranscriptCallerForMcpCall(
      "apply_edits",
      {
        cwd: sharedRepo,
        edits: [{ path: "scripts/edit_docx.py", hunks: [{ target: "def add_comment_to_paragraph(): pass", replacement: longReplacementA }] }]
      },
      { preferredSessionId: "conv-edit-b", env: sb.env }
    );
    assert.equal(hitA?.sessionId, "conv-edit-a");

    const hitB = matchTranscriptCallerForMcpCall(
      "apply_edits",
      {
        cwd: sharedRepo,
        edits: [{ path: "scripts/cleanup.py", hunks: [{ target: deleteTargetB, replacement: "" }] }]
      },
      { preferredSessionId: "conv-edit-a", env: sb.env }
    );
    assert.equal(hitB?.sessionId, "conv-edit-b");

    const hitC = matchTranscriptCallerForMcpCall(
      "apply_edits",
      {
        cwd: sharedRepo,
        edits: [{ path: "docs/release.md", create: createBodyC, overwrite: true }]
      },
      { preferredSessionId: "conv-edit-a", env: sb.env }
    );
    assert.equal(hitC?.sessionId, "conv-edit-c");
    assert.equal(hitC?.model, "gemini-4-hydrogen-high");

    // Unrelated edit in the same repo must NOT cross-attribute to A/B/C
    const miss = matchTranscriptCallerForMcpCall(
      "apply_edits",
      {
        cwd: sharedRepo,
        edits: [{ path: "scripts/other.py", hunks: [{ target: "foo = 1", replacement: "bar = 2" }] }]
      },
      { preferredSessionId: "conv-edit-a", env: sb.env }
    );
    assert.equal(miss, null);

    // Byte-truncated UTF-8 trailing replacement char (\uFFFD) must still match,
    // while empty replacement ("") + tiny common target prefix (<8 chars) must NOT cross-attribute.
    const zhContent = "说明：支持中文截断匹配和边界保护功能" + "甲".repeat(400);
    const zhEditsRaw = `${JSON.stringify([{ hunks: [{ replacement: zhContent, target: "old" }], path: "docs/zh.md" }]).slice(0, 44)}\uFFFD\n<truncated 1200 bytes>`;
    const shortDelRaw = `${JSON.stringify([{ hunks: [{ replacement: "", target: "import foo_from_session_d" }], path: "src/d.mjs" }]).slice(0, 46)}\n<truncated 300 bytes>`;
    // Truncation inside a CJK path: the partial char (\uFFFD) must be dropped so the prefix still matches
    const zhPath = "docs/中文目录/说明文件.md";
    const zhPathRaw = `${JSON.stringify([{ path: zhPath, hunks: [{ target: "旧内容", replacement: "新内容" }] }]).slice(0, 17)}\uFFFD\n<truncated 200 bytes>`;
    writeFakeTranscript(sb.agyDir, "conv-edit-zh", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "edit zh doc" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "mcp_agy-pulse_pulse_apply_edits", args: { cwd: JSON.stringify(sharedRepo), edits: zhEditsRaw } }]
      }
    ]);
    writeFakeTranscript(sb.agyDir, "conv-edit-short-del", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "delete import" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "mcp_agy-pulse_pulse_apply_edits", args: { cwd: JSON.stringify(sharedRepo), edits: shortDelRaw } }]
      }
    ]);
    writeFakeTranscript(sb.agyDir, "conv-edit-zh-path", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "edit zh path" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "mcp_agy-pulse_pulse_apply_edits", args: { cwd: JSON.stringify(sharedRepo), edits: zhPathRaw } }]
      }
    ]);
    seedSummariesDb(sb.agyDir, [
      { id: "conv-edit-a", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso },
      { id: "conv-edit-b", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso },
      { id: "conv-edit-c", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso },
      { id: "conv-edit-zh", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso },
      { id: "conv-edit-short-del", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso },
      { id: "conv-edit-zh-path", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso }
    ]);

    const hitZh = matchTranscriptCallerForMcpCall(
      "apply_edits",
      {
        cwd: sharedRepo,
        edits: [{ path: "docs/zh.md", hunks: [{ target: "old", replacement: zhContent }] }]
      },
      { preferredSessionId: "conv-edit-a", env: sb.env }
    );
    assert.equal(hitZh?.sessionId, "conv-edit-zh");

    const missShortDel = matchTranscriptCallerForMcpCall(
      "apply_edits",
      {
        cwd: sharedRepo,
        edits: [{ path: "src/unrelated.mjs", hunks: [{ target: "import something_else", replacement: "" }] }]
      },
      { preferredSessionId: "conv-edit-a", env: sb.env }
    );
    assert.equal(missShortDel, null);

    const hitZhPath = matchTranscriptCallerForMcpCall(
      "apply_edits",
      {
        cwd: sharedRepo,
        edits: [{ path: zhPath, hunks: [{ target: "旧内容", replacement: "新内容" }] }]
      },
      { preferredSessionId: "conv-edit-a", env: sb.env }
    );
    assert.equal(hitZhPath?.sessionId, "conv-edit-zh-path");

    // Truncated read_slices with lineRanges and outlines arrays
    const truncRanges = `${JSON.stringify(["src/core/cache-analyzer.mjs:100-180", "src/cli/report.mjs:1-80"]).slice(0, 28)}\n<truncated 120 bytes>`;
    const truncOutlines = `${JSON.stringify(["src/mcp/attribution.mjs", "src/core/state-db.mjs"]).slice(0, 20)}\n<truncated 80 bytes>`;
    writeFakeTranscript(sb.agyDir, "conv-slice-ranges", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "read ranges" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "mcp_agy-pulse_pulse_read_slices", args: { cwd: JSON.stringify(sharedRepo), lineRanges: truncRanges } }]
      }
    ]);
    writeFakeTranscript(sb.agyDir, "conv-slice-outlines", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "read outlines" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "mcp_agy-pulse_pulse_read_slices", args: { cwd: JSON.stringify(sharedRepo), outlines: truncOutlines } }]
      }
    ]);
    seedSummariesDb(sb.agyDir, [
      { id: "conv-slice-ranges", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso },
      { id: "conv-slice-outlines", status: "CASCADE_RUN_STATUS_RUNNING", lastModifiedTime: nowIso }
    ]);

    const hitRanges = matchTranscriptCallerForMcpCall(
      "read_slices",
      { cwd: sharedRepo, lineRanges: ["src/core/cache-analyzer.mjs:100-180", "src/cli/report.mjs:1-80"] },
      { preferredSessionId: "conv-slice-outlines", env: sb.env }
    );
    assert.equal(hitRanges?.sessionId, "conv-slice-ranges");

    const hitOutlines = matchTranscriptCallerForMcpCall(
      "read_slices",
      { cwd: sharedRepo, outlines: ["src/mcp/attribution.mjs", "src/core/state-db.mjs"] },
      { preferredSessionId: "conv-slice-ranges", env: sb.env }
    );
    assert.equal(hitOutlines?.sessionId, "conv-slice-outlines");

    const missRanges = matchTranscriptCallerForMcpCall(
      "read_slices",
      { cwd: sharedRepo, lineRanges: ["src/other/file.mjs:1-20"] },
      { preferredSessionId: "conv-slice-ranges", env: sb.env }
    );
    assert.equal(missRanges, null);
  } finally {
    sb.cleanup();
  }
});


test("apply_edits rejects malformed/ambiguous hunks and preserves mixed line endings", async () => {
  const sb = makeSandbox("agy-edit-safety-");
  try {
    const file = path.join(sb.workDir, "mixed.txt");
    const original = "aaa\r\nb\r\nc\nd\r\n";
    fs.writeFileSync(file, original);
    const edit = (hunk) => executeApplyEdits(
      { cwd: sb.workDir, edits: [{ path: file, hunks: [hunk] }] }, { env: sb.env }
    );
    for (const bad of [{ target: "b" }, { target: "b", replacement: null }, { target: "aa", replacement: "X" }]) {
      const res = await edit(bad);
      assert.equal(res.isError, true);
      assert.equal(res.writtenCount, 0);
      assert.equal(fs.readFileSync(file, "utf8"), original);
    }
    assert.equal((await edit({ target: "b\nc", replacement: "B\nC" })).writtenCount, 1);
    assert.equal(fs.readFileSync(file, "utf8"), "aaa\r\nB\r\nC\nd\r\n");
    assert.equal((await edit({ target: "a", replacement: "", replaceAll: true })).isError, false);
    assert.equal(fs.readFileSync(file, "utf8"), "\r\nB\r\nC\nd\r\n");
    const verified = await executeApplyEdits({
      cwd: sb.workDir, edits: [{ path: "new.txt", create: "new" }],
      verify: "node -e \"console.log('x'.repeat(100000))\""
    }, { env: sb.env });
    assert.equal(verified.savingsRawBytes, 65536);
    assert.equal(verified.truncated, true);
  } finally {
    sb.cleanup();
  }
});

test("PowerShell preserves UTF-8, cmdlet errors, exit codes and successful native stderr", { skip: process.platform !== "win32" }, async () => {
  const sb = makeSandbox("agy-powershell-");
  try {
    const missing = "Get-Item -LiteralPath .\\no-such-file.txt";
    const commands = ["Write-Output '中文'", "Write-Error 'probe'", missing, "exit 7", "node -e \"console.error(123)\""];
    const r = await executeRunChecks({ cwd: sb.workDir, commands: commands.map((command, i) => ({ name: "p" + i, command })) }, { env: sb.env });
    assert.equal(r.failedCount, 3);
    assert.match(r.text, /^Checks — 2 passed, 3 failed, 0 timed out/);
    assert.equal(r.timeoutCount, 0);
    assert.match(r.text, /中文/);
    assert.match(r.text, /FAIL\(7\)\] p3/);
    assert.match(r.text, /PASS\] p4/);
    const verify = await executeApplyEdits({ cwd: sb.workDir, edits: [{ path: "ok.txt", create: "ok" }], verify: missing }, { env: sb.env });
    assert.equal(verify.isError, true);
    assert.equal(verify.writtenCount, 1);
    assert.equal(verify.failureStage, "verify");
    assert.match(verify.text, /remain on disk/);
    assert.equal(fs.readFileSync(path.join(sb.workDir, "ok.txt"), "utf8"), "ok");
  } finally {
    sb.cleanup();
  }
});

test("read_slices identifies an oversized first line without a fictitious L0", async () => {
  const sb = makeSandbox("agy-long-first-");
  try {
    const lines = Array.from({ length: 10 }, (_, i) => i === 4 ? "汉".repeat(1000) : "short");
    fs.writeFileSync(path.join(sb.workDir, "wide.txt"), lines.join("\n"));
    const result = await executeReadSlices({ cwd: sb.workDir, maxChars: 512, lineRanges: ["wide.txt:5-10"] }, { env: sb.env });
    assert.equal(result.truncated, true);
    assert.match(result.text, /partial L5\/10, first requested line exceeds budget/);
    assert.match(result.text, /maxChars.*ByteOffset/);
    assert.doesNotMatch(result.text, /\bL0\b|resume at L5|\uFFFD/);
    assert.ok(Buffer.byteLength(result.text) <= 512);
  } finally {
    sb.cleanup();
  }
});

test("apply_edits uses each matching line's EOL and inherits the preceding EOL on a final unterminated line", async () => {
  const sb = makeSandbox("agy-local-eol-");
  try {
    const file = path.join(sb.workDir, "mixed.txt");
    for (const [original, expected] of [
      ["first\r\nx\nlast\n", "first\r\na\nb\nlast\n"],
      ["first\nx\r\nlast\r\n", "first\na\r\nb\r\nlast\r\n"],
      ["first\nsecond\r\nx", "first\nsecond\r\na\r\nb"],
      ["x\r\nx\nx\r\nx", "a\r\nb\r\na\nb\na\r\nb\r\na\r\nb"],
      ["x", "a\nb"]
    ]) {
      fs.writeFileSync(file, original);
      const result = await executeApplyEdits({
        cwd: sb.workDir, edits: [{ path: file, hunks: [{ target: "x", replacement: "a\nb", replaceAll: true }] }]
      }, { env: sb.env });
      assert.equal(result.isError, false);
      assert.equal(fs.readFileSync(file, "utf8"), expected);
    }
  } finally {
    sb.cleanup();
  }
});
