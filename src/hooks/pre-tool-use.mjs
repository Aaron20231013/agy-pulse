import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findTranscriptForConversation, inspectTranscriptReadState } from "../core/cache-analyzer.mjs";
import { detectUnboundedFileDump, shouldFilterCommand } from "../core/cli-rules.mjs";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { buildOutline } from "../core/outline.mjs";
import { detectSensitiveFile, normalizeUserPath } from "../core/security.mjs";
import { StateStore } from "../core/state-db.mjs";
import { readConversationMeta } from "../core/summary-meta.mjs";
import { buildCompactUnifiedDiff } from "../core/text-diff.mjs";
import { readHookStdin, resolveHookContext, writeHookOutput } from "./runtime.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_FILTER_SCRIPT = path.join(THIS_DIR, "cli-filter.mjs");
const MAX_OUTLINE_BYTES = 2 * 1024 * 1024;

const NOISE_EXTS = new Set([".lock", ".map", ".svg", ".csv", ".tsv", ".log", ".har", ".snap"]);
const NOISE_NAMES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "cargo.lock", "poetry.lock", "composer.lock"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const BINARY_MEDIA_EXTS = new Set([...IMAGE_EXTS, ".pdf", ".mp4", ".mov", ".mp3", ".wav", ".zip", ".gz", ".tar", ".wasm"]);

function formatPreToolVerdict(verdict, ctx) {
  const v = verdict && typeof verdict === "object" ? verdict : { decision: "allow" };
  if (ctx.isBridge) {
    if (v.decision === "deny") {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: v.reason || "Blocked by agy-pulse"
        }
      };
    }
    if (v.overwrite) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { ...ctx.toolInput, ...v.overwrite },
          ...(v.additionalContext ? { additionalContext: v.additionalContext } : {})
        }
      };
    }
    return {};
  }
  // Antigravity native PreToolUse contract: always include explicit decision
  if (v.decision === "deny") {
    return { decision: "deny", reason: v.reason || "Blocked by agy-pulse" };
  }
  if (v.overwrite) {
    return { decision: "allow", overwrite: v.overwrite };
  }
  return { decision: "allow" };
}

function deny(reason) {
  return { decision: "deny", reason };
}

function allowWithUpdate(overwrite, additionalContext = "") {
  return { decision: "allow", overwrite, additionalContext };
}

function isMinifiedHead(absPath) {
  let fd;
  try {
    fd = fs.openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n < 2000) return false;
    const sample = buf.subarray(0, n).toString("utf8");
    const lines = sample.split(/\r?\n/);
    return lines.some((l) => l.length >= 2000);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function isNoiseFile(absPath, fileSize = 0) {
  const base = path.basename(absPath).toLowerCase();
  if (NOISE_NAMES.has(base)) return true;
  if (/\.min\.(?:js|css)$/i.test(base)) return true;
  const ext = path.extname(base);
  if (NOISE_EXTS.has(ext)) return true;
  if ((ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".css") && fileSize >= 16384) {
    return isMinifiedHead(absPath);
  }
  return false;
}

function isExempt(absPath, cfg) {
  const ext = path.extname(absPath).toLowerCase();
  if (Array.isArray(cfg.exemptExtensions) && cfg.exemptExtensions.some((e) => e.toLowerCase() === ext)) {
    return true;
  }
  const slash = absPath.replace(/\\/g, "/").toLowerCase();
  if (Array.isArray(cfg.exemptPaths) && cfg.exemptPaths.some((p) => slash.includes(String(p).replace(/\\/g, "/").toLowerCase()))) {
    return true;
  }
  return false;
}

function measureHeadBytes(absPath, maxLines, fileSize) {
  const fallback = Math.min(fileSize, maxLines * 64);
  if (!absPath || maxLines <= 0 || fileSize <= 0) return fallback;
  const readCap = Math.min(fileSize, 128 * 1024);
  let fd;
  try {
    fd = fs.openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(readCap);
    const n = fs.readSync(fd, buf, 0, readCap, 0);
    let lines = 0;
    for (let i = 0; i < n; i++) {
      if (buf[i] === 0x0a) {
        lines += 1;
        if (lines >= maxLines) return i + 1;
      }
    }
    return n < fileSize ? Math.min(fileSize, n) : fileSize;
  } catch {
    return fallback;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function getOrBuildOutline(store, absPath, st, cfg) {
  if (st.size > MAX_OUTLINE_BYTES) {
    return `## Outline: ${path.basename(absPath)} (${(st.size / 1024 / 1024).toFixed(1)} MB — too large for full outline; use batch_search or targeted read_slices)`;
  }
  if (cfg.outlineDb !== false) {
    try {
      const cached = store.getCachedOutline(absPath, st.mtimeMs, st.size);
      if (cached) return cached;
    } catch {}
  }
  try {
    const content = fs.readFileSync(absPath, "utf8");
    const outline = buildOutline(content, absPath);
    if (cfg.outlineDb !== false) {
      try {
        store.setCachedOutline(absPath, st.mtimeMs, st.size, outline);
      } catch {}
    }
    return outline;
  } catch {
    return "";
  }
}

function quoteShellArg(s) {
  if (process.platform === "win32") {
    // PowerShell single-quoted literals disable all $var / $(...) / backtick expansion
    return `'${String(s).replace(/'/g, "''")}'`;
  }
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function handleRunCommand(ctx, cfg, store) {
  const cmdKey = "CommandLine" in ctx.toolInput ? "CommandLine" : "command";
  const rawCmd = String(ctx.toolInput[cmdKey] || "").trim();
  if (!rawCmd) return {};
  const cmdCwd = String(ctx.toolInput.Cwd || ctx.toolInput.cwd || ctx.toolInput.workdir || ctx.cwd || process.cwd()).trim();

  // 1. Unbounded shell file dump guard (cat / type / Get-Content) + sensitive file check
  const dump = detectUnboundedFileDump(rawCmd, cmdCwd);
  if (dump) {
    if (cfg.sensitiveFileGuard !== "off") {
      const sens = detectSensitiveFile(dump.resolvedPath, cmdCwd);
      if (sens.sensitive) {
        logDiag(
          "hook",
          "pre_tool_action",
          {
            action: cfg.sensitiveFileGuard === "deny" ? "deny" : "warn",
            kind: "sensitive_file_guard",
            tool: "run_command",
            sessionId: ctx.sessionId,
            target: path.basename(dump.resolvedPath),
            reason: sens.reason
          },
          { level: "warn" }
        );
        if (cfg.sensitiveFileGuard === "deny") {
          return deny(`[agy-pulse] Blocked \`${dump.tool}\` on ${sens.reason}: ${path.basename(dump.resolvedPath)} (sensitiveFileGuard=deny).`);
        }
      }
    }
    if (cfg.readGuard !== false && fs.existsSync(dump.resolvedPath)) {
      try {
        const st = fs.statSync(dump.resolvedPath);
        const dumpExt = path.extname(dump.resolvedPath).toLowerCase();
        if (st.isFile() && st.size > cfg.shellDumpMaxBytes && !BINARY_MEDIA_EXTS.has(dumpExt) && !isExempt(dump.resolvedPath, cfg)) {
          const outline = getOrBuildOutline(store, dump.resolvedPath, st, cfg);
          const outBytes = Buffer.byteLength(outline, "utf8");
          store.recordFileReadSaving({
            sessionId: ctx.sessionId,
            worktree: cmdCwd,
            kind: "shell_dump_guard",
            tool: "run_command",
            filePath: dump.resolvedPath,
            fileSize: st.size,
            returnedBytes: outBytes
          });
          logDiag("hook", "pre_tool_action", {
            action: "deny",
            kind: "shell_dump_guard",
            tool: "run_command",
            sessionId: ctx.sessionId,
            target: path.basename(dump.resolvedPath),
            rawBytes: st.size,
            returnedBytes: outBytes
          });
          return deny(
            `[agy-pulse] Blocked unbounded \`${dump.tool}\` on ${(st.size / 1024).toFixed(1)} KB file (${path.basename(dump.resolvedPath)}). Use \`read_slices\` with targeted line ranges instead.\n${outline}`
          );
        }
      } catch {}
    }
  }

  // 2. Transparent CLI filter rewrite
  if (cfg.cliFilter !== false) {
    const match = shouldFilterCommand(rawCmd);
    if (match.match) {
      const b64 = Buffer.from(rawCmd, "utf8").toString("base64");
      const parts = [
        quoteShellArg(process.execPath),
        quoteShellArg(CLI_FILTER_SCRIPT),
        "--b64",
        quoteShellArg(b64),
        "--rule",
        quoteShellArg(match.rule),
        "--sid",
        quoteShellArg(ctx.sessionId),
        "--cwd",
        quoteShellArg(cmdCwd)
      ];
      const rewritten = process.platform === "win32" ? `& ${parts.join(" ")}` : parts.join(" ");
      logDiag("hook", "pre_tool_action", {
        action: "rewrite",
        kind: "cli_filter",
        rule: match.rule,
        tool: "run_command",
        sessionId: ctx.sessionId
      });
      return allowWithUpdate({ ...ctx.toolInput, [cmdKey]: rewritten });
    }
  }

  return {};
}

function syncTranscriptState(ctx, store) {
  let latestContextTokens = store.getSessionContextTokens(ctx.sessionId);
  if (!ctx.conversationId) return { latestContextTokens };
  const found = findTranscriptForConversation(ctx.conversationId, { exactOnly: true });
  if (!found) return { latestContextTokens };
  const state = inspectTranscriptReadState(found.transcriptPath);
  if (state.latestContextTokens > 0) {
    latestContextTokens = state.latestContextTokens;
    store.setSessionContextTokens(ctx.sessionId, latestContextTokens);
  }
  if (state.compactionStep >= 0) {
    const seenKey = `compaction_step:${ctx.sessionId}`;
    const seen = Number(store.getMeta(seenKey, -1));
    if (state.compactionStep > seen) {
      store.invalidateSessionReads(ctx.sessionId, { clearSnapshots: true });
      store.setMeta(seenKey, state.compactionStep);
    }
  }
  for (const failed of state.failedEdits) {
    const p = typeof failed === "string" ? failed : failed?.path;
    const failedAtMs = typeof failed === "object" ? Number(failed?.failedAtMs || 0) : 0;
    const abs = normalizeUserPath(p, ctx.cwd);
    if (abs) store.unlockFileReadForFailedEdit(ctx.sessionId, abs, failedAtMs);
  }
  return { latestContextTokens };
}

function handleReadFile(ctx, cfg, store) {
  const pathKey = "Path" in ctx.toolInput ? "Path" : "AbsolutePath" in ctx.toolInput ? "AbsolutePath" : "path";
  const rawPath = String(ctx.toolInput[pathKey] || "").trim();
  if (!rawPath) return {};

  const absPath = normalizeUserPath(rawPath, ctx.cwd);
  if (!absPath || !fs.existsSync(absPath)) return {};

  let st;
  try {
    st = fs.statSync(absPath);
    if (!st.isFile()) return {};
  } catch {
    return {};
  }

  // Sensitive file guard (check both raw lexical path and realpath via detectSensitiveFile)
  if (cfg.sensitiveFileGuard !== "off") {
    const sens = detectSensitiveFile(rawPath, ctx.cwd);
    if (sens.sensitive) {
      logDiag(
        "hook",
        "pre_tool_action",
        {
          action: cfg.sensitiveFileGuard === "deny" ? "deny" : "warn",
          kind: "sensitive_file_guard",
          tool: ctx.toolName,
          sessionId: ctx.sessionId,
          target: path.basename(absPath),
          reason: sens.reason
        },
        { level: "warn" }
      );
      if (cfg.sensitiveFileGuard === "deny") {
        return deny(`[agy-pulse] Blocked reading ${sens.reason}: ${path.basename(absPath)} (sensitiveFileGuard=deny).`);
      }
    }
  }

  const ext = path.extname(absPath).toLowerCase();
  const { latestContextTokens } = syncTranscriptState(ctx, store);
  let isSubagent = Boolean(ctx.isSubagent);
  if (!isSubagent && ctx.conversationId && IMAGE_EXTS.has(ext) && latestContextTokens >= cfg.imageGuardMinContextTokens) {
    const found = findTranscriptForConversation(ctx.conversationId, { exactOnly: true });
    isSubagent = readConversationMeta(ctx.conversationId, { transcriptPath: found?.transcriptPath || "" }).isSubagent;
  }

  // Multimodal image cache hygiene guard in main high-context sessions
  if (
    IMAGE_EXTS.has(ext) &&
    !isSubagent &&
    cfg.imageGuardMinContextTokens > 0 &&
    latestContextTokens >= cfg.imageGuardMinContextTokens
  ) {
    logDiag(
      "hook",
      "pre_tool_action",
      {
        action: "deny",
        kind: "image_guard",
        tool: ctx.toolName,
        sessionId: ctx.sessionId,
        target: path.basename(absPath),
        contextTokens: latestContextTokens
      },
      { level: "warn" }
    );
    return deny(
      `[agy-pulse] Main context is ${(latestContextTokens / 1000).toFixed(1)}k tokens (>=${(cfg.imageGuardMinContextTokens / 1000).toFixed(0)}k). Reading image \`${path.basename(absPath)}\` directly risks KV-cache invalidation and TTFT spikes. Delegate image inspection to a subagent returning text-only findings.`
    );
  }

  if (BINARY_MEDIA_EXTS.has(ext) || isExempt(absPath, cfg)) {
    return {};
  }

  const startLine = Number(ctx.toolInput.StartLine ?? ctx.toolInput.startLine ?? 0);
  const endLine = Number(ctx.toolInput.EndLine ?? ctx.toolInput.endLine ?? 0);
  const byteOffset = Number(ctx.toolInput.ByteOffset ?? ctx.toolInput.byteOffset ?? 0);
  const hasByteOffset = Number.isFinite(byteOffset) && byteOffset > 0;
  const hasExplicitRange = startLine > 0 && endLine >= startLine;
  const hasPartialStart = startLine > 0 && endLine <= 0;
  const reqStart = startLine > 0 ? startLine : 1;
  const reqEnd = hasExplicitRange ? endLine : 0;
  const turnSeq = store.getSessionTurnSeq(ctx.sessionId);

  // Never interfere with ByteOffset continuations or explicit open-ended StartLine slices
  if (hasByteOffset || hasPartialStart) {
    return {};
  }

  // State-2 Read Dedup & State-3 Compact Diff-Read
  const prevRead = store.getFileRead(ctx.sessionId, absPath, ctx.subagentId);
  const now = Date.now();

  if (
    cfg.readDedup !== false &&
    prevRead &&
    !prevRead.unlocked_for_edit &&
    st.size >= cfg.readDedupMinBytes &&
    prevRead.mtime_ms === st.mtimeMs &&
    prevRead.file_size === st.size
  ) {
    const ageMs = now - Number(prevRead.read_at_ms || 0);
    const tokenDelta =
      latestContextTokens > 0 && Number(prevRead.context_tokens || 0) > 0
        ? Math.max(0, latestContextTokens - Number(prevRead.context_tokens))
        : 0;
    const headCapCovered =
      !hasExplicitRange &&
      cfg.readHeadOverwrite !== false &&
      st.size >= cfg.readHeadMinBytes &&
      st.size <= cfg.maxReadBytes &&
      Number(prevRead.start_line) <= 1 &&
      Number(prevRead.end_line) >= (cfg.readHeadMaxLines || 250);
    const covers =
      Boolean(prevRead.is_full) ||
      headCapCovered ||
      (hasExplicitRange && Number(prevRead.start_line) <= reqStart && Number(prevRead.end_line) >= reqEnd);
    const withinDelta = cfg.readDedupMaxTokenDelta === 0 || tokenDelta <= cfg.readDedupMaxTokenDelta;

    if (covers && ageMs <= cfg.readDedupMaxAgeMs && withinDelta) {
      store.recordSaving({
        sessionId: ctx.sessionId,
        worktree: ctx.cwd,
        kind: "read_dedup",
        tool: ctx.toolName,
        filePath: absPath,
        rawBytes: st.size,
        returnedBytes: 180
      });
      logDiag("hook", "pre_tool_action", {
        action: "deny",
        kind: "read_dedup",
        tool: ctx.toolName,
        sessionId: ctx.sessionId,
        target: path.basename(absPath),
        rawBytes: st.size,
        returnedBytes: 180
      });
      return deny(
        `[agy-pulse] Read dedup: \`${path.basename(absPath)}\` (${(st.size / 1024).toFixed(1)} KB) is unchanged since your earlier read in this session. Reuse the version already in context, or request a smaller slice via \`read_slices\`.`
      );
    }
  }

  // State-3 Compact Diff-Read (when file changed after a full snapshot in this session)
  if (
    cfg.diffRead !== false &&
    !hasExplicitRange &&
    !isSubagent &&
    !prevRead?.unlocked_for_edit &&
    st.size >= cfg.diffReadMinBytes &&
    st.size <= cfg.reviewMaxReadBytes
  ) {
    const snap = store.getSnapshot(ctx.sessionId, absPath);
    if (
      snap &&
      (snap.mtime_ms !== st.mtimeMs || snap.file_size !== st.size) &&
      now - Number(snap.full_read_at_ms || 0) <= cfg.diffReadMaxAgeMs &&
      turnSeq - Number(snap.full_read_seq || 0) <= cfg.diffReadMaxTurns
    ) {
      try {
        const curText = fs.readFileSync(absPath, "utf8");
        const curHash = crypto.createHash("sha256").update(curText).digest("hex");
        if (curHash === snap.sha256) {
          store.upsertFileRead({
            sessionId: ctx.sessionId,
            subagentId: ctx.subagentId,
            absPath,
            mtimeMs: st.mtimeMs,
            fileSize: st.size,
            isFull: true,
            readBytes: st.size,
            turnSeq,
            contextTokens: latestContextTokens
          });
          store.recordSaving({
            sessionId: ctx.sessionId,
            worktree: ctx.cwd,
            kind: "read_dedup",
            tool: ctx.toolName,
            filePath: absPath,
            rawBytes: st.size,
            returnedBytes: 160
          });
          return deny(`[agy-pulse] Content of \`${path.basename(absPath)}\` is byte-identical to your earlier snapshot; reuse context.`);
        }

        const diffRes = buildCompactUnifiedDiff(snap.content, curText, {
          maxBytes: cfg.diffReadMaxBytes,
          label: path.basename(absPath)
        });
        const diffBytes = diffRes.diff ? Buffer.byteLength(diffRes.diff, "utf8") : 0;
        if (diffRes.changed && !diffRes.truncated && diffRes.diff && diffBytes < st.size) {
          store.upsertSnapshot({
            sessionId: ctx.sessionId,
            absPath,
            mtimeMs: st.mtimeMs,
            fileSize: st.size,
            sha256: curHash,
            content: curText,
            fullReadSeq: turnSeq
          });
          store.upsertFileRead({
            sessionId: ctx.sessionId,
            subagentId: ctx.subagentId,
            absPath,
            mtimeMs: st.mtimeMs,
            fileSize: st.size,
            isFull: true,
            readBytes: diffBytes,
            turnSeq,
            contextTokens: latestContextTokens
          });
          store.recordSaving({
            sessionId: ctx.sessionId,
            worktree: ctx.cwd,
            kind: "diff_read",
            tool: ctx.toolName,
            filePath: absPath,
            rawBytes: st.size,
            returnedBytes: diffBytes
          });
          logDiag("hook", "pre_tool_action", {
            action: "deny",
            kind: "diff_read",
            tool: ctx.toolName,
            sessionId: ctx.sessionId,
            target: path.basename(absPath),
            rawBytes: st.size,
            returnedBytes: diffBytes
          });
          return deny(
            `[agy-pulse] Compact diff since your last full read of \`${path.basename(absPath)}\` (saved ${st.size - diffBytes} B):\n\`\`\`diff\n${diffRes.diff}\n\`\`\``
          );
        }
      } catch {}
    }
  }

  // 3-Tier blind large-file read guard
  const MAX_EXPLICIT_RANGE_LINES = 400;
  const rangeSpan = hasExplicitRange ? reqEnd - reqStart + 1 : Infinity;
  const isBlindRead = !hasExplicitRange || rangeSpan > MAX_EXPLICIT_RANGE_LINES;

  if (cfg.readGuard !== false && isBlindRead) {
    if (isNoiseFile(absPath, st.size) && st.size > cfg.noiseMaxReadBytes) {
      const outline = getOrBuildOutline(store, absPath, st, cfg);
      const outBytes = Buffer.byteLength(outline, "utf8");
      store.recordFileReadSaving({
        sessionId: ctx.sessionId,
        worktree: ctx.cwd,
        kind: "read_guard_noise",
        tool: ctx.toolName,
        filePath: absPath,
        fileSize: st.size,
        returnedBytes: outBytes
      });
      logDiag("hook", "pre_tool_action", {
        action: "deny",
        kind: "read_guard_noise",
        tool: ctx.toolName,
        sessionId: ctx.sessionId,
        target: path.basename(absPath),
        rawBytes: st.size,
        returnedBytes: outBytes
      });
      return deny(
        `[agy-pulse] Blocked ${hasExplicitRange ? `oversized (${rangeSpan} lines > ${MAX_EXPLICIT_RANGE_LINES}-line limit)` : "blind"} read on noise/generated file \`${path.basename(absPath)}\` (${(st.size / 1024).toFixed(1)} KB > ${(cfg.noiseMaxReadBytes / 1024).toFixed(0)} KB). Search with \`batch_search\` or read <= ${MAX_EXPLICIT_RANGE_LINES}-line slices via \`read_slices\`.\n${outline}`
      );
    }

    if (st.size > cfg.maxReadBytes) {
      const outline = getOrBuildOutline(store, absPath, st, cfg);
      const outBytes = Buffer.byteLength(outline, "utf8");
      store.recordFileReadSaving({
        sessionId: ctx.sessionId,
        worktree: ctx.cwd,
        kind: "read_guard_large",
        tool: ctx.toolName,
        filePath: absPath,
        fileSize: st.size,
        returnedBytes: outBytes
      });
      logDiag("hook", "pre_tool_action", {
        action: "deny",
        kind: "read_guard_large",
        tool: ctx.toolName,
        sessionId: ctx.sessionId,
        target: path.basename(absPath),
        rawBytes: st.size,
        returnedBytes: outBytes
      });
      return deny(
        hasExplicitRange
          ? `[agy-pulse] Blocked oversized read on large file \`${path.basename(absPath)}\` (${rangeSpan} lines > ${MAX_EXPLICIT_RANGE_LINES}-line limit, ${(st.size / 1024).toFixed(1)} KB). Use \`read_slices\` or \`read_file\` with StartLine/EndLine spanning <= ${MAX_EXPLICIT_RANGE_LINES} lines per call:\n${outline}`
          : `[agy-pulse] Blocked blind read on large file \`${path.basename(absPath)}\` (${(st.size / 1024).toFixed(1)} KB > ${(cfg.maxReadBytes / 1024).toFixed(0)} KB). Pick exact line ranges (<= ${MAX_EXPLICIT_RANGE_LINES} lines per call) via \`read_slices\` or \`read_file\` with StartLine/EndLine:\n${outline}`
      );
    }

    // Medium file head-overwrite (24 KB .. 45 KB) when no EndLine is specified
    if (cfg.readHeadOverwrite !== false && !hasExplicitRange && st.size >= cfg.readHeadMinBytes) {
      const useLower = "startLine" in ctx.toolInput || "endLine" in ctx.toolInput;
      const startKey = useLower ? "startLine" : "StartLine";
      const endKey = useLower ? "endLine" : "EndLine";
      const maxLines = cfg.readHeadMaxLines || 250;
      const actualHeadBytes = measureHeadBytes(absPath, maxLines, st.size);
      store.upsertFileRead({
        sessionId: ctx.sessionId,
        subagentId: ctx.subagentId,
        absPath,
        mtimeMs: st.mtimeMs,
        fileSize: st.size,
        startLine: 1,
        endLine: maxLines,
        isFull: false,
        readBytes: actualHeadBytes,
        turnSeq,
        contextTokens: latestContextTokens
      });
      store.recordFileReadSaving({
        sessionId: ctx.sessionId,
        worktree: ctx.cwd,
        kind: "read_head_cap",
        tool: ctx.toolName,
        filePath: absPath,
        fileSize: st.size,
        returnedBytes: actualHeadBytes
      });
      logDiag("hook", "pre_tool_action", {
        action: "rewrite",
        kind: "read_head_cap",
        tool: ctx.toolName,
        sessionId: ctx.sessionId,
        target: path.basename(absPath),
        maxLines,
        rawBytes: st.size,
        returnedBytes: actualHeadBytes
      });
      return allowWithUpdate(
        { ...ctx.toolInput, [startKey]: 1, [endKey]: maxLines },
        `[agy-pulse] Capped unbounded read of ${path.basename(absPath)} (${(st.size / 1024).toFixed(1)} KB) to lines 1-${maxLines}.`
      );
    }
  }

  // Record allowed read and snapshot for future dedup / diff-read
  // Note: built-in read_file caps responses at 800 lines / 45 KiB, so larger files are NOT full reads.
  let isFull = !hasExplicitRange && st.size <= 46080;
  let recordedEnd = reqEnd;
  let fullContentForSnap = null;
  if (isFull) {
    try {
      const content = fs.readFileSync(absPath, "utf8");
      const lineCount = content.split(/\r?\n/).length;
      if (lineCount > 800) {
        isFull = false;
        recordedEnd = 800;
      } else {
        fullContentForSnap = content;
      }
    } catch {}
  }

  store.upsertFileRead({
    sessionId: ctx.sessionId,
    subagentId: ctx.subagentId,
    absPath,
    mtimeMs: st.mtimeMs,
    fileSize: st.size,
    startLine: reqStart,
    endLine: recordedEnd,
    isFull,
    readBytes: st.size,
    turnSeq,
    contextTokens: latestContextTokens
  });

  if (isFull && !isSubagent && cfg.diffRead !== false && st.size >= cfg.diffReadMinBytes && st.size <= cfg.reviewMaxReadBytes) {
    try {
      const content = fullContentForSnap !== null ? fullContentForSnap : fs.readFileSync(absPath, "utf8");
      const sha256 = crypto.createHash("sha256").update(content).digest("hex");
      store.upsertSnapshot({
        sessionId: ctx.sessionId,
        absPath,
        mtimeMs: st.mtimeMs,
        fileSize: st.size,
        sha256,
        content,
        fullReadSeq: turnSeq
      });
    } catch {}
  }

  return {};
}

async function main() {
  const payload = await readHookStdin();
  const ctx = resolveHookContext(payload);
  const cfg = getEffectiveConfig();

  let store;
  try {
    store = new StateStore({ hookMode: true });
    let verdict = { decision: "allow" };
    if (ctx.toolName === "run_command") {
      verdict = handleRunCommand(ctx, cfg, store);
    } else if (ctx.toolName === "read_file" || ctx.toolName === "view_file") {
      verdict = handleReadFile(ctx, cfg, store);
    }
    writeHookOutput(formatPreToolVerdict(verdict, ctx));
  } catch (err) {
    logDiagError("hook", "pre_tool_use_error", err, { tool: ctx.toolName });
    writeHookOutput(formatPreToolVerdict({ decision: "allow" }, ctx));
  } finally {
    if (store) store.close();
  }
}

main();
