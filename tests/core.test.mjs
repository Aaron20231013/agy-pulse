import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { compactCliOutput, detectUnboundedFileDump, shouldFilterCommand, stripAnsi } from "../src/core/cli-rules.mjs";
import { getEffectiveConfig, resolveEffectiveLocale, updateConfigFile } from "../src/core/config.mjs";
import { logDiag } from "../src/core/diag-log.mjs";
import { createLruCache, isPathInsideDir, resolveRealPathWithAncestors, writeFileAtomicSync } from "../src/core/fs-utils.mjs";
import { buildOutline, getOrBuildCachedOutline } from "../src/core/outline.mjs";
import { clipUtf8, detectSensitiveFile, isSafeConversationId, redactSecrets } from "../src/core/security.mjs";
import { getDatabaseSync, normalizePathKey } from "../src/core/state-db.mjs";
import {
  detectSubagentFromTranscriptHead,
  getSummariesDbStamp,
  isSummariesDbBusyForRoot,
  listChildConversationIds,
  listRecentActiveConversationIds,
  listRecentMainConversations,
  parseRawSummaryForkMeta,
  readConversationMeta,
  resolveAntigravityRoot,
  resolveAntigravityRoots
} from "../src/core/summary-meta.mjs";
import { findTranscriptForConversation } from "../src/core/transcript-io.mjs";
import { buildCompactUnifiedDiff } from "../src/core/text-diff.mjs";
import { APP_VERSION_LABEL } from "../src/core/version.mjs";
import { makeSandbox, readDiagLogs, seedSummariesDb, withStore, writeFakeTranscript } from "./helpers.mjs";

test("config defaults, env override, atomic updateConfigFile, and locale resolution", () => {
  const sb = makeSandbox("agy-core-cfg-");
  try {
    const def = getEffectiveConfig(sb.env);
    assert.equal(def.themeMode, "dark");
    assert.equal(def.cacheTtlSec, null);
    assert.equal(def.islandAutoLaunch, true);

    const updated = updateConfigFile({ themeMode: "light", cacheTtlSec: 420 }, sb.env);
    assert.equal(updated.themeMode, "light");
    assert.equal(updated.cacheTtlSec, 420);

    const overridden = getEffectiveConfig({
      ...sb.env,
      AGY_PULSE_THEME_MODE: "dark",
      AGY_PULSE_CACHE_TTL_SEC: "auto",
      AGY_PULSE_LOCALE: "zh"
    });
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

test("fs-utils: true LRU eviction, ancestor realpath, path containment, and atomic write", () => {
  const sb = makeSandbox("agy-core-fs-");
  try {
    const lru = createLruCache(2);
    lru.set("a", 1);
    lru.set("b", 2);
    assert.equal(lru.get("a"), 1); // touches "a" so "b" is now oldest
    lru.set("c", 3);
    assert.equal(lru.has("a"), true);
    assert.equal(lru.has("b"), false);
    assert.equal(lru.has("c"), true);

    const target = path.join(sb.workDir, "atomic.txt");
    writeFileAtomicSync(target, "hello atomic\n", { mode: 0o600 });
    assert.equal(fs.readFileSync(target, "utf8"), "hello atomic\n");
    assert.equal(isPathInsideDir(sb.workDir, target), true);
    assert.equal(isPathInsideDir(sb.workDir, path.join(sb.root, "outside.txt")), false);

    const missingChild = path.join(sb.workDir, "nested", "new-file.txt");
    assert.ok(resolveRealPathWithAncestors(missingChild).endsWith(path.join("nested", "new-file.txt")));
  } finally {
    sb.cleanup();
  }
});

test("resolveAntigravityRoot: auto-detects antigravity-cli on headless Linux and prefers fresher root", () => {
  const sb = makeSandbox("agy-core-root-");
  try {
    const fakeHome = path.join(sb.root, "home");
    const cliDir = path.join(fakeHome, ".gemini", "antigravity-cli");
    const ideDir = path.join(fakeHome, ".gemini", "antigravity");
    fs.mkdirSync(path.join(cliDir, "brain"), { recursive: true });

    const cleanEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
    assert.equal(resolveAntigravityRoot(cleanEnv), cliDir);

    // When both exist, prefer whichever has more recent summaries/brain activity
    fs.mkdirSync(path.join(ideDir, "brain"), { recursive: true });
    const oldTs = new Date(Date.now() - 60000);
    const newTs = new Date(Date.now() + 5000);
    fs.writeFileSync(path.join(ideDir, "conversation_summaries.db"), "old", "utf8");
    fs.utimesSync(path.join(ideDir, "conversation_summaries.db"), oldTs, oldTs);
    fs.utimesSync(path.join(ideDir, "brain"), oldTs, oldTs);
    fs.writeFileSync(path.join(cliDir, "conversation_summaries.db"), "new", "utf8");
    fs.utimesSync(path.join(cliDir, "conversation_summaries.db"), newTs, newTs);
    assert.equal(resolveAntigravityRoot(cleanEnv), cliDir);

    // Explicit env override always wins and strictly isolates to the pinned root
    assert.equal(resolveAntigravityRoot({ ...cleanEnv, ANTIGRAVITY_APP_DATA_DIR: ideDir }), ideDir);
    assert.deepEqual(resolveAntigravityRoots({ ...cleanEnv, ANTIGRAVITY_APP_DATA_DIR: ideDir }), [ideDir]);

    // WAL activity on ideDir must beat an older main .db on cliDir
    const walTs = new Date(Date.now() + 15000);
    fs.writeFileSync(path.join(ideDir, "conversation_summaries.db-wal"), "wal", "utf8");
    fs.utimesSync(path.join(ideDir, "conversation_summaries.db-wal"), walTs, walTs);
    assert.deepEqual(resolveAntigravityRoots(cleanEnv), [ideDir, cliDir]);

    // Dual-root routing: when cliDir is fresher, IDE conversations still resolve accurately across roots
    const nowIso = new Date().toISOString();
    const ideTx = writeFakeTranscript(ideDir, "conv-ide-dual", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "from ide" }
    ]);
    const cliTx = writeFakeTranscript(cliDir, "conv-cli-dual", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "from cli" }
    ]);
    // Replace dummy files with real SQLite summaries DBs in both roots
    fs.rmSync(path.join(ideDir, "conversation_summaries.db"), { force: true });
    fs.rmSync(path.join(ideDir, "conversation_summaries.db-wal"), { force: true });
    fs.rmSync(path.join(cliDir, "conversation_summaries.db"), { force: true });
    seedSummariesDb(ideDir, [
      { id: "conv-ide-dual", title: "IDE Task", lastUserInputTime: new Date(Date.now() - 2000).toISOString(), lastModifiedTime: new Date(Date.now() - 2000).toISOString() }
    ]);
    seedSummariesDb(cliDir, [
      { id: "conv-cli-dual", title: "CLI Task", lastUserInputTime: new Date(Date.now() - 1000).toISOString(), lastModifiedTime: new Date(Date.now() - 1000).toISOString() }
    ]);
    const newerCliTs = new Date(Date.now() + 25000);
    fs.utimesSync(path.join(cliDir, "conversation_summaries.db"), newerCliTs, newerCliTs);
    assert.equal(resolveAntigravityRoot(cleanEnv), cliDir);
    assert.deepEqual(resolveAntigravityRoots(cleanEnv), [cliDir, ideDir]);

    // A 0-byte -wal file touched by SQLite read-only open must NOT flip root priority or churn dbStamp
    const stampBeforeZeroWal = getSummariesDbStamp(ideDir);
    const ideWalPath = path.join(ideDir, "conversation_summaries.db-wal");
    fs.writeFileSync(ideWalPath, "");
    const futureWalTs = new Date(Date.now() + 60000);
    fs.utimesSync(ideWalPath, futureWalTs, futureWalTs);
    assert.equal(resolveAntigravityRoot(cleanEnv), cliDir, "0-byte -wal must not hijack primary root");
    assert.equal(getSummariesDbStamp(ideDir), stampBeforeZeroWal, "0-byte -wal must not alter dbStamp");
    // Duplicate env paths (including case differences on Windows) must deduplicate cleanly
    const dupEnv = {
      ...cleanEnv,
      ANTIGRAVITY_GEMINI_DIR: path.join(sb.root, ".gemini"),
      GEMINI_HOME: process.platform === "win32" ? sb.root.toUpperCase() : sb.root
    };
    assert.deepEqual(resolveAntigravityRoots(dupEnv), [cliDir, ideDir]);

    assert.equal(findTranscriptForConversation("conv-ide-dual", { exactOnly: true, env: cleanEnv })?.transcriptPath, ideTx);
    assert.equal(findTranscriptForConversation("conv-cli-dual", { exactOnly: true, env: cleanEnv })?.transcriptPath, cliTx);
    assert.equal(readConversationMeta("conv-ide-dual", { env: cleanEnv }).title, "IDE Task");
    assert.equal(readConversationMeta("conv-cli-dual", { env: cleanEnv }).title, "CLI Task");

    const activeDual = listRecentActiveConversationIds({ limit: 10, env: cleanEnv });
    assert.ok(activeDual.includes("conv-ide-dual"));
    assert.ok(activeDual.includes("conv-cli-dual"));
    const mainDual = listRecentMainConversations({ limit: 10, env: cleanEnv });
    assert.deepEqual(
      mainDual.map((m) => m.conversationId),
      ["conv-cli-dual", "conv-ide-dual"]
    );
  } finally {
    sb.cleanup();
  }
});

test("security & diag-log: secret redaction before clipping, sensitive files, and symlink ancestor protection", () => {
  const sb = makeSandbox("agy-core-sec-");
  try {
    const raw =
      "Authorization: Bearer supersecret_token_1234567890 ghp_abcdefghijklmnopqrstuvwxyz123456 postgres://admin:pass1234@db.local/app";
    const res = redactSecrets(raw);
    assert.equal(res.count, 3);
    assert.doesNotMatch(res.text, /supersecret_token/);
    assert.doesNotMatch(res.text, /ghp_abcdef/);
    assert.doesNotMatch(res.text, /pass1234/);
    assert.match(res.text, /\[REDACTED\]/);

    const jwtSample =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    assert.match(redactSecrets(`tok=${jwtSample} aws=ASIAIOSFODNN7EXAMPLE`).text, /\[REDACTED\].*\[REDACTED\]/);

    assert.equal(detectSensitiveFile("/repo/.env.production").sensitive, true);
    assert.equal(detectSensitiveFile("/repo/.env.example").sensitive, false);
    assert.equal(detectSensitiveFile("/Users/me/.ssh/id_ed25519").sensitive, true);
    assert.equal(detectSensitiveFile(path.join(sb.workDir, ".env::$DATA")).sensitive, true);
    assert.equal(detectSensitiveFile(path.join(sb.workDir, ".env.")).sensitive, true);
    assert.equal(detectSensitiveFile(path.join(sb.workDir, ".envrc")).sensitive, true);
    assert.equal(detectSensitiveFile(path.join(sb.workDir, "prod.env")).sensitive, true);
    assert.equal(isSafeConversationId("../escape"), false);
    assert.equal(isSafeConversationId("conv-valid_123"), true);

    const clippedCn = clipUtf8("中文测试".repeat(300), 120, "...");
    assert.ok(Buffer.byteLength(clippedCn, "utf8") <= 120);
    assert.ok(!clippedCn.includes("\uFFFD"));

    // Symlink to .ssh directory: even a non-existent child path through the symlink must be caught
    const fakeSsh = path.join(sb.root, ".ssh");
    fs.mkdirSync(fakeSsh, { recursive: true });
    const linkDir = path.join(sb.workDir, "link_ssh");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(fakeSsh, linkDir);
      symlinkCreated = true;
    } catch {}
    if (symlinkCreated) {
      assert.equal(
        detectSensitiveFile(path.join(linkDir, "brand_new_file.txt"), sb.workDir).sensitive,
        true,
        "symlink ancestor resolving into .ssh must be detected as sensitive even for non-existent leaf"
      );
    }

    // diag-log must redact long PEM blocks BEFORE clipping to 240 chars so no key body leaks
    const longPem = `-----BEGIN PRIVATE KEY-----\n${"SECRETKEYBODYLINE1234567890\n".repeat(15)}-----END PRIVATE KEY-----`;
    logDiag("test", "pem_check", { detail: longPem }, { dataDir: sb.dataDir, env: sb.env });
    const rows = readDiagLogs(sb.dataDir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ver, APP_VERSION_LABEL);
    assert.doesNotMatch(rows[0].detail, /SECRETKEYBODYLINE/);
    assert.match(rows[0].detail, /\[REDACTED\]/);

    // diag-log must keep numeric token count telemetry while still dropping credential keys & non-numeric tokens
    logDiag(
      "test",
      "token_key_filter",
      {
        contextTokens: 165432,
        tokens: 120000,
        nested: { cachedTokens: 98000, accessToken: "secret-nested", tokens: "raw-jwt" },
        accessToken: "secret-top",
        oauthTokens: 123,
        token: 999
      },
      { dataDir: sb.dataDir, env: sb.env }
    );
    logDiag(
      "test",
      "token_non_numeric_drop",
      {
        contextTokens: "not-a-number-secret",
        tokens: ["cred-a", "cred-b"]
      },
      { dataDir: sb.dataDir, env: sb.env }
    );
    const allRows = readDiagLogs(sb.dataDir);
    const keepRow = allRows.find((r) => r.event === "token_key_filter");
    assert.equal(keepRow.contextTokens, 165432);
    assert.equal(keepRow.tokens, 120000);
    assert.equal(keepRow.nested.cachedTokens, 98000);
    assert.equal("accessToken" in keepRow, false);
    assert.equal("accessToken" in keepRow.nested, false);
    assert.equal("tokens" in keepRow.nested, false);
    assert.equal("oauthTokens" in keepRow, false);
    assert.equal("token" in keepRow, false);
    const dropRow = allRows.find((r) => r.event === "token_non_numeric_drop");
    assert.equal("contextTokens" in dropRow, false);
    assert.equal("tokens" in dropRow, false);
  } finally {
    sb.cleanup();
  }
});

test("state-db: reads, snapshots, per-file savings budget, WAL/user_version, nested cwd attribution, and prune", () => {
  const sb = makeSandbox("agy-core-db-");
  try {
    withStore(sb.dataDir, (store) => {
      assert.equal(store.db.prepare("PRAGMA wal_autocheckpoint").get().wal_autocheckpoint, 64);
      assert.equal(store.db.prepare("PRAGMA user_version").get().user_version, 3);
      assert.equal(store.db.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 2);
      assert.ok(store.checkpointWal("PASSIVE"));

      // recordFileReadSaving clamps returned_bytes <= raw_bytes and skips 0-saving inserts
      const tinyFile = path.join(sb.workDir, "tiny.mjs");
      fs.writeFileSync(tinyFile, "export const t = 1;\n", "utf8");
      store.recordFileReadSaving({ sessionId: "conv-clamp", kind: "mcp_read_slices", tool: "read_slices", filePath: tinyFile, fileSize: 500, returnedBytes: 600 });
      assert.equal(store.db.prepare("SELECT count(*) AS c FROM savings_events WHERE session_id = 'conv-clamp'").get().c, 0);
      store.recordFileReadSaving({ sessionId: "conv-clamp", kind: "mcp_read_slices", tool: "read_slices", filePath: tinyFile, fileSize: 1000, returnedBytes: 400 });
      store.recordFileReadSaving({ sessionId: "conv-clamp", kind: "mcp_read_slices", tool: "read_slices", filePath: tinyFile, fileSize: 1000, returnedBytes: 900 });
      const clampRow = store.db.prepare("SELECT raw_bytes, returned_bytes, saved_bytes FROM savings_events WHERE session_id = 'conv-clamp'").get();
      assert.equal(clampRow.returned_bytes, 1000);
      assert.equal(clampRow.saved_bytes, 0);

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

      assert.equal(store.bumpSessionTurnSeq("conv-1"), 1);
      assert.equal(store.bumpSessionTurnSeq("conv-1"), 2);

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

      store.upsertSnapshot({
        sessionId: "conv-u",
        absPath: realFile,
        mtimeMs: 1,
        fileSize: 100,
        sha256: "abc",
        content: "old",
        fullReadSeq: 1
      });
      store.unlockFileReadForFailedEdit("conv-u", realFile);
      assert.equal(store.getSnapshot("conv-u", realFile), null);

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

      // Empty model must normalize to "unknown" (PowerShell 5.1 JSON compatibility)
      store.recordSaving({
        sessionId: "conv-empty-model",
        kind: "mcp_run_checks",
        tool: "run_checks",
        rawBytes: 4000,
        returnedBytes: 1000,
        model: ""
      });
      const emptyModelSummary = store.getSavingsSummary("conv-empty-model");
      assert.equal(Object.prototype.hasOwnProperty.call(emptyModelSummary.lifetime.byModel, ""), false);
      assert.ok(emptyModelSummary.lifetime.byModel.unknown);

      // 24h dedup + stale refresh on setSessionModel
      store.setSessionModel("conv-dedup-meta", "gemini-4-neon");
      const backdatedRecent = Date.now() - 60_000;
      store.db.prepare("UPDATE meta SET updated_at_ms = ? WHERE key = ?").run(backdatedRecent, "model:conv-dedup-meta");
      store.setSessionModel("conv-dedup-meta", "gemini-4-neon");
      assert.equal(store.getTimedMeta("model:conv-dedup-meta").updatedAtMs, backdatedRecent);
      const backdatedStale = Date.now() - 25 * 3600 * 1000;
      store.db.prepare("UPDATE meta SET updated_at_ms = ? WHERE key = ?").run(backdatedStale, "model:conv-dedup-meta");
      store.setSessionModel("conv-dedup-meta", "gemini-4-neon");
      assert.ok(store.getTimedMeta("model:conv-dedup-meta").updatedAtMs > backdatedStale + 1000);

      // Per-file read-slice savings budget deducts follow-up slices and resets after /compact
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
      store.recordFileReadSaving({
        sessionId: "conv-budget",
        kind: "mcp_read_slices",
        tool: "read_slices",
        filePath: targetFile,
        fileSize: 30000,
        returnedBytes: 10000
      });
      assert.equal(store.getSavingsSummary("conv-budget").session.savedBytes, 11000);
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
      store.recordFileReadSaving({
        sessionId: "conv-budget",
        kind: "mcp_read_slices",
        tool: "read_slices",
        filePath: targetFile,
        fileSize: 30000,
        returnedBytes: 2000
      });
      assert.equal(store.getSavingsSummary("conv-budget").session.savedBytes, 0);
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

      // deductOnly skips whole-file phantom inserts when no prior guard exists, only counting real slice clipping
      const directFile = path.join(sb.workDir, "direct-slice.sql");
      store.recordFileReadSaving({
        sessionId: "conv-deduct-only",
        kind: "mcp_read_slices",
        tool: "read_slices",
        filePath: directFile,
        fileSize: 46080,
        returnedBytes: 1200,
        deductOnly: true,
        sliceRawBytes: 1200
      });
      assert.equal(store.getSavingsSummary("conv-deduct-only").session.savedBytes, 0);
      store.recordFileReadSaving({
        sessionId: "conv-deduct-only",
        kind: "mcp_read_slices",
        tool: "read_slices",
        filePath: directFile,
        fileSize: 46080,
        returnedBytes: 1200,
        deductOnly: true,
        sliceRawBytes: 5000
      });
      assert.equal(store.getSavingsSummary("conv-deduct-only").session.savedBytes, 3800);
      assert.equal(store.hasActiveFileReadSaving("conv-deduct-only", directFile), true);
      // Promoting a prior smaller deductOnly slice row with a whole-file baseline merges into one row (no duplicate)
      store.recordFileReadSaving({
        sessionId: "conv-deduct-only",
        kind: "read_guard_large",
        tool: "read_file",
        filePath: directFile,
        fileSize: 35000,
        returnedBytes: 12000
      });
      assert.equal(store.getSavingsSummary("conv-deduct-only").session.rawBytes, 35000);
      assert.equal(store.getSavingsSummary("conv-deduct-only").session.returnedBytes, 13200);
      assert.equal(store.getSavingsSummary("conv-deduct-only").session.savedBytes, 21800);
      assert.equal(store.getSessionSavingEvents("conv-deduct-only").length, 1);
      // Deducting the remaining unread budget clears hasActiveFileReadSaving
      store.recordFileReadSaving({
        sessionId: "conv-deduct-only",
        kind: "read_guard_large",
        tool: "read_file",
        filePath: directFile,
        fileSize: 35000,
        returnedBytes: 25000,
        deductOnly: true,
        sliceRawBytes: 0
      });
      assert.equal(store.getSavingsSummary("conv-deduct-only").session.savedBytes, 0);
      assert.equal(store.hasActiveFileReadSaving("conv-deduct-only", directFile), false);

      // Nested workspace attribution prefers more specific child workspace; root "/" ignored
      const monoRoot = path.join(sb.root, "mono");
      const monoPkg = path.join(monoRoot, "pkg-a");
      fs.mkdirSync(monoPkg, { recursive: true });
      store.rememberSessionWorkspace("conv-mono-parent", monoRoot);
      store.rememberSessionWorkspace("conv-mono-child", monoPkg);
      assert.equal(store.findSessionForCwd(monoPkg, { preferredSessionId: "conv-mono-parent" }), "conv-mono-child");
      assert.equal(
        store.findSessionForCwd(path.join(monoPkg, "sub"), { preferredSessionId: "conv-mono-parent" }),
        "conv-mono-child"
      );
      store.rememberSessionWorkspace("conv-root-bad", path.parse(monoRoot).root);
      assert.equal(store.resolveSessionWorkspace("conv-root-bad"), "");

      // Cross-repo read from an active preferred session must NOT misattribute to an idle older session matching targetCwd
      const otherRepo = path.join(sb.root, "other-repo");
      fs.mkdirSync(otherRepo, { recursive: true });
      store.rememberSessionWorkspace("conv-old-other", otherRepo);
      const staleTs = Date.now() - 10 * 60 * 1000;
      store.db.prepare("UPDATE meta SET updated_at_ms = ? WHERE key = ?").run(staleTs, "workspace:conv-old-other");
      store.setMeta("last_active_conv", "conv-mono-parent");
      store.setMeta("last_active_user_at_ms", Date.now());
      assert.equal(
        store.findSessionForCwd(otherRepo, { preferredSessionId: "conv-mono-parent", maxStaleMs: 120_000 }),
        "",
        "stale idle workspace session must yield to active preferred session on cross-repo tool calls"
      );

      // $HOME workspace only matches exact $HOME, never acting as a wildcard ancestor for repos under home
      const fakeHome = path.join(sb.root, "fake-home");
      const fakeRepo = path.join(fakeHome, "repo-under-home");
      fs.mkdirSync(fakeRepo, { recursive: true });
      const homeEnv = { ...sb.env, HOME: fakeHome, USERPROFILE: fakeHome };
      store.rememberSessionWorkspace("conv-home-dir", fakeHome);
      assert.equal(store.findSessionForCwd(fakeHome, { env: homeEnv }), "conv-home-dir");
      assert.equal(
        store.findSessionForCwd(fakeRepo, { env: homeEnv }),
        "",
        "$HOME workspace must not wildcard-match child repositories under home"
      );

      // Worktree paths are normalized consistently on write
      store.recordSaving({
        sessionId: "conv-wt-norm",
        worktree: monoRoot,
        kind: "mcp_run_checks",
        tool: "run_checks",
        rawBytes: 10000,
        returnedBytes: 2000
      });
      const wtRow = store.db.prepare("SELECT worktree FROM savings_events WHERE session_id = ?").get("conv-wt-norm");
      assert.equal(wtRow.worktree, normalizePathKey(monoRoot));

      store.setMeta("island_manual_conv", "conv-1");
      store.setMeta("island_manual_base_view_conv", "conv-base");
      const oldMetaTs = Date.now() - 10 * 86400000;
      store.db.prepare("UPDATE meta SET updated_at_ms = ? WHERE key IN ('island_manual_conv','island_manual_base_view_conv')").run(oldMetaTs);
      // Snapshots use shorter 24h TTL while 3-day-old file_reads remain under 7-day retention
      const snapPruneFile = path.join(sb.workDir, "snap-ttl.mjs");
      store.upsertFileRead({ sessionId: "conv-snap-ttl", absPath: snapPruneFile, mtimeMs: 1, fileSize: 5000, isFull: true, readBytes: 5000, turnSeq: 1, contextTokens: 10000 });
      store.upsertSnapshot({ sessionId: "conv-snap-ttl", absPath: snapPruneFile, mtimeMs: 1, fileSize: 5000, sha256: "s1", content: "old", fullReadSeq: 1 });
      const threeDaysAgo = Date.now() - 3 * 86400000;
      store.db.prepare("UPDATE file_reads SET read_at_ms = ? WHERE session_id = 'conv-snap-ttl'").run(threeDaysAgo);
      store.db.prepare("UPDATE file_snapshots SET full_read_at_ms = ? WHERE session_id = 'conv-snap-ttl'").run(threeDaysAgo);
      store.pruneStale(7, 180);
      assert.equal(store.getSnapshot("conv-snap-ttl", snapPruneFile), null, "3-day snapshot must be pruned under 1-day TTL");
      assert.ok(store.getFileRead("conv-snap-ttl", snapPruneFile), "3-day file_read must survive 7-day prune");
      store.pruneStale(1, 7);
      assert.equal(store.getMeta("island_manual_conv"), "conv-1");
      assert.equal(store.getMeta("island_manual_base_view_conv"), "conv-base");
    });
  } finally {
    sb.cleanup();
  }
});

test("outline extractor, sensitive outline cache skip, and compact unified diff", () => {
  const sb = makeSandbox("agy-core-outline-");
  try {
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

    // Tightened JSON key outline captures top-level keys without deeply nested noise
    const jsonSample = JSON.stringify({ name: "pkg", scripts: { deep: { leaf: 1 } } }, null, 2);
    const jsonOutline = buildOutline(jsonSample, "package.json");
    assert.match(jsonOutline, /"name"/);
    assert.match(jsonOutline, /"scripts"/);
    assert.doesNotMatch(jsonOutline, /"leaf"/);

    // Long Markdown outline is byte-capped so guard responses stay compact
    const manyHeadings = Array.from({ length: 80 }, (_, i) => `## Section ${i + 1}: ${"Detailed Heading Text ".repeat(3)}`).join("\n\nbody\n\n");
    const cappedMdOutline = buildOutline(manyHeadings, "guide.md");
    assert.ok(Buffer.byteLength(cappedMdOutline, "utf8") <= 3072, `outline should stay <=3KB, got ${Buffer.byteLength(cappedMdOutline, "utf8")}`);
    assert.match(cappedMdOutline, /more symbols omitted/);

    // Sensitive file outline must NOT be persisted into outline_cache
    const secretFile = path.join(sb.workDir, ".env.custom");
    fs.writeFileSync(secretFile, "export const tok = 'ghp_abcdefghijklmnopqrstuvwxyz123456';\n", "utf8");
    const st = fs.statSync(secretFile);
    withStore(sb.dataDir, (store) => {
      const out = getOrBuildCachedOutline(store, secretFile, st, { outlineDb: true, secretRedaction: true }, { sensitive: true });
      assert.doesNotMatch(out, /ghp_abcdef/);
      assert.equal(store.getCachedOutline(secretFile, st.mtimeMs, st.size), null);
    });

    const oldText = Array.from({ length: 40 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const newText = oldText.replace("const line20 = 20;", "const line20 = 2000;");
    const diff = buildCompactUnifiedDiff(oldText, newText, { label: "sample.js" });
    assert.equal(diff.changed, true);
    assert.equal(diff.truncated, false);
    assert.match(diff.diff, /-const line20 = 20;/);
    assert.match(diff.diff, /\+const line20 = 2000;/);

    const multiNew = newText.replace("const line35 = 35;", "const line35 = 3500;");
    const multiDiff = buildCompactUnifiedDiff(oldText, multiNew, { contextLines: 2, label: "multi.js" });
    assert.equal(multiDiff.changed, true);
    assert.match(multiDiff.diff, / const line21 = 21;\n const line22 = 22;/);
  } finally {
    sb.cleanup();
  }
});

test("cli-rules identifies filterable commands, compacts diffs/45-line tail, and expands tilde in cat guard", () => {
  // CSI + OSC (hyperlink via BEL, title via ST) are stripped; unterminated OSC is left intact in linear time
  assert.equal(stripAnsi("\x1b]8;;https://example.com\x07link\x1b]8;;\x07 \x1b[1mbold\x1b[0m \x1b]0;title\x1b\\done"), "link bold done");
  const unterminated = `a\x1b]${"\x1b]x".repeat(20000)}`;
  assert.equal(stripAnsi(unterminated), unterminated);
  assert.equal(shouldFilterCommand("git diff").match, true);
  assert.equal(shouldFilterCommand("git diff -- src/app.js").match, false);
  assert.equal(shouldFilterCommand("git status -s").match, false);
  assert.equal(shouldFilterCommand("git status -sb").match, false);
  assert.equal(shouldFilterCommand("git status -sbu").match, false);
  assert.equal(shouldFilterCommand("git status -s -v").match, true);
  assert.equal(shouldFilterCommand("git status --short --verbose").match, true);
  assert.equal(shouldFilterCommand("git diff --stat -p").match, true);
  assert.equal(shouldFilterCommand("git status -sb; git log -n 10 --oneline").match, false);
  assert.equal(shouldFilterCommand("git status -sb && npm test").rule, "node-test");
  assert.equal(shouldFilterCommand("git log -n 10 --oneline").match, false);
  assert.equal(shouldFilterCommand("git log -n 10").match, false);
  assert.equal(shouldFilterCommand("git log -n 10 -p").match, true);
  assert.equal(shouldFilterCommand("git log -n 8 --format='%h %ai %s'").match, false);
  assert.equal(shouldFilterCommand("git log -n 5 --pretty=short").match, false);
  assert.equal(shouldFilterCommand("git log").match, true);
  assert.equal(shouldFilterCommand("cd app;\nnpm test").match, false);
  assert.equal(shouldFilterCommand("npm version minor --no-git-tag-version; npm test").match, false);
  assert.equal(shouldFilterCommand("npm test && git push").match, false);
  assert.equal(shouldFilterCommand("docker logs -f app").match, false);
  assert.equal(shouldFilterCommand("vitest").match, false);
  assert.equal(shouldFilterCommand("vitest run").match, true);
  assert.equal(shouldFilterCommand('git commit -m "fix git diff"').match, false);
  assert.equal(shouldFilterCommand("git status && npm test").rule, "node-test");
  assert.equal(shouldFilterCommand("npm test").match, true);
  assert.equal(shouldFilterCommand("git diff | head -n 20").match, false);
  assert.equal(shouldFilterCommand("echo hello > out.txt").match, false);

  // compactTestOrBuildLog captures TypeError and preserves tail on non-zero exit even when earlier lines say "passed"
  const crashLog = [
    "step 1 passed",
    ...Array.from({ length: 180 }, (_, i) => `ok line ${i} ${".".repeat(50)}`),
    "TypeError: cannot read properties of undefined",
    "    at run (src/app.mjs:42:5)"
  ].join("\n");
  const crashCompacted = compactCliOutput(crashLog, { rule: "node-test", maxBytes: 3000, exitCode: 1 });
  assert.equal(crashCompacted.compacted, true);
  assert.match(crashCompacted.text, /--- Failures \/ Errors ---/);
  assert.match(crashCompacted.text, /TypeError/);

  // Zero-exit logs with incidental error keywords use a neutral section header instead of Failures / Errors
  const okWithKeywordLog = [
    ...Array.from({ length: 140 }, (_, i) => `✔ test ${i}: handles error path gracefully ${".".repeat(40)}`),
    "ℹ tests 140",
    "ℹ pass 140",
    "ℹ fail 0"
  ].join("\n");
  const okCompacted = compactCliOutput(okWithKeywordLog, { rule: "node-test", maxBytes: 2400, exitCode: 0 });
  assert.equal(okCompacted.compacted, true);
  assert.match(okCompacted.text, /--- Key Matches ---/);
  assert.doesNotMatch(okCompacted.text, /--- Failures \/ Errors ---/);

  const bigDiff =
    "diff --git a/src/a.js b/src/a.js\n@@ -1,5 +1,5 @@\n" +
    Array.from({ length: 500 }, (_, i) => `+const v${i} = "${"x".repeat(40)}";`).join("\n");
  const compacted = compactCliOutput(bigDiff, { rule: "git-diff", maxBytes: 4000 });
  assert.equal(compacted.compacted, true);
  assert.ok(compacted.returnedBytes <= 4000);
  assert.match(compacted.text, /src\/a\.js/);

  const lines45 = Array.from({ length: 45 }, (_, i) => `line-${i + 1}-${"x".repeat(70)}`).join("\n");
  const compacted45 = compactCliOutput(lines45, { rule: "git-log", maxBytes: 3200 });
  assert.equal(compacted45.compacted, true);
  assert.match(compacted45.text, /line-45-/);

  assert.ok(detectUnboundedFileDump("cat big.js", "/tmp"));
  assert.equal(detectUnboundedFileDump('cat "my big file.js"', "/tmp")?.rawTarget, "my big file.js");
  assert.ok(detectUnboundedFileDump("Get-Content big.js", "/tmp"));
  assert.equal(detectUnboundedFileDump("cat big.js | head -n 50", "/tmp"), null);
  assert.equal(detectUnboundedFileDump("Get-Content big.js -TotalCount 20", "/tmp"), null);
  const tildeDump = detectUnboundedFileDump("cat ~/.ssh/id_rsa", "/tmp");
  assert.ok(tildeDump);
  assert.equal(detectSensitiveFile(tildeDump.resolvedPath).sensitive, true);
});

test("summary-meta parses pbtxt octal UTF-8, Emoji pairs, JSON workspace_uris, and >18KB subagent heads", () => {
  const sb = makeSandbox("agy-core-meta-");
  try {
    const annDir = path.join(sb.agyDir, "annotations");
    fs.mkdirSync(annDir, { recursive: true });
    fs.writeFileSync(path.join(annDir, "conv-octal.pbtxt"), 'title:"\\346\\265\\213\\350\\257\\225标题"\n', "utf8");
    assert.equal(readConversationMeta("conv-octal", { env: sb.env, dataDir: sb.dataDir }).title, "测试标题");

    fs.writeFileSync(path.join(annDir, "conv-emoji.pbtxt"), 'title: "🚀 发布检查"\n', "utf8");
    assert.equal(readConversationMeta("conv-emoji", { env: sb.env, dataDir: sb.dataDir }).title, "🚀 发布检查");

    seedSummariesDb(sb.agyDir, [
      { id: "conv-json-ws", title: "Test Session", workspaceUris: JSON.stringify(["file:///tmp/project-alpha"]) }
    ]);
    const meta = readConversationMeta("conv-json-ws", { env: sb.env, dataDir: sb.dataDir });
    assert.equal(meta.workspaceName, "project-alpha");
    assert.equal(meta.title, "Test Session");

    const hugeSubPrompt = "x".repeat(20_000);
    const subPath = writeFakeTranscript(sb.agyDir, "conv-sub-huge", [
      {
        step_index: 1,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: new Date().toISOString(),
        content: `[Message] sender=conv-main-pin recipient=conv-sub-huge ${hugeSubPrompt}`
      }
    ]);
    const headDet = detectSubagentFromTranscriptHead(subPath, { env: sb.env, dataDir: sb.dataDir });
    assert.equal(headDet.isSubagent, true);
    assert.equal(headDet.parentConversationId, "conv-main-pin");

    // SessionStart SYSTEM_SDK step_index:0 must not blind subagent detection on step_index:1
    const subAfterSdkPath = writeFakeTranscript(sb.agyDir, "conv-sub-after-sdk", [
      {
        step_index: 0,
        source: "SYSTEM_SDK",
        type: "SYSTEM_MESSAGE",
        created_at: new Date().toISOString(),
        content: "The following system message was injected by a SessionStart hook:\n[agy-pulse workspace] demo: src/"
      },
      {
        step_index: 1,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: new Date().toISOString(),
        content: "[Message] timestamp=2026-12-08T07:00:49Z sender=conv-main-pin priority=MESSAGE_PRIORITY_HIGH content=inspect"
      }
    ]);
    const sdkSubDet = detectSubagentFromTranscriptHead(subAfterSdkPath, { env: sb.env, dataDir: sb.dataDir });
    assert.equal(sdkSubDet.isSubagent, true);
    assert.equal(sdkSubDet.parentConversationId, "conv-main-pin");
    assert.equal(sdkSubDet.hasHumanInput, false);

    // 0-byte or SDK-only transcript must NOT mark conversation as verifiedMain
    const emptyDir = path.join(sb.agyDir, "brain", "conv-empty-start", ".system_generated", "logs");
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyPath = path.join(emptyDir, "transcript.jsonl");
    fs.writeFileSync(emptyPath, "", "utf8");
    const emptyDet = detectSubagentFromTranscriptHead(emptyPath, { env: sb.env, dataDir: sb.dataDir });
    assert.equal(emptyDet.isSubagent, false);
    assert.equal(emptyDet.hasHumanInput, false);
    assert.equal(emptyDet.hasNonSdkLine, false);
    assert.equal(readConversationMeta("conv-empty-start", { env: sb.env, dataDir: sb.dataDir, transcriptPath: emptyPath }).verifiedMain, false);

    // Transcript with USER_INPUT marks verifiedMain: true
    const humanPath = writeFakeTranscript(sb.agyDir, "conv-human-main", [
      { step_index: 0, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", created_at: new Date().toISOString(), content: "[agy-pulse workspace] demo" },
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date().toISOString(), content: "hello" }
    ]);
    const humanMeta = readConversationMeta("conv-human-main", { env: sb.env, dataDir: sb.dataDir, transcriptPath: humanPath });
    assert.equal(humanMeta.isSubagent, false);
    assert.equal(humanMeta.verifiedMain, true);

    // pbtxt last_user_view_time parsing + raw_summary protobuf fork metadata (field 7 + field 24)
    const encodeVarint = (n) => {
      const out = [];
      let v = BigInt(n);
      while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
      }
      out.push(Number(v));
      return Buffer.from(out);
    };
    const encodeLenField = (fieldNum, payload) =>
      Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload]);
    const forkSec = 1796719792;
    const forkNanos = 597000000;
    const tsPayload = Buffer.concat([
      encodeVarint((1 << 3) | 0),
      encodeVarint(forkSec),
      encodeVarint((2 << 3) | 0),
      encodeVarint(forkNanos)
    ]);
    const parentUuid = "db090174-e510-4374-96a7-5abb620a9b92";
    const rawForkProto = Buffer.concat([
      encodeLenField(7, tsPayload),
      encodeLenField(24, Buffer.from(parentUuid, "utf8"))
    ]);
    const parsedFork = parseRawSummaryForkMeta(rawForkProto);
    assert.equal(parsedFork.createdAtMs, forkSec * 1000 + 597);
    assert.equal(parsedFork.forkedFromConversationId, parentUuid);
    assert.deepEqual(parseRawSummaryForkMeta(Buffer.from([0x3a, 0xff, 0x01])), { createdAtMs: 0, forkedFromConversationId: "" });

    const viewSec = 1796722561;
    fs.writeFileSync(
      path.join(annDir, "conv-fork-child.pbtxt"),
      `title:"乐乐剧本V1.3" last_user_view_time:{seconds:${viewSec} nanos:288000000} pinned:true\n`,
      "utf8"
    );
    const childTx = writeFakeTranscript(sb.agyDir, "conv-fork-child", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(forkSec * 1000 - 60000).toISOString(), content: "hi" }
    ]);
    const newerInputTx = writeFakeTranscript(sb.agyDir, "conv-newer-input", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date((viewSec - 120) * 1000).toISOString(), content: "msg" }
    ]);
    seedSummariesDb(sb.agyDir, [
      {
        id: "conv-fork-child",
        title: "乐乐剧本V1.3",
        workspaceUris: JSON.stringify(["file:///tmp/drama-studio"]),
        lastUserInputTime: new Date((viewSec - 500) * 1000).toISOString(),
        lastModifiedTime: new Date((viewSec - 500) * 1000).toISOString(),
        rawSummary: rawForkProto
      },
      {
        id: "conv-newer-input",
        title: "Newer Msg",
        workspaceUris: JSON.stringify(["file:///tmp/other"]),
        lastUserInputTime: new Date((viewSec - 120) * 1000).toISOString(),
        lastModifiedTime: new Date((viewSec - 120) * 1000).toISOString()
      }
    ]);
    const forkMeta = readConversationMeta("conv-fork-child", { env: sb.env, dataDir: sb.dataDir, transcriptPath: childTx });
    assert.equal(forkMeta.forkedFromConversationId, parentUuid);
    assert.equal(forkMeta.createdAtMs, forkSec * 1000 + 597);
    assert.equal(forkMeta.lastUserViewAtMs, viewSec * 1000 + 288);

    const recent = listRecentMainConversations({ limit: 5, env: sb.env, dataDir: sb.dataDir });
    assert.equal(recent[0].conversationId, "conv-fork-child");
    assert.equal(recent[0].lastUserViewAtMs, viewSec * 1000 + 288);
    assert.ok(newerInputTx);

    // listRecentActiveConversationIds prioritizes running conversations (including subagents) over idle ones
    seedSummariesDb(sb.agyDir, [
      {
        id: "conv-sub-running",
        parentId: "conv-fork-child",
        nestingDepth: 1,
        status: "CASCADE_RUN_STATUS_RUNNING",
        lastModifiedTime: new Date((viewSec - 900) * 1000).toISOString()
      }
    ]);
    const activeIds = listRecentActiveConversationIds({ limit: 5, env: sb.env });
    assert.equal(activeIds[0], "conv-sub-running");
    assert.ok(activeIds.includes("conv-newer-input"));
  } finally {
    sb.cleanup();
  }
});

test("summary-meta: locked summaries DB is never cached, schema cols are not poisoned, and failures back off per dbStamp", async () => {
  const sb = makeSandbox();
  try {
    const nowIso = new Date().toISOString();
    writeFakeTranscript(sb.agyDir, "conv-locked", [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: nowIso, content: "locked" }
    ]);
    seedSummariesDb(sb.agyDir, [{ id: "conv-locked", title: "Locked Task", lastModifiedTime: nowIso, lastUserInputTime: nowIso }]);
    const dbPath = path.join(sb.agyDir, "conversation_summaries.db");
    const stampBefore = getSummariesDbStamp(sb.agyDir);

    const DatabaseSync = getDatabaseSync();
    const locker = new DatabaseSync(dbPath);
    let lockedMeta;
    let lockedRecent;
    let lockedMain;
    let backoffElapsed = 0;
    locker.exec("BEGIN EXCLUSIVE");
    try {
      // First read hits SQLITE_BUSY (schema PRAGMA included) after the busy timeout
      lockedMeta = readConversationMeta("conv-locked", { env: sb.env, dataDir: sb.dataDir });
      // Same dbStamp inside the backoff window: root is skipped without waiting on the busy timeout again
      const t0 = Date.now();
      lockedRecent = listRecentActiveConversationIds({ limit: 5, env: sb.env });
      lockedMain = listRecentMainConversations({ limit: 5, env: sb.env, dataDir: sb.dataDir });
      backoffElapsed = Date.now() - t0;
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }
    assert.equal(lockedMeta.foundInSummaries, false);
    assert.deepEqual(lockedRecent, []);
    assert.deepEqual(lockedMain, []);
    assert.ok(backoffElapsed < 200, `backoff should skip busy wait, took ${backoffElapsed}ms`);

    // No write happened, so dbStamp is unchanged: only the missing cache entry lets fresh data through
    assert.equal(getSummariesDbStamp(sb.agyDir), stampBefore);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const meta = readConversationMeta("conv-locked", { env: sb.env, dataDir: sb.dataDir });
    assert.equal(meta.foundInSummaries, true);
    assert.equal(meta.title, "Locked Task", "schema column cache must not be poisoned by a busy PRAGMA");
    assert.deepEqual(listRecentActiveConversationIds({ limit: 5, env: sb.env }), ["conv-locked"]);
    const mainAfter = listRecentMainConversations({ limit: 5, env: sb.env, dataDir: sb.dataDir });
    assert.equal(mainAfter.length, 1);
    assert.equal(mainAfter[0].conversationId, "conv-locked");
    assert.equal(mainAfter[0].title, "Locked Task");

    // Once a lastKnownGood snapshot exists, transient DB busy returns the snapshot instead of []
    // and skips fallback brain scanning while still refreshing once the lock releases.
    const locker2 = new DatabaseSync(dbPath);
    locker2.exec("BEGIN EXCLUSIVE");
    try {
      const busyMeta = readConversationMeta("conv-locked", { env: sb.env, dataDir: sb.dataDir });
      // Read a brand-new uncached id to trigger backoff on this stamp, then check list fallbacks
      const busyUncached = readConversationMeta("conv-never-seen", { env: sb.env, dataDir: sb.dataDir });
      assert.equal(busyUncached.hadDbError, true);
      assert.equal(isSummariesDbBusyForRoot(sb.agyDir), true);
      assert.equal(findTranscriptForConversation("", { exactOnly: false, env: sb.env }), null);
      assert.equal(busyMeta.foundInSummaries, true, "existing stamp cache remains valid");
      const fallbackActive = listRecentActiveConversationIds({ limit: 5, env: sb.env });
      const fallbackMain = listRecentMainConversations({ limit: 5, env: sb.env, dataDir: sb.dataDir });
      assert.deepEqual(fallbackActive, ["conv-locked"]);
      assert.equal(fallbackMain.length, 1);
      assert.equal(fallbackMain[0].conversationId, "conv-locked");
    } finally {
      locker2.exec("ROLLBACK");
      locker2.close();
    }

    // Schema without parent_conversation_id column (conversation_parents table only) must not trigger failure backoff
    const sbLegacy = makeSandbox("agy-legacy-schema-");
    try {
      const legacyDbPath = path.join(sbLegacy.agyDir, "conversation_summaries.db");
      const ldb = new DatabaseSync(legacyDbPath);
      ldb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          last_modified_time TEXT
        );
        CREATE TABLE conversation_parents (
          conversation_id TEXT,
          parent_id TEXT
        );
        INSERT INTO conversation_parents (conversation_id, parent_id) VALUES ('child-only-table', 'parent-legacy');
      `);
      ldb.close();
      const kids = listChildConversationIds("parent-legacy", { env: sbLegacy.env });
      assert.deepEqual(kids, ["child-only-table"]);
      assert.equal(isSummariesDbBusyForRoot(sbLegacy.agyDir), false);
    } finally {
      sbLegacy.cleanup();
    }
  } finally {
    sb.cleanup();
  }
});

test("file budgets keep excess reads across promotion, isolate file versions and preserve v2 history", () => {
  const sb = makeSandbox("agy-budget-v3-");
  try {
    const args = { sessionId: "window", filePath: path.join(sb.workDir, "rows.js"), fileSize: 46080, kind: "read_guard_large" };
    withStore(sb.dataDir, (s) => {
      const read = (ret, opts = {}) => s.recordFileReadSaving({ ...args, fileVersion: "first", returnedBytes: ret, ...opts });
      read(20000, { deductOnly: true, sliceRawBytes: 22500 });
      assert.equal(read(15000, { deductOnly: true }), 2500);
      assert.equal(read(15000, { deductOnly: true }), 0);
      read(93);
      assert.equal(s.getSavingsSummary("window").session.savedBytes, 0);
      assert.equal(s.db.prepare("SELECT total_returned FROM file_read_budgets").get().total_returned, 50093);
      read(5000, { fileVersion: "second" });
      assert.equal(s.getSavingsSummary("window").session.savedBytes, 41080);
      s.invalidateFileRead("window", args.filePath);
      assert.equal(s.hasActiveFileReadSaving("window", args.filePath), false);
      read(4000, { fileVersion: "second" });
      assert.equal(s.getSavingsSummary("window").session.savedBytes, 83160);
      // Simulate the v2 schema with pre-existing events.
      s.db.exec("DROP TABLE file_read_budgets; PRAGMA user_version=2");
    });
    withStore(sb.dataDir, (s) => {
      assert.equal(s.db.prepare("PRAGMA user_version").get().user_version, 3);
      assert.equal(s.getSavingsSummary("window").session.savedBytes, 83160);
      assert.equal(s.hasActiveFileReadSaving("window", args.filePath), false);
      s.recordFileReadSaving({ ...args, fileVersion: "second", returnedBytes: 3000 });
      assert.equal(s.getSavingsSummary("window").session.savedBytes, 126240);
      assert.equal(s.invalidateSessionReads("window", { compactionStep: 12 }), true);
      assert.equal(s.invalidateSessionReads("window", { compactionStep: 12 }), false);
      assert.equal(s.db.prepare("SELECT count(*) AS n FROM file_read_budgets").get().n, 0);
    });
  } finally {
    sb.cleanup();
  }
});

test("unbudgeted read deductions do not request the SQLite writer lock", () => {
  const sb = makeSandbox("agy-read-lock-");
  try {
    withStore(sb.dataDir, (s) => {
      const Database = getDatabaseSync();
      const writer = new Database(s.dbPath);
      const fields = {
        sessionId: "no-budget", filePath: path.join(sb.workDir, "small.txt"),
        fileSize: 12000, kind: "read_guard_large", returnedBytes: 12, deductOnly: true
      };
      s.db.exec("PRAGMA busy_timeout=1");
      try {
        writer.exec("BEGIN IMMEDIATE");
        assert.equal(s.recordFileReadSaving(fields), 0);
        assert.equal(s.recordFileReadSaving({ ...fields, sliceRawBytes: 12 }), 0);
        assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM file_read_budgets").get().n, 0);
      } finally {
        writer.close();
      }
      // A first clipped slice can open a budget. Reads after exhaustion still count.
      s.recordFileReadSaving({ ...fields, sliceRawBytes: 50 });
      assert.equal(s.recordFileReadSaving({ ...fields, returnedBytes: 60 }), 38);
      assert.equal(s.recordFileReadSaving(fields), 0);
      assert.equal(s.db.prepare("SELECT total_returned FROM file_read_budgets").get().total_returned, 84);
    });
  } finally {
    sb.cleanup();
  }
});
