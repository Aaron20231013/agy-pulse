import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { getEffectiveConfig } from "../src/core/config.mjs";
import { handleReadFile } from "../src/hooks/guards/read-guard.mjs";
import { measureReadRange } from "../src/hooks/guards/read-range.mjs";
import { isIdleSystemNotice } from "../src/core/transcript-state.mjs";
import { makeSandbox, readDiagLogs, REPO_ROOT, runHookScript, withStore, writeFakeTranscript } from "./helpers.mjs";

test("hooks: session-start, dedup, failed-edit unlock, diff-read redaction, pagination, head-cap, and 400-line guard", () => {
  const sb = makeSandbox("agy-hooks-read-");
  try {
    fs.writeFileSync(path.join(sb.workDir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "echo ok" } }));
    const sess = runHookScript("src/hooks/session-start.mjs", { conversation_id: "conv-A", cwd: sb.workDir }, sb.env);
    assert.equal(sess.systemMessage, undefined);
    assert.ok(Array.isArray(sess.injectSteps) && sess.injectSteps.length === 1);
    assert.match(sess.injectSteps[0].systemMessage.systemMessage, /\[agy-pulse scripts\] test/);

    // Subagent SessionStart fast-path skips snapshot & DB pollution
    const subSess = runHookScript(
      "src/hooks/session-start.mjs",
      { conversation_id: "conv-sub-fast", common: { isSubagent: true }, cwd: sb.workDir },
      sb.env
    );
    assert.deepEqual(subSess, {});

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
    assert.match(r4.hookSpecificOutput.permissionDecisionReason, /--- a\/module\.js/);
    assert.match(r4.hookSpecificOutput.permissionDecisionReason, /\+\+\+ b\/module\.js/);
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

    // 3b. 24-45KB file with <= 250 lines skips read_head_cap and stays full-read
    const wideShortFile = path.join(sb.workDir, "wide-short-lines.js");
    fs.writeFileSync(wideShortFile, `${Array.from({ length: 120 }, (_, i) => `export const row${i} = "${"z".repeat(220)}";`).join("\n")}\n`);
    const noCap = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-head-cap", cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: wideShortFile } } },
      sb.env
    );
    assert.equal(noCap.decision, "allow");
    assert.equal(noCap.overwrite, undefined);

    // 3b2. 24-45KB file where 250-line head cap saves <4KB/<15% (e.g. SKILL.md trailing lines) skips capping
    const nearFullSkill = path.join(sb.workDir, "pptx-SKILL.md");
    const skillLines = [
      ...Array.from({ length: 250 }, (_, i) => `Line ${i + 1}: ${"documentation guidance text ".repeat(4)}`),
      ...Array.from({ length: 6 }, (_, i) => `Trailing rule ${i + 1}: final checklist`)
    ];
    fs.writeFileSync(nearFullSkill, `${skillLines.join("\n")}\n`, "utf8");
    const noTinyCap = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-head-cap", cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: nearFullSkill } } },
      sb.env
    );
    assert.equal(noTinyCap.decision, "allow");
    assert.equal(noTinyCap.overwrite, undefined, "tiny head-cap savings (<4KB/<15%) must not truncate trailing lines");

    // 3c. EndLine-only request on large file is treated as explicit 1..EndLine (not blind read)
    const hugeVue = path.join(sb.workDir, "BigView.vue");
    fs.writeFileSync(hugeVue, `<script setup>\nexport function hugeEntry() {}\n${"const x = 'padding_text_line';\n".repeat(2000)}</script>\n`, "utf8");
    const endOnly = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-A", cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: hugeVue, EndLine: 100 } } },
      sb.env
    );
    assert.equal(endOnly.decision, "allow");

    // 3c2. Explicit range slightly over 400 lines (401..500) on large file is gently capped instead of hard-denied
    // and records only the clipped 50-line slice delta rather than the 45 KiB whole-file baseline
    const softRange = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-A", cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: hugeVue, StartLine: 1, EndLine: 450 } } },
      sb.env
    );
    assert.equal(softRange.decision, "allow");
    assert.equal(softRange.overwrite?.StartLine, 1);
    assert.equal(softRange.overwrite?.EndLine, 400);
    withStore(sb.dataDir, (st) => {
      const evs = st.getSessionSavingEvents("conv-A").filter((e) => e.kind === "read_guard_large");
      assert.equal(evs.length, 1);
      assert.ok(evs[0].savedBytes > 0 && evs[0].savedBytes < 4000, `expected realistic 50-line savings (<4KB), got ${evs[0].savedBytes}`);
    });

    // 3c3. Soft-range slice measurement must not early-break after a >23 KiB mid-file line
    const midLongFile = path.join(sb.workDir, "mid-long-fixture.js");
    const midLongLines = [];
    for (let i = 1; i <= 100; i++) midLongLines.push(`const line_${String(i).padStart(3, "0")} = "${"x".repeat(40)}";`);
    midLongLines.push(`const fixture = "${"a".repeat(24000)}";`);
    for (let i = 102; i <= 500; i++) midLongLines.push(`const line_${String(i).padStart(3, "0")} = "${"y".repeat(22)}";`);
    fs.writeFileSync(midLongFile, `${midLongLines.join("\n")}\n`, "utf8");
    const midLongSoft = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-mid-long", cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: midLongFile, StartLine: 1, EndLine: 450 } } },
      sb.env
    );
    assert.equal(midLongSoft.decision, "allow");
    assert.equal(midLongSoft.overwrite?.EndLine, 400);
    withStore(sb.dataDir, (st) => {
      const rec = st.getFileRead("conv-mid-long", midLongFile);
      assert.equal(rec.end_line, 400, "L1-L400 fits under 45 KiB and must not break at L101");
      assert.ok(rec.read_bytes > 42000, `expected full L1-L400 byte count (>42KB), got ${rec.read_bytes}`);
      const evs = st.getSessionSavingEvents("conv-mid-long").filter((e) => e.kind === "read_guard_large");
      assert.equal(evs.length, 1);
      const numbered = midLongLines.slice(0, 400).map((line, i) => `${i + 1}: ${line}`).join("\n");
      assert.equal(evs[0].savedBytes, 46080 - Buffer.byteLength(numbered));
    });
    const midLongDedup = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-mid-long", cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: midLongFile, StartLine: 150, EndLine: 350 } } },
      sb.env
    );
    assert.equal(midLongDedup.decision, "deny", "sub-range after long line must still hit read_dedup");

    // 3d. IsDaemon: true skips cli-filter rewrite
    const daemonRes = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-A", cwd: sb.workDir }, toolCall: { name: "run_command", args: { CommandLine: "npm test", IsDaemon: true } } },
      sb.env
    );
    assert.equal(daemonRes.decision, "allow");
    assert.equal(daemonRes.overwrite, undefined);

    // 4. Large file blind read + >400-line explicit range guard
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

    // 4b. Large file with EndLine past EOF clamps to actual totalLines instead of false-blocking
    const denseShortLarge = path.join(sb.workDir, "dense-output.txt");
    fs.writeFileSync(
      denseShortLarge,
      `${Array.from({ length: 320 }, (_, i) => `L${i + 1}: ${"payload_chunk_".repeat(11)}`).join("\n")}\n`,
      "utf8"
    );
    assert.ok(fs.statSync(denseShortLarge).size > 46080);
    const eofClampedAllow = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      {
        common: { conversationId: "conv-eof-clamp", cwd: sb.workDir },
        toolCall: { name: "read_file", args: { Path: denseShortLarge, StartLine: 75, EndLine: 600 } }
      },
      sb.env
    );
    assert.equal(eofClampedAllow.decision, "allow", "246 effective lines (75..320) must not be blocked as 526 lines");
    assert.equal(eofClampedAllow.overwrite, undefined);
    withStore(sb.dataDir, (st) => {
      assert.equal(st.getSessionSavingEvents("conv-eof-clamp").length, 0);
    });

    // Tail read exceeding EOF clamps into <=400 allow or 401..500 soft-cap, and >500 deny reports clamped span
    const tailAllow = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      {
        common: { conversationId: "conv-eof-clamp", cwd: sb.workDir },
        toolCall: { name: "read_file", args: { Path: hugeVue, StartLine: 1800, EndLine: 2600 } }
      },
      sb.env
    );
    assert.equal(tailAllow.decision, "allow");
    assert.equal(tailAllow.overwrite, undefined, "204 effective tail lines must not be blocked");

    const tailSoftCap = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      {
        common: { conversationId: "conv-eof-clamp", cwd: sb.workDir },
        toolCall: { name: "read_file", args: { Path: hugeVue, StartLine: 1550, EndLine: 2600 } }
      },
      sb.env
    );
    assert.equal(tailSoftCap.decision, "allow");
    assert.equal(tailSoftCap.overwrite?.EndLine, 1949, "454 effective tail lines should soft-cap to 400 lines");

    const mediumLarge = path.join(sb.workDir, "medium-large-650.txt");
    fs.writeFileSync(
      mediumLarge,
      `${Array.from({ length: 650 }, (_, i) => `L${i + 1}: ${"detail_entry_".repeat(6)}`).join("\n")}\n`,
      "utf8"
    );
    assert.ok(fs.statSync(mediumLarge).size > 46080);
    const clampedDeny = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-eof-clamp", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: mediumLarge, StartLine: 1, EndLine: 900 } },
      sb.env
    );
    assert.equal(clampedDeny.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(clampedDeny.hookSpecificOutput.permissionDecisionReason, /650 lines > 400-line limit/);

    const shortNoiseLog = path.join(sb.workDir, "short-wide.log");
    fs.writeFileSync(
      shortNoiseLog,
      `${Array.from({ length: 200 }, (_, i) => `log_${i}: ${"x".repeat(100)}`).join("\n")}\n`,
      "utf8"
    );
    assert.ok(fs.statSync(shortNoiseLog).size > 16384);
    const noiseClampedAllow = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      {
        common: { conversationId: "conv-eof-clamp", cwd: sb.workDir },
        toolCall: { name: "read_file", args: { Path: shortNoiseLog, StartLine: 1, EndLine: 500 } }
      },
      sb.env
    );
    assert.equal(noiseClampedAllow.decision, "allow", "200-line noise file with EndLine=500 should clamp to <=400 and allow");

    // 4c. Follow-up allowed read_file slices deduct prior read_head_cap / read_guard_large savings (CRLF-exact)
    const crlfHeadFile = path.join(sb.workDir, "crlf-capped.js");
    fs.writeFileSync(
      crlfHeadFile,
      `${Array.from({ length: 500 }, (_, i) => `export const row_${i} = "${"v".repeat(40)}";`).join("\r\n")}\r\n`,
      "utf8"
    );
    const crlfCap = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { common: { conversationId: "conv-deduct", cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: crlfHeadFile } } },
      sb.env
    );
    assert.equal(crlfCap.overwrite?.EndLine, 250);
    const beforeFollowup = withStore(sb.dataDir, (st) => st.getSavingsSummary("conv-deduct").session.savedBytes);
    assert.ok(beforeFollowup > 10000, `expected >10KB head-cap saving before follow-up, got ${beforeFollowup}`);
    const crlfRest = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      {
        common: { conversationId: "conv-deduct", cwd: sb.workDir },
        toolCall: { name: "read_file", args: { Path: crlfHeadFile, StartLine: 251, EndLine: 500 } }
      },
      sb.env
    );
    assert.equal(crlfRest.decision, "allow");
    assert.equal(
      withStore(sb.dataDir, (st) => st.getSavingsSummary("conv-deduct").session.savedBytes),
      0,
      "reading the full remainder of a head-capped CRLF file must deduct savings to 0"
    );

    const denyThenSlice = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-deduct", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: hugeVue } },
      sb.env
    );
    assert.equal(denyThenSlice.hookSpecificOutput?.permissionDecision, "deny");
    const savedAfterDeny = withStore(sb.dataDir, (st) => st.getSavingsSummary("conv-deduct").session.savedBytes);
    assert.ok(savedAfterDeny > 40000);
    runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-deduct", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: hugeVue, StartLine: 1, EndLine: 200 } },
      sb.env
    );
    const savedAfterSlice1 = withStore(sb.dataDir, (st) => st.getSavingsSummary("conv-deduct").session.savedBytes);
    assert.ok(savedAfterSlice1 > 0 && savedAfterSlice1 < savedAfterDeny - 5000, `expected slice deduction, ${savedAfterDeny} -> ${savedAfterSlice1}`);
    // Partial StartLine-only continuation also deducts from remaining unread budget
    runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-deduct", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: hugeVue, StartLine: 201 } },
      sb.env
    );
    const savedAfterPartial = withStore(sb.dataDir, (st) => st.getSavingsSummary("conv-deduct").session.savedBytes);
    assert.ok(savedAfterPartial < savedAfterSlice1 - 10000, `expected partial-start deduction, ${savedAfterSlice1} -> ${savedAfterPartial}`);

    // Verify diag logs recorded accurately
    const logs = readDiagLogs(sb.dataDir);
    const capLog = logs.find((l) => l.event === "pre_tool_action" && l.kind === "read_head_cap");
    assert.ok(capLog && capLog.returnedBytes > 0 && capLog.returnedBytes < 10000);
    assert.ok(logs.some((l) => l.event === "pre_tool_action" && l.kind === "read_guard_large"));

    // High-context image_guard denies main session with flash-preferred guidance and logs contextTokens, while allowing subagents
    const imgFile = path.join(sb.workDir, "preview.png");
    fs.writeFileSync(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeFakeTranscript(sb.agyDir, "conv-img-main", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date().toISOString(), content: "check image" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date().toISOString(), model: "gemini-4-neon-high", input_tokens: 15000, cache_read_tokens: 150000 }
    ]);
    const imgDeny = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-img-main", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: imgFile } },
      sb.env
    );
    assert.equal(imgDeny.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(imgDeny.hookSpecificOutput.permissionDecisionReason, /Model: "flash"/);
    assert.match(imgDeny.hookSpecificOutput.permissionDecisionReason, /"inherit"/);
    const imgLog = readDiagLogs(sb.dataDir).find((l) => l.event === "pre_tool_action" && l.kind === "image_guard");
    assert.ok(imgLog, "expected image_guard log entry");
    assert.equal(imgLog.level, "info", "image_guard normal guardrail hit should log at info level");
    assert.equal(imgLog.contextTokens, 165000);

    // Ephemeral/.system_generated and out-of-workspace SKILL.md reads must skip file_snapshots storage
    const sysGenDir = path.join(sb.agyDir, "brain", "conv-snap-skip", ".system_generated", "steps", "1");
    fs.mkdirSync(sysGenDir, { recursive: true });
    const sysGenOut = path.join(sysGenDir, "output.txt");
    fs.writeFileSync(sysGenOut, "output line\n".repeat(450), "utf8");
    const extSkillDir = path.join(sb.root, "external-skills", "demo");
    fs.mkdirSync(extSkillDir, { recursive: true });
    const extSkillPath = path.join(extSkillDir, "SKILL.md");
    fs.writeFileSync(extSkillPath, "# Skill doc\n" + "rule line\n".repeat(450), "utf8");
    writeFakeTranscript(sb.agyDir, "conv-snap-skip", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date().toISOString(), content: "read docs" }
    ]);
    runHookScript("src/hooks/pre-tool-use.mjs", { conversation_id: "conv-snap-skip", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: sysGenOut } }, sb.env);
    runHookScript("src/hooks/pre-tool-use.mjs", { conversation_id: "conv-snap-skip", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: extSkillPath } }, sb.env);
    withStore(sb.dataDir, (st) => {
      assert.equal(st.getSnapshot("conv-snap-skip", sysGenOut), null, ".system_generated output must not be snapshotted");
      assert.equal(st.getSnapshot("conv-snap-skip", extSkillPath), null, "out-of-workspace SKILL.md must not be snapshotted");
    });

    writeFakeTranscript(sb.agyDir, "conv-img-sub", [
      { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date().toISOString(), content: "[Message] sender=conv-img-main recipient=conv-img-sub inspect preview" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date().toISOString(), model: "gemini-3-flash", input_tokens: 15000, cache_read_tokens: 150000 }
    ]);
    const imgSubAllow = runHookScript(
      "src/hooks/pre-tool-use.mjs",
      { conversation_id: "conv-img-sub", cwd: sb.workDir, tool_name: "read_file", tool_input: { Path: imgFile } },
      sb.env
    );
    assert.deepEqual(imgSubAllow, {});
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
    assert.deepEqual(runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-A", cwd: sb.workDir }, sb.env), {});
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-B", cwd: sb.workDir }, sb.env);
    withStore(sb.dataDir, (st) => assert.equal(st.getMeta("last_active_conv"), "conv-A"));

    // invocationNum > 0 must NOT bump turn_seq
    const seqBefore = withStore(sb.dataDir, (st) => st.getSessionTurnSeq("conv-A"));
    assert.deepEqual(
      runHookScript("src/hooks/pre-invocation.mjs", { conversationId: "conv-A", invocationNum: 2, cwd: sb.workDir }, sb.env),
      {}
    );
    withStore(sb.dataDir, (st) => assert.equal(st.getSessionTurnSeq("conv-A"), seqBefore));

    // Brand-new main conversation immediately becomes active
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-brand-new", cwd: sb.workDir }, sb.env);
    withStore(sb.dataDir, (st) => assert.equal(st.getMeta("last_active_conv"), "conv-brand-new"));

    // Concurrent subagent startup must NOT corrupt prev_main_active_conv
    const mainBase = Math.max(now, Date.now()) + 10_000;
    writeFakeTranscript(sb.agyDir, "conv-real-main", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(mainBase).toISOString(), content: "main work" }
    ]);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-real-main", cwd: sb.workDir }, sb.env);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-late-sub", cwd: sb.workDir }, sb.env);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-late-sub-2", cwd: sb.workDir }, sb.env);
    withStore(sb.dataDir, (st) => {
      assert.equal(st.getMeta("prev_main_active_conv"), "conv-real-main");
      assert.equal(st.resolveSessionWorkspace("conv-late-sub"), "");
      assert.equal(st.resolveSessionWorkspace("conv-late-sub-2"), "");
    });
    writeFakeTranscript(sb.agyDir, "conv-late-sub-2", [
      { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(mainBase + 1000).toISOString(), content: "[Message] sender=conv-real-main recipient=conv-late-sub-2 run task" }
    ]);
    runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-late-sub-2", cwd: sb.workDir }, sb.env);
    withStore(sb.dataDir, (st) => {
      assert.equal(st.getMeta("last_active_conv"), "conv-real-main");
      assert.equal(st.resolveSessionWorkspace("conv-late-sub-2"), "");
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
    assert.deepEqual(runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-idle-within", cwd: sb.workDir }, sb.env), {});

    const oldTs = Date.now() - 1_000_000;
    writeFakeTranscript(sb.agyDir, "conv-idle-ok", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(oldTs - 1000).toISOString(), content: "hi" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(oldTs).toISOString(), model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 140000 }
    ]);
    assert.deepEqual(runHookScript("src/hooks/pre-invocation.mjs", { conversation_id: "conv-idle-ok", cwd: sb.workDir }, sb.env), {});

    writeFakeTranscript(sb.agyDir, "conv-idle-sys", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(oldTs - 1000).toISOString(), content: "hi" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(oldTs).toISOString(), model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 140000 },
      { step_index: 3, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(Date.now() - 1000).toISOString(), content: "[Notice] server restarted" }
    ]);
    // invocationNum > 0 must never terminate mid-turn
    assert.deepEqual(
      runHookScript("src/hooks/pre-invocation.mjs", { conversationId: "conv-idle-sys", invocationNum: 1, cwd: sb.workDir }, sb.env),
      {}
    );
    const blocked = runHookScript("src/hooks/pre-invocation.mjs", { conversationId: "conv-idle-sys", invocationNum: 0, cwd: sb.workDir }, sb.env);
    assert.equal(blocked.decision, undefined);
    assert.equal(blocked.terminationBehavior, "terminate");
    assert.match(blocked.injectSteps?.[0]?.errorMessage?.userMessage || "", /Blocked idle wake-up/);
    assert.ok(readDiagLogs(sb.dataDir).some((l) => l.event === "idle_wakeup_guard"));

    // post-tool-use: raw.error user cancellation must NOT clear snapshot (Antigravity native omits toolResponse)
    const cancelTarget = path.join(sb.workDir, "cancel-target.mjs");
    fs.writeFileSync(cancelTarget, "export const keep = 1;\n", "utf8");
    withStore(sb.dataDir, (st) => {
      st.upsertSnapshot({ sessionId: "conv-real-main", absPath: cancelTarget, mtimeMs: 1, fileSize: 50, sha256: "xyz", content: "old\n", fullReadSeq: 1 });
    });
    runHookScript(
      "src/hooks/post-tool-use.mjs",
      {
        conversationId: "conv-real-main",
        cwd: sb.workDir,
        toolCall: { name: "edit_file", args: { Path: cancelTarget } },
        error: "user cancelled operation"
      },
      sb.env
    );
    withStore(sb.dataDir, (st) => {
      assert.ok(st.getSnapshot("conv-real-main", cancelTarget), "raw.error user cancellation must preserve snapshot");
    });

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

    // post-tool-use: apply_edits where edit succeeded and only verify failed (isError: true) must NOT clear snapshot
    runHookScript(
      "src/hooks/post-tool-use.mjs",
      {
        conversation_id: "conv-real-main",
        cwd: sb.workDir,
        tool_name: "apply_edits",
        tool_input: { edits: [{ path: namedFailed }] },
        tool_response: {
          isError: true,
          content: [{ type: "text", text: "edit failed.test.mjs (1 change)\n\n--- Verify ---\n### [FAIL(1)] verify\n1 failed" }]
        }
      },
      sb.env
    );
    withStore(sb.dataDir, (st) => {
      assert.ok(st.getSnapshot("conv-real-main", namedFailed), "verify-only failure with isError:true must keep snapshot for diff_read");
    });

    // post-tool-use: bestEffort partial skip + verify failure must NOT be treated as verify-only failure
    const skippedFile = path.join(sb.workDir, "skipped-edit.mjs");
    fs.writeFileSync(skippedFile, "export const s = 1;\n", "utf8");
    withStore(sb.dataDir, (st) => {
      st.upsertSnapshot({ sessionId: "conv-real-main", absPath: skippedFile, mtimeMs: 1, fileSize: 50, sha256: "s1", content: "old\n", fullReadSeq: 1 });
    });
    runHookScript(
      "src/hooks/post-tool-use.mjs",
      {
        conversation_id: "conv-real-main",
        cwd: sb.workDir,
        tool_name: "apply_edits",
        tool_input: { edits: [{ path: namedFailed }, { path: skippedFile }] },
        tool_response: {
          isError: true,
          content: [{ type: "text", text: "edit failed.test.mjs (1 change)\nSkipped (1): skipped-edit.mjs: hunk[0] target missing\n\n--- Verify ---\n### [FAIL(1)] verify" }]
        }
      },
      sb.env
    );
    withStore(sb.dataDir, (st) => {
      assert.equal(st.getSnapshot("conv-real-main", skippedFile), null, "bestEffort Skipped(N) must unlock and clear snapshot");
    });

    // hooks.json PostToolUse matcher delegates apply_edits cache sync solely to MCP server (no duplicate hook spawn)
    const hooksManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hooks.json"), "utf8"));
    const postMatcher = hooksManifest["agy-pulse-lifecycle"].PostToolUse[0].matcher;
    assert.doesNotMatch(postMatcher, /apply_edits/);

    // Empty transcript at SessionStart must NOT poison conv_role cache as main; once SYSTEM_SDK + subagent
    // message flush, PreInvocation must detect subagent and suppress duplicate skip logs on invocationNum > 0.
    const raceLogDir = path.join(sb.agyDir, "brain", "conv-sub-race", ".system_generated", "logs");
    fs.mkdirSync(raceLogDir, { recursive: true });
    const raceTranscript = path.join(raceLogDir, "transcript.jsonl");
    fs.writeFileSync(raceTranscript, "", "utf8");
    const raceSess = runHookScript(
      "src/hooks/session-start.mjs",
      { conversationId: "conv-sub-race", cwd: sb.workDir, modelName: "gemini-4-hydrogen" },
      sb.env
    );
    assert.deepEqual(raceSess, {}, "unverified 0-byte SessionStart stub must not inject workspace snapshot into subagents");
    withStore(sb.dataDir, (st) => {
      assert.equal(st.getMeta("conv_role:conv-sub-race", null), null, "0-byte transcript must not cache main role");
      assert.equal(st.resolveSessionWorkspace("conv-sub-race"), "", "unverified SessionStart must not persist workspace");
      assert.equal(st.getSessionModel("conv-sub-race"), "", "unverified SessionStart must not persist model");
    });
    writeFakeTranscript(sb.agyDir, "conv-sub-race", [
      { step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", created_at: new Date(mainBase + 2000).toISOString(), content: "The following system message was injected by a SessionStart hook:\n[agy-pulse workspace] demo" },
      { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(mainBase + 2001).toISOString(), content: "[Message] sender=conv-real-main priority=MESSAGE_PRIORITY_HIGH content=check browser" }
    ]);
    assert.deepEqual(
      runHookScript("src/hooks/pre-invocation.mjs", { conversationId: "conv-sub-race", invocationNum: 0, cwd: sb.workDir }, sb.env),
      {}
    );
    assert.deepEqual(
      runHookScript("src/hooks/pre-invocation.mjs", { conversationId: "conv-sub-race", invocationNum: 1, cwd: sb.workDir }, sb.env),
      {}
    );
    assert.deepEqual(
      runHookScript("src/hooks/pre-invocation.mjs", { conversationId: "conv-sub-race", invocationNum: 2, cwd: sb.workDir }, sb.env),
      {}
    );
    withStore(sb.dataDir, (st) => {
      assert.deepEqual(st.getMeta("conv_role:conv-sub-race"), { role: "subagent", parent: "conv-real-main" });
    });
    const raceSkipLogs = readDiagLogs(sb.dataDir).filter((l) => l.event === "pre_invocation_subagent_skip" && l.convId === "conv-sub-race");
    assert.equal(raceSkipLogs.length, 1, "cached subagent invocationNum > 0 must not spam pre_invocation_subagent_skip");

    // Legacy poisoned v1.3.1 conv_role cache ({ role: 'main', verifiedWithTranscript: true }) must self-heal
    writeFakeTranscript(sb.agyDir, "conv-sub-legacy", [
      { step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", created_at: new Date(mainBase + 3000).toISOString(), content: "[agy-pulse workspace] demo" },
      { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date(mainBase + 3001).toISOString(), content: "[Message] sender=conv-real-main content=verify" }
    ]);
    withStore(sb.dataDir, (st) => {
      st.setMeta("conv_role:conv-sub-legacy", { role: "main", verifiedWithTranscript: true });
    });
    assert.deepEqual(
      runHookScript("src/hooks/pre-invocation.mjs", { conversationId: "conv-sub-legacy", invocationNum: 0, cwd: sb.workDir }, sb.env),
      {}
    );
    withStore(sb.dataDir, (st) => {
      assert.deepEqual(st.getMeta("conv_role:conv-sub-legacy"), { role: "subagent", parent: "conv-real-main" });
    });

    // cli-filter backfills model from transcript tail when subagent skipped PreInvocation sync
    writeFakeTranscript(sb.agyDir, "conv-sub-cli", [
      { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", created_at: new Date().toISOString(), content: "[Message] sender=conv-real-main recipient=conv-sub-cli" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date().toISOString(), model: "gemini-4-neon-xhigh" }
    ]);
    const noisyCmd = "node -e \"for (let i = 0; i < 300; i++) console.log('diff line ' + i + ' ' + 'x'.repeat(40));\"";
    const cliRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "src/hooks/cli-filter.mjs"),
        "--b64",
        Buffer.from(noisyCmd, "utf8").toString("base64"),
        "--rule",
        "git-diff",
        "--sid",
        "conv-sub-cli",
        "--cwd",
        sb.workDir
      ],
      { encoding: "utf8", env: sb.env, timeout: 30000, windowsHide: true }
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    withStore(sb.dataDir, (st) => {
      const evs = st.getSessionSavingEvents("conv-sub-cli");
      assert.equal(evs.length, 1);
      assert.equal(evs[0].kind, "cli_filter");
      assert.equal(evs[0].model, "gemini-4-neon-xhigh");
      assert.equal(st.getSessionModel("conv-sub-cli"), "gemini-4-neon-xhigh");
    });
  } finally {
    sb.cleanup();
  }
});

test("numbered read range observes EOF, byte pagination and split CRLF without whole-file reads", () => {
  const sb = makeSandbox("agy-range-");
  try {
    const file = path.join(sb.workDir, "pages.txt");
    const inspect = (options) => measureReadRange(file, fs.statSync(file), options);
    const read = (id, input) => runHookScript("src/hooks/pre-tool-use.mjs", {
      common: { conversationId: id, cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: file, ...input } }
    }, sb.env);
    fs.writeFileSync(file, "x".repeat(65535) + "\r\n中文\r\nlast");
    const tail = inspect({ start: 2, end: 999 });
    assert.equal(tail.bytes, Buffer.byteLength("2: 中文\n3: last"));
    assert.equal(tail.sourceBytes, Buffer.byteLength("中文\r\nlast"));
    assert.equal(tail.effectiveEnd, 3);
    assert.equal(inspect({ end: 1 }).actualEndLine, 0);
    assert.equal(inspect({ end: 1, offset: 46080 }).bytes, 65538 - 46080);
    assert.equal(inspect({ start: 4, end: 404 }).span, 0);
    assert.equal(read("wide", { StartLine: 1, EndLine: 1 }).decision, "allow");
    assert.equal(read("wide", { StartLine: 1, EndLine: 1 }).decision, "allow");

    // The final line fits on disk, but only the first 10 bytes fit after numbering.
    const lines = [...Array(319).fill("x".repeat(180)), "a", "z".repeat(267)];
    const numbered = (end) => lines.slice(74, end).map((s, i) => (i + 75) + ": " + s).join("\n");
    lines[319] += "x".repeat(46069 - Buffer.byteLength(numbered(320)));
    fs.writeFileSync(file, lines.join("\n") + "\n");
    const range = { start: 75, end: 600 };
    assert.equal(inspect(range).actualEndLine, 320);
    assert.equal(inspect({ ...range, offset: 46080 }).bytes, 262);
    assert.equal(read("page", { StartLine: 75, EndLine: 600 }).decision, "allow");
    assert.equal(read("page", { StartLine: 321, EndLine: 321 }).decision, "allow");
    assert.equal(read("page", { StartLine: 321, EndLine: 600 }).decision, "deny");

    fs.writeFileSync(file, ("b".repeat(511) + "\n").repeat(11000));
    assert.equal(read("large", {}).decision, "deny");
    assert.equal(read("large", { StartLine: 10900, EndLine: 11500 }).decision, "allow");
    assert.equal(withStore(sb.dataDir, (st) => st.getSavingsSummary("large").session.savedBytes), 0);
    assert.equal(inspect({ start: 1, end: 100 }).bytes, 46080);
    assert.ok(inspect({ start: 1, end: 100, offset: 46080 }).bytes > 5000);
  } finally {
    sb.cleanup();
  }
});

test("StartLine and ByteOffset continuations synchronize CHECKPOINT before charging savings", () => {
  const sb = makeSandbox("agy-checkpoint-");
  try {
    const file = path.join(sb.workDir, "lines.txt");
    fs.writeFileSync(file, ("x".repeat(79) + "\n").repeat(500));
    for (const args of [{ StartLine: 251 }, { ByteOffset: 250 }]) {
      const sid = "checkpoint-" + Object.keys(args)[0];
      const read = (input) => runHookScript("src/hooks/pre-tool-use.mjs", {
        common: { conversationId: sid, cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: file, ...input } }
      }, sb.env);
      read({});
      const saved = () => withStore(sb.dataDir, (st) => st.getSavingsSummary(sid).session.savedBytes);
      const before = saved();
      assert.ok(before > 0);
      writeFakeTranscript(sb.agyDir, sid, [{ type: "CHECKPOINT", step_index: 10, created_at: new Date().toISOString() }]);
      read(args);
      assert.equal(saved(), before);
      assert.equal(withStore(sb.dataDir, (st) => st.hasActiveFileReadSaving(sid, file)), false);
    }
  } finally {
    sb.cleanup();
  }
});

test("read_file and MCP debit the same file generation until edit or compaction", async () => {
  const sb = makeSandbox("agy-file-version-");
  try {
    const { executeReadSlices } = await import("../src/mcp/read-slices.mjs");
    const file = path.join(sb.workDir, "state.txt");
    const read = (args) => runHookScript("src/hooks/pre-tool-use.mjs", {
      common: { conversationId: "versions", cwd: sb.workDir }, toolCall: { name: "read_file", args: { Path: file, ...args } }
    }, sb.env);
    const saved = () => withStore(sb.dataDir, (s) => s.getSavingsSummary("versions").session.savedBytes);
    fs.writeFileSync(file, ("x".repeat(49) + "\n").repeat(1000));
    assert.equal(read({ StartLine: 1, EndLine: 450 }).overwrite.EndLine, 400);
    read({ StartLine: 401, EndLine: 700 });
    read({ StartLine: 701, EndLine: 1000 });
    assert.equal(saved(), 0);
    assert.equal(read({}).decision, "deny");
    assert.equal(saved(), 0);
    fs.writeFileSync(file, ("x".repeat(69) + "\n").repeat(500));
    read({});
    const before = saved();
    assert.ok(before > 0);
    const [slice] = (await executeReadSlices({ cwd: sb.workDir, lineRanges: ["state.txt:251-300"] }, { env: sb.env })).fileItems;
    withStore(sb.dataDir, (s) => s.recordFileReadSaving({ ...slice, sessionId: "versions", kind: "mcp_read_slices", filePath: slice.path, deductOnly: true }));
    assert.equal(saved(), before - slice.returnedBytes);
    read({ StartLine: 301 });
    assert.equal(saved(), 0);
    assert.ok(readDiagLogs(sb.dataDir).some((r) => r.kind === "read_followup" && r.deductedBytes > 0));
  } finally {
    sb.cleanup();
  }
});

test("host truncation notices are logged once and separated from transcript and MCP clipping", () => {
  const sb = makeSandbox("agy-spill-");
  try {
    const file = path.join(sb.workDir, "ok.txt");
    fs.writeFileSync(file, "ok");
    const rows = [
      { type: "GENERIC", step_index: 1, content: "Created At: now\nCompleted At: now\nThe tool's output was truncated due to being too long. You can find the full output in a file." },
      { type: "GENERIC", step_index: 2, content: "<truncated 512 bytes>" },
      { type: "GENERIC", step_index: 3, content: "[truncated by agy-pulse]" }
    ];
    const now = Date.now();
    rows.push({ ...rows[0], step_index: 4, created_at: new Date(now).toISOString() });
    const notice = "The tool's output was truncated due to being too long.";
    const rewrite = "A pre-tool hook changed the arguments of this tool call before it ran. Changed: EndLine, StartLine.";
    rows.push(
      { type: "GENERIC", step_index: 5, content: "example output\n" + rewrite + "\n\n" + notice },
      { type: "GENERIC", step_index: 6, content: "Created At: now\nCompleted At: now\n" + rewrite + "\n\n" + notice },
      { type: "GENERIC", step_index: 7, content: rewrite + "\r\n" + notice },
      { type: "GENERIC", step_index: 8, content: rewrite + "\n\nnormal tool output\n" + notice }
    );
    for (const n of [1, 3, 4, 7, 8]) {
      writeFakeTranscript(sb.agyDir, "conv-spill", rows.slice(0, n));
      runHookScript("src/hooks/pre-tool-use.mjs", {
        common: { conversationId: "conv-spill", cwd: sb.workDir },
        toolCall: { name: "read_file", args: { Path: file } }
      }, sb.env);
    }
    const spills = readDiagLogs(sb.dataDir).filter((r) => r.event === "host_output_truncated");
    assert.deepEqual(spills.map((r) => r.step), [4, 6, 7]);
    assert.equal(spills[0].sourceTsMs, now);
  } finally {
    sb.cleanup();
  }
});

test("unmeasurable explicit reads retain size guards without recording unverified coverage", (t) => {
  const sb = makeSandbox("agy-range-fallback-");
  try {
    const cfg = { ...getEffectiveConfig(sb.env), diagLog: false };
    const large = path.join(sb.workDir, "large.txt");
    const noise = path.join(sb.workDir, "app.log");
    const data = ("x".repeat(49) + "\n").repeat(1500);
    fs.writeFileSync(large, data);
    fs.writeFileSync(noise, data.slice(0, 30000));
    for (const file of [large, noise]) {
      const result = runHookScript("src/hooks/pre-tool-use.mjs", {
        common: { conversationId: "unsafe-range", cwd: sb.workDir },
        toolCall: { name: "read_file", args: { Path: file, StartLine: 1, EndLine: 1e20 } }
      }, sb.env);
      assert.equal(result.decision, "deny");
    }
    withStore(sb.dataDir, (store) => {
      const original = fs.fstatSync;
      let appendTo;
      t.mock.method(fs, "fstatSync", (fd, ...args) => {
        if (appendTo) {
          fs.appendFileSync(appendTo, "more\n");
          appendTo = null;
        }
        return original(fd, ...args);
      });
      const read = (file, span, readGuard = true) => {
        appendTo = file;
        const decision = handleReadFile({
          sessionId: "writing", cwd: sb.workDir, toolName: "read_file",
          toolInput: { Path: file, StartLine: 11, EndLine: span + 10 }
        }, { ...cfg, readGuard }, store, {
          deny: () => "deny", allowWithUpdate: (change) => change
        });
        assert.equal(appendTo, null);
        assert.equal(store.getFileRead("writing", file), null);
        assert.equal(store.getSessionSavingEvents("writing").length, 0);
        return decision;
      };
      assert.deepEqual(read(large, 400), {});
      assert.deepEqual(read(large, 401), { StartLine: 11, EndLine: 410 });
      assert.deepEqual(read(large, 500), { StartLine: 11, EndLine: 410 });
      assert.equal(read(large, 501), "deny");
      assert.equal(read(noise, 450), "deny");
      assert.equal(read(noise, 800), "deny");
      assert.deepEqual(read(noise, 800, false), {});
    });
  } finally {
    sb.cleanup();
  }
});
