import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { isIdleSystemNotice } from "../src/core/transcript-state.mjs";
import { makeSandbox, readDiagLogs, runHookScript, withStore, writeFakeTranscript } from "./helpers.mjs";

test("hooks: session-start, dedup, failed-edit unlock, diff-read redaction, pagination, head-cap, and 400-line guard", () => {
  const sb = makeSandbox("agy-hooks-read-");
  try {
    fs.writeFileSync(path.join(sb.workDir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "echo ok" } }));
    const sess = runHookScript("src/hooks/session-start.mjs", { conversation_id: "conv-A", cwd: sb.workDir }, sb.env);
    assert.match(sess.systemMessage, /\[agy-pulse scripts\] test/);

    // Subagent SessionStart fast-path skips snapshot & DB pollution
    const subSess = runHookScript(
      "src/hooks/session-start.mjs",
      { conversation_id: "conv-sub-fast", common: { isSubagent: true }, cwd: sb.workDir },
      sb.env
    );
    assert.equal(subSess.systemMessage, undefined);

    // Native toolCall payload returns explicit decision:"allow"
    const nativeAllow = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-A", cwd: sb.workDir }, toolCall: { name: "run_command", args: { CommandLine: "echo hi" } } },
      sb.env
    );
    assert.equal(nativeAllow.decision, "allow");

    // 1. Read -> dedup -> failed-edit unlock -> diff-read (with secret redaction)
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

    linesA[50] = 'export const item50 = "UPDATED_VALUE ghp_abcdefghijklmnopqrstuvwxyz123456";';
    fs.writeFileSync(fileA, `${linesA.join("\n")}\n`, "utf8");
    const r4 = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: fileA } },
      sb.env
    );
    assert.equal(r4.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(r4.hookSpecificOutput.permissionDecisionReason, /Compact diff/);
    assert.match(r4.hookSpecificOutput.permissionDecisionReason, /UPDATED_VALUE/);
    assert.doesNotMatch(r4.hookSpecificOutput.permissionDecisionReason, /ghp_abcdef/);
    assert.match(r4.hookSpecificOutput.permissionDecisionReason, /\[REDACTED\]/);

    // Sensitive file read under warn mode must NEVER be persisted into file_snapshots
    const envWarn = { ...sb.env, AGY_PULSE_SENSITIVE_FILE_GUARD: "warn" };
    const sensFile = path.join(sb.workDir, ".env.local");
    fs.writeFileSync(sensFile, `API_KEY=ghp_abcdefghijklmnopqrstuvwxyz123456\n${"PAD=1234567890\n".repeat(400)}`, "utf8");
    const rSens = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: sensFile } },
      envWarn
    );
    assert.equal(rSens.hookSpecificOutput?.permissionDecision, undefined);
    withStore(sb.dataDir, (st) => {
      assert.equal(st.getSnapshot("conv-A", sensFile), null, "sensitive file must never be stored in file_snapshots");
    });

    // 2. Pagination safety (<24KB, >800 lines)
    const longShortFile = path.join(sb.workDir, "long-short.txt");
    fs.writeFileSync(longShortFile, Array.from({ length: 900 }, (_, i) => `l${i}`).join("\n"), "utf8");
    for (const input of [
      { Path: longShortFile },
      { Path: longShortFile, StartLine: 801, EndLine: 850 },
      { Path: longShortFile, ByteOffset: 4096 }
    ]) {
      const out = runHookScript(
        "src/hooks/pre-tool-use.mjs",
        { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: input },
        sb.env
      );
      assert.equal(out.hookSpecificOutput?.permissionDecision, undefined);
    }

    // 3. read_head_cap measured head bytes + 2nd un-ranged read hits dedup
    const shortLineFile = path.join(sb.workDir, "medium-short-lines.js");
    fs.writeFileSync(shortLineFile, `${Array.from({ length: 1200 }, (_, i) => `const v${i} = ${i}; // short`).join("\n")}\n`);
    const capOut = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-head-cap", cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: shortLineFile } } },
      sb.env
    );
    assert.equal(capOut.overwrite.EndLine, 250);
    const cap2 = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-head-cap", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: shortLineFile } },
      sb.env
    );
    assert.equal(cap2.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(cap2.hookSpecificOutput?.permissionDecisionReason || "", /Read dedup/);

    // 4. Large file blind read + >400-line explicit range guard
    const hugeVue = path.join(sb.workDir, "BigView.vue");
    fs.writeFileSync(hugeVue, `<script setup>\nexport function hugeEntry() {}\n${"const x = 'padding_text_line';\n".repeat(2000)}</script>\n`, "utf8");
    const overRange = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: hugeVue, StartLine: 1, EndLine: 680 } },
      sb.env
    );
    assert.equal(overRange.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(overRange.hookSpecificOutput.permissionDecisionReason, /680 lines > 400-line limit/);
    assert.match(overRange.hookSpecificOutput.permissionDecisionReason, /<= 400 lines/);

    const blindLarge = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-A", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: hugeVue } },
      sb.env
    );
    assert.equal(blindLarge.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(blindLarge.hookSpecificOutput.permissionDecisionReason, /hugeEntry/);
    assert.match(blindLarge.hookSpecificOutput.permissionDecisionReason, /<= 400 lines/);

    // Verify diag logs recorded accurately
    const logs = readDiagLogs(sb.dataDir);
    const capLog = logs.find((l) => l.event === "pre_tool_action" && l.kind === "read_head_cap");
    assert.ok(capLog && capLog.returnedBytes > 0 && capLog.returnedBytes < 10000);
    assert.ok(logs.some((l) => l.event === "pre_tool_action" && l.kind === "read_guard_large"));
  } finally {
    sb.cleanup();
  }
});

test("hooks: multi-session anti-hijack, subagent recovery, idle wake-up guard, and post-tool-use filename safety", () => {
  const sb = makeSandbox("agy-hooks-session-");
  try {
    const now = Date.now();
    writeFakeTranscript(sb.agyDir, "conv-A", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(now - 5000).toISOString(), content: "hi" }
    ]);
    writeFakeTranscript(sb.agyDir, "conv-B", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(now - 60000).toISOString(), content: "older" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(now - 1000).toISOString(), input_tokens: 1000, cache_read_tokens: 9000 }
    ]);
    assert.equal(runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-A", cwd: sb.workDir }, sb.env).decision, "allow");
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-B", cwd: sb.workDir }, sb.env);
    withStore(sb.dataDir, (st) => assert.equal(st.getMeta("last_active_conv"), "conv-A"));

    // Brand-new main conversation immediately becomes active
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-brand-new", cwd: sb.workDir }, sb.env);
    withStore(sb.dataDir, (st) => assert.equal(st.getMeta("last_active_conv"), "conv-brand-new"));

    // Subagent pre-invocation pollution self-recovery
    writeFakeTranscript(sb.agyDir, "conv-real-main", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(now + 2000).toISOString(), content: "main work" }
    ]);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-real-main", cwd: sb.workDir }, sb.env);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-late-sub", cwd: sb.workDir }, sb.env);
    writeFakeTranscript(sb.agyDir, "conv-late-sub", [
      { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(now + 3000).toISOString(), content: "[Message] sender=conv-real-main recipient=conv-late-sub run task" }
    ]);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-real-main", cwd: sb.workDir }, sb.env);
    withStore(sb.dataDir, (st) => {
      assert.equal(st.getMeta("last_active_conv"), "conv-real-main");
      assert.equal(st.resolveSessionWorkspace("conv-late-sub"), "");
    });

    // Idle wake-up notice classifier & guard
    assert.equal(
      isIdleSystemNotice("[Message] timestamp=2026-12-07T10:00:00Z sender=5cb84c86-0827/task-12 priority=MESSAGE_PRIORITY_HIGH content=Task id 12 finished"),
      false
    );
    assert.equal(
      isIdleSystemNotice("[Message] timestamp=2026-12-07T10:00:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have finished"),
      true
    );

    const withinTtlTs = Date.now() - 600_000;
    writeFakeTranscript(sb.agyDir, "conv-idle-within", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(withinTtlTs - 1000).toISOString(), content: "hi" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(withinTtlTs).toISOString(), model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 140000 },
      { step_index: 3, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(Date.now() - 1000).toISOString(), content: "[Notice] server restarted" }
    ]);
    assert.equal(runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-idle-within", cwd: sb.workDir }, sb.env).decision, "allow");

    const oldTs = Date.now() - 1_000_000;
    writeFakeTranscript(sb.agyDir, "conv-idle-ok", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(oldTs - 1000).toISOString(), content: "hi" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(oldTs).toISOString(), model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 140000 }
    ]);
    assert.equal(runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-idle-ok", cwd: sb.workDir }, sb.env).decision, "allow");

    writeFakeTranscript(sb.agyDir, "conv-idle-sys", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(oldTs - 1000).toISOString(), content: "hi" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(oldTs).toISOString(), model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 140000 },
      { step_index: 3, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(Date.now() - 1000).toISOString(), content: "[Notice] server restarted" }
    ]);
    assert.equal(runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-idle-sys", cwd: sb.workDir }, sb.env).decision, "block");
    assert.ok(readDiagLogs(sb.dataDir).some((l) => l.event === "idle_wakeup_guard"));

    // post-tool-use: verify "0 failed" and filename containing "failed" must NOT drop snapshots
    const namedFailed = path.join(sb.workDir, "failed.test.mjs");
    fs.writeFileSync(namedFailed, "export const ok = true;\n", "utf8");
    withStore(sb.dataDir, (st) => {
      st.upsertSnapshot({ sessionId: "conv-real-main", absPath: namedFailed, mtimeMs: 1, fileSize: 50, sha256: "abc", content: "old\n", fullReadSeq: 1 });
    });
    runHookScript(
      "src/hooks/post-tool-use.mjs",
      {
        conversation_id: "conv-real-main",
        cwd: sb.workDir,
        tool_name: "apply_edits",
        tool_input: { edits: [{ path: namedFailed }] },
        tool_response: { content: [{ type: "text", text: "edit failed.test.mjs (1 change)\n\n--- Verify ---\n10 passed, 0 failed" }] }
      },
      sb.env
    );
    withStore(sb.dataDir, (st) => {
      assert.ok(st.getSnapshot("conv-real-main", namedFailed), "filename 'failed.test.mjs' and verify '0 failed' must not clear snapshot");
    });
  } finally {
    sb.cleanup();
  }
});
