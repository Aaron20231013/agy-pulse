import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logDiag } from "../../core/diag-log.mjs";
import { fileVersionFromStat, isPathInsideDir } from "../../core/fs-utils.mjs";
import { getOrBuildCachedOutline } from "../../core/outline.mjs";
import { detectSensitiveFile, normalizeUserPath, redactSecrets } from "../../core/security.mjs";
import { buildCompactUnifiedDiff } from "../../core/text-diff.mjs";
import { resolveConversationRole, syncTranscriptToStore } from "../runtime.mjs";
import { measureReadRange, READ_FILE_MAX_BYTES } from "./read-range.mjs";

const MAX_EXPLICIT_RANGE_LINES = 400;
const SOFT_CAP_EXPLICIT_RANGE_LINES = 500;
const READ_HEAD_MIN_SAVINGS_BYTES = 4096;
const READ_HEAD_MIN_SAVINGS_RATIO = 0.15;
const NOISE_EXTS = new Set([".lock", ".map", ".svg", ".csv", ".tsv", ".log", ".har", ".snap"]);
const NOISE_NAMES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "cargo.lock", "poetry.lock", "composer.lock"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
const MULTIMODAL_EXTS = new Set([...IMAGE_EXTS, ".pdf", ".mp4", ".mov", ".mp3", ".wav"]);
const BINARY_NON_MULTIMODAL_EXTS = new Set([".zip", ".gz", ".tar", ".wasm"]);

function shouldSkipSnapshotPath(absPath, cwd) {
  const norm = String(absPath || "").replace(/\\/g, "/").toLowerCase();
  if (!norm) return true;
  // Immutable Antigravity system-generated dumps (step outputs, transcripts, logs) and dependency/vcs dirs
  if (norm.includes("/.system_generated/") || norm.includes("/node_modules/") || norm.includes("/.git/")) {
    return true;
  }
  if (cwd && isPathInsideDir(cwd, absPath)) return false;
  // Outside the active workspace, skip read-only skill instructions and OS temp directories
  if (path.basename(norm) === "skill.md") return true;
  const tmpDir = os.tmpdir();
  if (tmpDir && isPathInsideDir(tmpDir, absPath)) return true;
  if (
    norm.startsWith("/tmp/") ||
    norm.startsWith("/private/tmp/") ||
    norm.startsWith("/var/folders/") ||
    norm.startsWith("/private/var/folders/") ||
    norm.includes("/appdata/local/temp/")
  ) {
    return true;
  }
  return false;
}

function isMinifiedHead(absPath) {
  let fd;
  try {
    fd = fs.openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n < 2000) return false;
    const sample = buf.subarray(0, n).toString("utf8");
    return sample.split(/\r?\n/).some((l) => l.length >= 2000);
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

function deductActiveFileReadSaving(ctx, cfg, store, absPath, st, range) {
  if (!range?.bytes) return;
  const deductedBytes = store.recordFileReadSaving({
    sessionId: ctx.sessionId,
    worktree: ctx.cwd,
    kind: "read_guard_large",
    tool: ctx.toolName,
    filePath: absPath,
    fileVersion: fileVersionFromStat(st),
    fileSize: Math.min(st.size, READ_FILE_MAX_BYTES),
    returnedBytes: range.bytes,
    deductOnly: true
  });
  if (!deductedBytes) return;
  logDiag("hook", "read_followup", {
    action: "deduct",
    kind: "read_followup",
    tool: ctx.toolName,
    sessionId: ctx.sessionId,
    effectiveSpan: range.span,
    actualEndLine: range.actualEndLine,
    deductedBytes,
    measurementMode: "numbered_utf8"
  }, { config: cfg });
}

function logAction(cfg, fields, level = "info") {
  logDiag("hook", "pre_tool_action", fields, { level, config: cfg });
}

function shouldCapHead(cfg, st, range) {
  if (!range?.capped || range.capped.byteTruncated || range.capped.fitsAll) return false;
  const minSavings = Math.max(READ_HEAD_MIN_SAVINGS_BYTES, Math.floor(st.size * READ_HEAD_MIN_SAVINGS_RATIO));
  return cfg.readGuard !== false && cfg.readHeadOverwrite !== false &&
    st.size >= cfg.readHeadMinBytes && st.size <= cfg.maxReadBytes &&
    (st.size > READ_FILE_MAX_BYTES || st.size - range.capped.bytes >= minSavings);
}

function tryReadDedup({ ctx, cfg, store, absPath, st, prevRead, latestContextTokens, hasExplicitRange, reqStart, range, deny }) {
  if (
    (hasExplicitRange && !range?.span) ||
    cfg.readDedup === false ||
    !prevRead ||
    prevRead.unlocked_for_edit ||
    st.size < cfg.readDedupMinBytes ||
    prevRead.mtime_ms !== st.mtimeMs ||
    prevRead.file_size !== st.size
  ) {
    return null;
  }
  const ageMs = Date.now() - Number(prevRead.read_at_ms || 0);
  const tokenDelta =
    latestContextTokens > 0 && Number(prevRead.context_tokens || 0) > 0
      ? Math.max(0, latestContextTokens - Number(prevRead.context_tokens))
      : 0;
  const headCapCovered =
    !hasExplicitRange &&
    shouldCapHead(cfg, st, range) &&
    Number(prevRead.start_line) <= 1 &&
    Number(prevRead.end_line) >= (cfg.readHeadMaxLines || 250);
  const covers =
    Boolean(prevRead.is_full) ||
    headCapCovered ||
    (hasExplicitRange && Number(prevRead.start_line) <= reqStart && Number(prevRead.end_line) >= range.effectiveEnd);
  const withinDelta = cfg.readDedupMaxTokenDelta === 0 || tokenDelta <= cfg.readDedupMaxTokenDelta;

  if (!covers || ageMs > cfg.readDedupMaxAgeMs || !withinDelta) return null;

  const estRawBytes = range?.bytes ?? Math.min(st.size, READ_FILE_MAX_BYTES);
  store.recordSaving({
    sessionId: ctx.sessionId,
    worktree: ctx.cwd,
    kind: "read_dedup",
    tool: ctx.toolName,
    filePath: absPath,
    rawBytes: estRawBytes,
    returnedBytes: 180
  });
  logAction(cfg, {
    action: "deny",
    kind: "read_dedup",
    tool: ctx.toolName,
    sessionId: ctx.sessionId,
    target: path.basename(absPath),
    rawBytes: estRawBytes,
    returnedBytes: 180
  });
  return deny(
    `[agy-pulse] Read dedup: \`${path.basename(absPath)}\` (${(st.size / 1024).toFixed(1)} KB) is unchanged since your earlier read in this session. Reuse the version already in context, or request a smaller slice via \`read_slices\`.`
  );
}

function tryDiffRead({ ctx, cfg, store, absPath, st, prevRead, isSensitive, isSubagent, hasExplicitRange, turnSeq, latestContextTokens, deny }) {
  if (
    cfg.diffRead === false ||
    hasExplicitRange ||
    isSubagent ||
    isSensitive ||
    prevRead?.unlocked_for_edit ||
    st.size < cfg.diffReadMinBytes ||
    st.size > cfg.reviewMaxReadBytes
  ) {
    return null;
  }
  const snap = store.getSnapshot(ctx.sessionId, absPath);
  if (
    !snap ||
    Date.now() - Number(snap.full_read_at_ms || 0) > cfg.diffReadMaxAgeMs ||
    turnSeq - Number(snap.full_read_seq || 0) > cfg.diffReadMaxTurns
  ) {
    return null;
  }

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
        rawBytes: Math.min(st.size, READ_FILE_MAX_BYTES),
        returnedBytes: 150
      });
      logAction(cfg, {
        action: "deny",
        kind: "read_dedup",
        subkind: "hash_identical",
        tool: ctx.toolName,
        sessionId: ctx.sessionId,
        target: path.basename(absPath),
        rawBytes: st.size,
        returnedBytes: 150
      });
      return deny(`[agy-pulse] \`${path.basename(absPath)}\` is byte-identical to your previous full read in this session. Reuse the version in context.`);
    }

    const diffRes = buildCompactUnifiedDiff(snap.content, curText, {
      label: path.basename(absPath),
      maxBytes: cfg.diffReadMaxBytes
    });
    if (!diffRes.changed || diffRes.truncated || !diffRes.diff) return null;

    const finalDiff = cfg.secretRedaction !== false ? redactSecrets(diffRes.diff).text : diffRes.diff;
    const diffBytes = Buffer.byteLength(finalDiff, "utf8");
    if (diffBytes >= st.size) return null;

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
      rawBytes: Math.min(st.size, READ_FILE_MAX_BYTES),
      returnedBytes: diffBytes
    });
    logAction(cfg, {
      action: "deny",
      kind: "diff_read",
      tool: ctx.toolName,
      sessionId: ctx.sessionId,
      target: path.basename(absPath),
      rawBytes: st.size,
      returnedBytes: diffBytes
    });
    return deny(
      `[agy-pulse] Compact diff since your last full read of \`${path.basename(absPath)}\` (saved ${st.size - diffBytes} B):\n\`\`\`diff\n${finalDiff}\n\`\`\``
    );
  } catch {
    return null;
  }
}

function applyLargeFileGuard({ ctx, cfg, store, absPath, st, isSensitive, hasExplicitRange, reqStart, reqEnd, range, turnSeq, latestContextTokens, deny, allowWithUpdate }) {
  const requestedSpan = hasExplicitRange ? reqEnd - reqStart + 1 : Infinity;
  const rangeSpan = hasExplicitRange ? range?.span ?? requestedSpan : Infinity;
  if (cfg.readGuard === false || rangeSpan <= MAX_EXPLICIT_RANGE_LINES) return null;

  const isNoiseOversized = isNoiseFile(absPath, st.size) && st.size > cfg.noiseMaxReadBytes;
  const isLargeOversized = st.size > cfg.maxReadBytes;
  const rangeFields = hasExplicitRange ? {
    requestedSpan,
    effectiveSpan: range?.span,
    measurementMode: range ? "numbered_utf8" : "requested_span"
  } : {};
  const softCap = !isNoiseOversized && isLargeOversized && hasExplicitRange &&
    rangeSpan <= SOFT_CAP_EXPLICIT_RANGE_LINES && Number.isSafeInteger(reqStart) && Number.isSafeInteger(reqEnd);

  // A timeout or concurrent write invalidates coverage, not the requested line limit.
  // Avoid caching an outline or booking savings against an unverified file version.
  if (hasExplicitRange && !range && !softCap && (isNoiseOversized || isLargeOversized)) {
    logAction(cfg, {
      action: "deny",
      kind: isNoiseOversized ? "read_guard_noise" : "read_guard_large",
      tool: ctx.toolName,
      sessionId: ctx.sessionId,
      target: path.basename(absPath),
      ...rangeFields
    });
    return deny(
      `[agy-pulse] Could not verify the requested range of ${path.basename(absPath)} (${requestedSpan} lines requested). Retry with at most ${MAX_EXPLICIT_RANGE_LINES} lines per call.`
    );
  }

  if (isNoiseOversized) {
    const outline = getOrBuildCachedOutline(store, absPath, st, cfg, { sensitive: isSensitive });
    const outBytes = Buffer.byteLength(outline, "utf8");
    store.recordFileReadSaving({
      sessionId: ctx.sessionId,
      worktree: ctx.cwd,
      kind: "read_guard_noise",
      tool: ctx.toolName,
      filePath: absPath,
      fileVersion: fileVersionFromStat(st),
      fileSize: Math.min(st.size, READ_FILE_MAX_BYTES),
      returnedBytes: outBytes
    });
    logAction(cfg, {
      action: "deny",
      kind: "read_guard_noise",
      tool: ctx.toolName,
      sessionId: ctx.sessionId,
      target: path.basename(absPath),
      ...rangeFields,
      rawBytes: st.size,
      returnedBytes: outBytes
    });
    return deny(
      `[agy-pulse] Blocked ${hasExplicitRange ? `oversized (${rangeSpan} lines > ${MAX_EXPLICIT_RANGE_LINES}-line limit)` : "blind"} read on noise/generated file \`${path.basename(absPath)}\` (${(st.size / 1024).toFixed(1)} KB > ${(cfg.noiseMaxReadBytes / 1024).toFixed(0)} KB). Search with \`batch_search\` or read <= ${MAX_EXPLICIT_RANGE_LINES}-line slices via \`read_slices\`.\n${outline}`
    );
  }

  if (isLargeOversized) {
    // When the caller already requested an explicit slice that only slightly exceeds 400 lines
    // (401..500 lines), gently cap EndLine to 400 lines instead of failing the call with a deny.
    if (softCap) {
      const useLower = "startLine" in ctx.toolInput || "endLine" in ctx.toolInput;
      const startKey = useLower ? "startLine" : "StartLine";
      const endKey = useLower ? "endLine" : "EndLine";
      const cappedEnd = reqStart + MAX_EXPLICIT_RANGE_LINES - 1;
      const slice = range?.capped;
      if (slice) {
        store.upsertFileRead({
          sessionId: ctx.sessionId,
          subagentId: ctx.subagentId,
          absPath,
          mtimeMs: st.mtimeMs,
          fileSize: st.size,
          startLine: reqStart,
          endLine: slice.actualEndLine,
          isFull: false,
          readBytes: slice.bytes,
          turnSeq,
          contextTokens: latestContextTokens
        });
        store.recordFileReadSaving({
          sessionId: ctx.sessionId,
          worktree: ctx.cwd,
          kind: "read_guard_large",
          tool: ctx.toolName,
          filePath: absPath,
          fileVersion: fileVersionFromStat(st),
          fileSize: Math.min(st.size, READ_FILE_MAX_BYTES),
          returnedBytes: slice.bytes,
          deductOnly: true,
          sliceRawBytes: range.bytes
        });
      }
      logAction(cfg, {
        action: "rewrite",
        kind: "read_guard_large",
        tool: ctx.toolName,
        sessionId: ctx.sessionId,
        target: path.basename(absPath),
        ...rangeFields,
        actualEndLine: slice?.actualEndLine,
        cappedEndLine: cappedEnd,
        rawBytes: st.size,
        returnedBytes: slice?.bytes
      });
      const hint = !slice
        ? "Check the returned range before continuing."
        : slice.byteTruncated
          ? `Use the same capped range with ByteOffset=${READ_FILE_MAX_BYTES} to finish it.`
          : `Continue from L${cappedEnd + 1} if needed.`;
      return allowWithUpdate(
        { [startKey]: reqStart, [endKey]: cappedEnd },
        `[agy-pulse] Capped read range of ${path.basename(absPath)} from L${reqStart}-L${range?.effectiveEnd ?? reqEnd} to L${reqStart}-L${cappedEnd}. ${hint}`
      );
    }

    const outline = getOrBuildCachedOutline(store, absPath, st, cfg, { sensitive: isSensitive });
    const outBytes = Buffer.byteLength(outline, "utf8");
    store.recordFileReadSaving({
      sessionId: ctx.sessionId,
      worktree: ctx.cwd,
      kind: "read_guard_large",
      tool: ctx.toolName,
      filePath: absPath,
      fileVersion: fileVersionFromStat(st),
      fileSize: Math.min(st.size, READ_FILE_MAX_BYTES),
      returnedBytes: outBytes
    });
    logAction(cfg, {
      action: "deny",
      kind: "read_guard_large",
      tool: ctx.toolName,
      sessionId: ctx.sessionId,
      target: path.basename(absPath),
      ...rangeFields,
      rawBytes: st.size,
      returnedBytes: outBytes
    });
    return deny(
      hasExplicitRange
        ? `[agy-pulse] Blocked oversized read on large file \`${path.basename(absPath)}\` (${rangeSpan} lines > ${MAX_EXPLICIT_RANGE_LINES}-line limit, ${(st.size / 1024).toFixed(1)} KB). Use \`read_slices\` or \`read_file\` with StartLine/EndLine spanning <= ${MAX_EXPLICIT_RANGE_LINES} lines per call:\n${outline}`
        : `[agy-pulse] Blocked blind read on large file \`${path.basename(absPath)}\` (${(st.size / 1024).toFixed(1)} KB > ${(cfg.maxReadBytes / 1024).toFixed(0)} KB). Pick exact line ranges (<= ${MAX_EXPLICIT_RANGE_LINES} lines per call) via \`read_slices\` or \`read_file\` with StartLine/EndLine:\n${outline}`
    );
  }

  if (!hasExplicitRange && shouldCapHead(cfg, st, range)) {
    const useLower = "startLine" in ctx.toolInput || "endLine" in ctx.toolInput;
    const startKey = useLower ? "startLine" : "StartLine";
    const endKey = useLower ? "endLine" : "EndLine";
    const maxLines = cfg.readHeadMaxLines || 250;
    const head = range.capped;
    store.upsertFileRead({
      sessionId: ctx.sessionId,
      subagentId: ctx.subagentId,
      absPath,
      mtimeMs: st.mtimeMs,
      fileSize: st.size,
      startLine: 1,
      endLine: head.actualEndLine,
      isFull: false,
      readBytes: head.bytes,
      turnSeq,
      contextTokens: latestContextTokens
    });
    store.recordFileReadSaving({
      sessionId: ctx.sessionId,
      worktree: ctx.cwd,
      kind: "read_head_cap",
      tool: ctx.toolName,
      filePath: absPath,
      fileVersion: fileVersionFromStat(st),
      fileSize: Math.min(st.size, READ_FILE_MAX_BYTES),
      returnedBytes: head.bytes
    });
    logAction(cfg, {
      action: "rewrite",
      kind: "read_head_cap",
      tool: ctx.toolName,
      sessionId: ctx.sessionId,
      target: path.basename(absPath),
      maxLines,
      measurementMode: "numbered_utf8",
      effectiveSpan: head.span,
      actualEndLine: head.actualEndLine,
      rawBytes: st.size,
      returnedBytes: head.bytes
    });
    return allowWithUpdate(
      { [startKey]: 1, [endKey]: maxLines },
      `[agy-pulse] Capped unbounded read of ${path.basename(absPath)} (${(st.size / 1024).toFixed(1)} KB) to lines 1-${maxLines}.`
    );
  }

  return null;
}

export function handleReadFile(ctx, cfg, store, { deny, allowWithUpdate }) {
  const pathKey =
    "Path" in ctx.toolInput
      ? "Path"
      : "AbsolutePath" in ctx.toolInput
        ? "AbsolutePath"
        : "file_path" in ctx.toolInput
          ? "file_path"
          : "path";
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

  const sens = detectSensitiveFile(rawPath, ctx.cwd);
  if (cfg.sensitiveFileGuard !== "off" && sens.sensitive) {
    logAction(
      cfg,
      {
        action: cfg.sensitiveFileGuard === "deny" ? "deny" : "warn",
        kind: "sensitive_file_guard",
        tool: ctx.toolName,
        sessionId: ctx.sessionId,
        target: path.basename(absPath),
        reason: sens.reason
      },
      "warn"
    );
    if (cfg.sensitiveFileGuard === "deny") {
      return deny(`[agy-pulse] Blocked reading ${sens.reason}: ${path.basename(absPath)} (sensitiveFileGuard=deny).`);
    }
  }

  const ext = path.extname(absPath).toLowerCase();
  const isMultimodal = MULTIMODAL_EXTS.has(ext);
  // Skip non-multimodal binary archives or exempt files BEFORE touching transcript/summaries DB
  if (!isMultimodal && (BINARY_NON_MULTIMODAL_EXTS.has(ext) || isExempt(absPath, cfg))) {
    return {};
  }

  const startLine = Number(ctx.toolInput.StartLine ?? ctx.toolInput.startLine ?? 0);
  const endLine = Number(ctx.toolInput.EndLine ?? ctx.toolInput.endLine ?? 0);
  const byteOffset = Number(ctx.toolInput.ByteOffset ?? ctx.toolInput.byteOffset ?? 0);
  const hasByteOffset = Number.isFinite(byteOffset) && byteOffset > 0;
  const isInvertedRange = startLine > 0 && endLine > 0 && endLine < startLine;
  const hasExplicitRange = (startLine > 0 && endLine >= startLine) || (startLine <= 0 && endLine > 0);
  const hasPartialStart = startLine > 0 && endLine <= 0;

  if (!isMultimodal && isInvertedRange) return {};
  const { latestContextTokens, transcriptPath } = syncTranscriptToStore(ctx, store, { config: cfg });
  const reqStart = startLine > 0 ? startLine : 1;
  const reqEnd = hasExplicitRange ? endLine : 0;
  if (!isMultimodal && (hasByteOffset || hasPartialStart)) {
    const continuation = measureReadRange(absPath, st, { start: reqStart, end: reqEnd, offset: byteOffset });
    deductActiveFileReadSaving(ctx, cfg, store, absPath, st, continuation);
    return {};
  }

  let isSubagent = Boolean(ctx.isSubagent);
  let subagentChecked = isSubagent;
  const resolveSubagent = () => {
    if (!subagentChecked && ctx.conversationId) {
      subagentChecked = true;
      isSubagent = resolveConversationRole(ctx.conversationId, store, {
        transcriptPath,
        isSubagentHint: ctx.isSubagent,
        parentHint: ctx.parentConversationId
      }).isSubagent;
    }
    return isSubagent;
  };

  if (isMultimodal) {
    if (
      cfg.imageGuardMinContextTokens > 0 &&
      latestContextTokens >= cfg.imageGuardMinContextTokens &&
      !resolveSubagent()
    ) {
      const mediaKind = IMAGE_EXTS.has(ext) ? "image" : "multimodal media";
      logAction(
        cfg,
        {
          action: "deny",
          kind: "image_guard",
          tool: ctx.toolName,
          sessionId: ctx.sessionId,
          target: path.basename(absPath),
          ext,
          contextTokens: latestContextTokens
        },
        "info"
      );
      return deny(
        `[agy-pulse] Main context is ${(latestContextTokens / 1000).toFixed(1)}k tokens (>=${(cfg.imageGuardMinContextTokens / 1000).toFixed(0)}k). Reading ${mediaKind} \`${path.basename(absPath)}\` directly risks KV-cache invalidation and TTFT spikes. Delegate media inspection to a subagent returning text-only findings (prefer Model: "flash" for routine visual inspection; use "inherit" only when fine-grained OCR or pixel-level review is required).`
      );
    }
    return {};
  }

  const range = hasExplicitRange || cfg.readGuard === false || st.size <= cfg.maxReadBytes
    ? measureReadRange(absPath, st, {
        start: reqStart,
        end: reqEnd,
        capAt: hasExplicitRange ? reqStart + MAX_EXPLICIT_RANGE_LINES - 1 : cfg.readHeadMaxLines || 250
      })
    : null;
  const turnSeq = store.getSessionTurnSeq(ctx.sessionId);
  const prevRead = store.getFileRead(ctx.sessionId, absPath, ctx.subagentId);

  const dedupVerdict = tryReadDedup({
    ctx, cfg, store, absPath, st, prevRead, latestContextTokens, hasExplicitRange, reqStart, range, deny
  });
  if (dedupVerdict) return dedupVerdict;

  const diffVerdict = tryDiffRead({
    ctx, cfg, store, absPath, st, prevRead, isSensitive: sens.sensitive, isSubagent: resolveSubagent(),
    hasExplicitRange, turnSeq, latestContextTokens, deny
  });
  if (diffVerdict) return diffVerdict;

  const largeVerdict = applyLargeFileGuard({
    ctx, cfg, store, absPath, st, isSensitive: sens.sensitive, hasExplicitRange, reqStart, reqEnd, range,
    turnSeq, latestContextTokens, deny, allowWithUpdate
  });
  if (largeVerdict) return largeVerdict;

  if (!range?.span) return {};
  deductActiveFileReadSaving(ctx, cfg, store, absPath, st, range);
  if (range.actualEndLine < reqStart) return {};

  const isFull = !hasExplicitRange && range.fitsAll;
  const needSnap =
    isFull &&
    !sens.sensitive &&
    cfg.diffRead !== false &&
    st.size >= cfg.diffReadMinBytes &&
    st.size <= cfg.reviewMaxReadBytes &&
    !shouldSkipSnapshotPath(absPath, ctx.cwd) &&
    !resolveSubagent();

  store.upsertFileRead({
    sessionId: ctx.sessionId,
    subagentId: ctx.subagentId,
    absPath,
    mtimeMs: st.mtimeMs,
    fileSize: st.size,
    startLine: reqStart,
    endLine: range.actualEndLine,
    isFull,
    readBytes: range.bytes,
    turnSeq,
    contextTokens: latestContextTokens
  });

  if (needSnap) {
    try {
      const fullContentForSnap = fs.readFileSync(absPath, "utf8");
      const sha256 = crypto.createHash("sha256").update(fullContentForSnap).digest("hex");
      store.upsertSnapshot({
        sessionId: ctx.sessionId,
        absPath,
        mtimeMs: st.mtimeMs,
        fileSize: st.size,
        sha256,
        content: fullContentForSnap,
        fullReadSeq: turnSeq
      });
    } catch {}
  }

  return {};
}
