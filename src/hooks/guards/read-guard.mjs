import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logDiag } from "../../core/diag-log.mjs";
import { isPathInsideDir } from "../../core/fs-utils.mjs";
import { getOrBuildCachedOutline } from "../../core/outline.mjs";
import { detectSensitiveFile, normalizeUserPath, redactSecrets } from "../../core/security.mjs";
import { buildCompactUnifiedDiff } from "../../core/text-diff.mjs";
import { resolveConversationRole, syncTranscriptToStore } from "../runtime.mjs";

const MAX_EXPLICIT_RANGE_LINES = 400;
const SOFT_CAP_EXPLICIT_RANGE_LINES = 500;
const READ_HEAD_MIN_SAVINGS_BYTES = 4096;
const READ_HEAD_MIN_SAVINGS_RATIO = 0.15;
const READ_FILE_MAX_BYTES = 46080;
const MAX_LINE_COUNT_SCAN_BYTES = 4 * 1024 * 1024;
const LINE_COUNT_CHUNK_BYTES = 65536;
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

function measureHeadSlice(absPath, maxLines, fileSize) {
  const fallbackBytes = Math.min(fileSize, READ_FILE_MAX_BYTES, maxLines * 64);
  if (!absPath || maxLines <= 0 || fileSize <= 0) {
    return { bytes: fallbackBytes, actualEndLine: maxLines, fitsAll: false };
  }
  const readCap = Math.min(fileSize, READ_FILE_MAX_BYTES);
  let fd;
  try {
    fd = fs.openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(readCap);
    const n = fs.readSync(fd, buf, 0, readCap, 0);
    let newlines = 0;
    for (let i = 0; i < n; i++) {
      if (buf[i] === 0x0a) {
        newlines += 1;
        if (newlines >= maxLines) {
          const hitEof = i + 1 === fileSize;
          return { bytes: i + 1, actualEndLine: maxLines, fitsAll: hitEof };
        }
      }
    }
    const reachedEof = n >= fileSize;
    if (reachedEof) {
      const totalLines = n === 0 ? 0 : buf[n - 1] === 0x0a ? newlines : newlines + 1;
      return { bytes: fileSize, actualEndLine: totalLines, fitsAll: totalLines <= maxLines };
    }
    // Truncated at READ_FILE_MAX_BYTES before hitting maxLines: only complete lines before truncation are guaranteed in context
    return { bytes: n, actualEndLine: Math.max(1, newlines), fitsAll: false };
  } catch {
    return { bytes: fallbackBytes, actualEndLine: maxLines, fitsAll: false };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function measureRangeSlice(absPath, reqStart, reqEnd, fileSize, rawEnd = reqEnd) {
  const fallbackBytes = Math.min(fileSize, READ_FILE_MAX_BYTES, Math.max(256, (reqEnd - reqStart + 1) * 64));
  const fallbackRawBytes = Math.min(fileSize, READ_FILE_MAX_BYTES, Math.max(fallbackBytes, (rawEnd - reqStart + 1) * 64));
  if (!absPath || reqEnd < reqStart || fileSize <= 0) {
    return { bytes: fallbackBytes, rawBytes: fallbackRawBytes, actualEndLine: reqEnd };
  }
  try {
    const content = fs.readFileSync(absPath, "utf8");
    const lines = content.split(/\r?\n/);
    const startIdx = Math.max(0, reqStart - 1);
    const capEndIdx = Math.min(lines.length - 1, reqEnd - 1);
    const maxEndIdx = Math.min(lines.length - 1, Math.max(reqEnd, rawEnd) - 1);
    let accBytes = 0;
    let rawAccBytes = 0;
    let lastFitLine = reqStart;
    let capFull = false;
    let rawFull = false;
    for (let i = startIdx; i <= maxEndIdx; i++) {
      const lb = Buffer.byteLength(lines[i], "utf8") + 1;
      if (!rawFull) {
        if (rawAccBytes + lb <= READ_FILE_MAX_BYTES) {
          rawAccBytes += lb;
        } else {
          rawFull = true;
        }
      }
      if (i <= capEndIdx && !capFull) {
        if (accBytes + lb <= READ_FILE_MAX_BYTES) {
          accBytes += lb;
          lastFitLine = i + 1;
        } else {
          capFull = true;
        }
      }
      if (rawFull && (i >= capEndIdx || capFull)) {
        break;
      }
    }
    const capped = Math.max(1, accBytes);
    return { bytes: capped, rawBytes: Math.max(capped, rawAccBytes), actualEndLine: lastFitLine };
  } catch {
    return { bytes: fallbackBytes, rawBytes: fallbackRawBytes, actualEndLine: reqEnd };
  }
}

function clampRecordedRangeEnd(absPath, reqStart, reqEnd, fileSize) {
  if (!absPath || reqEnd <= reqStart || fileSize <= READ_FILE_MAX_BYTES) return reqEnd;
  try {
    const content = fs.readFileSync(absPath, "utf8");
    const lines = content.split(/\r?\n/);
    const startIdx = Math.max(0, reqStart - 1);
    const endIdx = Math.min(lines.length - 1, reqEnd - 1);
    let accBytes = 0;
    let lastFitLine = reqStart;
    for (let i = startIdx; i <= endIdx; i++) {
      accBytes += Buffer.byteLength(lines[i], "utf8") + 1;
      if (accBytes > READ_FILE_MAX_BYTES) break;
      lastFitLine = i + 1;
    }
    return lastFitLine;
  } catch {
    return reqEnd;
  }
}

function countFileLinesUpTo(absPath, stopAt) {
  if (!absPath || !Number.isFinite(stopAt) || stopAt <= 0) return null;
  let fd;
  try {
    fd = fs.openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(LINE_COUNT_CHUNK_BYTES);
    let newlines = 0;
    let totalBytes = 0;
    let lastByte = -1;
    while (totalBytes < MAX_LINE_COUNT_SCAN_BYTES) {
      const toRead = Math.min(buf.length, MAX_LINE_COUNT_SCAN_BYTES - totalBytes);
      const n = fs.readSync(fd, buf, 0, toRead, totalBytes);
      if (n <= 0) {
        if (totalBytes === 0) return 0;
        return lastByte === 0x0a ? newlines : newlines + 1;
      }
      totalBytes += n;
      lastByte = buf[n - 1];
      const view = n < buf.length ? buf.subarray(0, n) : buf;
      let idx = 0;
      while (idx < n) {
        const nl = view.indexOf(0x0a, idx);
        if (nl === -1) break;
        newlines += 1;
        if (newlines >= stopAt) return stopAt;
        idx = nl + 1;
      }
    }
    const probe = Buffer.allocUnsafe(1);
    const more = fs.readSync(fd, probe, 0, 1, totalBytes);
    if (more <= 0) {
      return lastByte === 0x0a ? newlines : newlines + 1;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function measureAllowedReadBytes(absPath, fileSize, { reqStart = 1, reqEnd = 0, byteOffset = 0 } = {}) {
  if (!absPath || fileSize <= 0) return 0;
  const effStart = Math.max(1, Math.floor(Number(reqStart) || 1));
  const effEnd = reqEnd > 0 ? Math.max(effStart, Math.floor(Number(reqEnd))) : effStart + 799;
  const offset = Math.max(0, Math.floor(Number(byteOffset) || 0));
  if (fileSize > MAX_LINE_COUNT_SCAN_BYTES) {
    const estRange = Math.min(fileSize, Math.max(1, effEnd - effStart + 1) * 64);
    return Math.min(READ_FILE_MAX_BYTES, Math.max(0, estRange - offset));
  }
  try {
    const content = fs.readFileSync(absPath, "utf8");
    const hasTrailingNl = content.endsWith("\n");
    const rawLines = content.split("\n");
    const totalLines = hasTrailingNl ? rawLines.length - 1 : rawLines.length;
    const startIdx = effStart - 1;
    if (startIdx >= totalLines) return 0;
    const endIdx = Math.min(totalLines - 1, effEnd - 1);
    let rangeBytes = 0;
    const stopAt = offset + READ_FILE_MAX_BYTES;
    for (let i = startIdx; i <= endIdx; i++) {
      const hasNl = i < totalLines - 1 || hasTrailingNl;
      rangeBytes += Buffer.byteLength(rawLines[i], "utf8") + (hasNl ? 1 : 0);
      if (rangeBytes >= stopAt) {
        return READ_FILE_MAX_BYTES;
      }
    }
    return Math.min(READ_FILE_MAX_BYTES, Math.max(0, rangeBytes - offset));
  } catch {
    const estRange = Math.min(fileSize, Math.max(1, effEnd - effStart + 1) * 64);
    return Math.min(READ_FILE_MAX_BYTES, Math.max(0, estRange - offset));
  }
}

function deductActiveFileReadSaving(ctx, store, absPath, fileSize, opts) {
  if (!store || !store.hasActiveFileReadSaving(ctx.sessionId, absPath)) return 0;
  const bytes = measureAllowedReadBytes(absPath, fileSize, opts);
  if (bytes <= 0) return 0;
  store.recordFileReadSaving({
    sessionId: ctx.sessionId,
    worktree: ctx.cwd,
    kind: "read_guard_large",
    tool: ctx.toolName,
    filePath: absPath,
    fileSize: Math.min(fileSize, READ_FILE_MAX_BYTES),
    returnedBytes: bytes,
    deductOnly: true,
    sliceRawBytes: 0
  });
  return bytes;
}

function logAction(cfg, fields, level = "info") {
  logDiag("hook", "pre_tool_action", fields, { level, config: cfg });
}

function tryReadDedup({ ctx, cfg, store, absPath, st, prevRead, latestContextTokens, hasExplicitRange, reqStart, reqEnd, deny }) {
  if (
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
    cfg.readGuard !== false &&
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

  if (!covers || ageMs > cfg.readDedupMaxAgeMs || !withinDelta) return null;

  const estRawBytes = hasExplicitRange
    ? Math.min(st.size, READ_FILE_MAX_BYTES, Math.max(256, (reqEnd - reqStart + 1) * 64))
    : Math.min(st.size, READ_FILE_MAX_BYTES);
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

function applyLargeFileGuard({ ctx, cfg, store, absPath, st, isSensitive, hasExplicitRange, reqStart, reqEnd, turnSeq, latestContextTokens, deny, allowWithUpdate }) {
  const rawRangeSpan = hasExplicitRange ? reqEnd - reqStart + 1 : Infinity;
  const isBlindRead = !hasExplicitRange || rawRangeSpan > MAX_EXPLICIT_RANGE_LINES;
  if (cfg.readGuard === false || !isBlindRead) return null;

  const isNoiseOversized = isNoiseFile(absPath, st.size) && st.size > cfg.noiseMaxReadBytes;
  const isLargeOversized = st.size > cfg.maxReadBytes;

  let effectiveEnd = reqEnd;
  let rangeSpan = rawRangeSpan;
  if (hasExplicitRange && (isNoiseOversized || isLargeOversized)) {
    const totalLines = countFileLinesUpTo(absPath, reqEnd);
    if (totalLines !== null) {
      effectiveEnd = Math.min(reqEnd, totalLines);
      rangeSpan = Math.max(0, effectiveEnd - reqStart + 1);
      if (rangeSpan <= MAX_EXPLICIT_RANGE_LINES) {
        return null;
      }
    }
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
      fileSize: Math.min(st.size, READ_FILE_MAX_BYTES),
      returnedBytes: outBytes
    });
    logAction(cfg, {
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

  if (isLargeOversized) {
    // When the caller already requested an explicit slice that only slightly exceeds 400 lines
    // (401..500 lines), gently cap EndLine to 400 lines instead of failing the call with a deny.
    if (hasExplicitRange && rangeSpan > MAX_EXPLICIT_RANGE_LINES && rangeSpan <= SOFT_CAP_EXPLICIT_RANGE_LINES) {
      const useLower = "startLine" in ctx.toolInput || "endLine" in ctx.toolInput;
      const startKey = useLower ? "startLine" : "StartLine";
      const endKey = useLower ? "endLine" : "EndLine";
      const cappedEnd = reqStart + MAX_EXPLICIT_RANGE_LINES - 1;
      const slice = measureRangeSlice(absPath, reqStart, cappedEnd, st.size, effectiveEnd);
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
        fileSize: Math.min(st.size, READ_FILE_MAX_BYTES),
        returnedBytes: slice.bytes,
        deductOnly: true,
        sliceRawBytes: slice.rawBytes
      });
      logAction(cfg, {
        action: "rewrite",
        kind: "read_guard_large",
        tool: ctx.toolName,
        sessionId: ctx.sessionId,
        target: path.basename(absPath),
        requestedSpan: rangeSpan,
        cappedEndLine: cappedEnd,
        rawBytes: st.size,
        returnedBytes: slice.bytes
      });
      return allowWithUpdate(
        { [startKey]: reqStart, [endKey]: cappedEnd },
        `[agy-pulse] Capped read range of ${path.basename(absPath)} from L${reqStart}-L${effectiveEnd} to L${reqStart}-L${cappedEnd} (<= ${MAX_EXPLICIT_RANGE_LINES} lines/call; continue from L${cappedEnd + 1} if needed).`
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
      fileSize: Math.min(st.size, READ_FILE_MAX_BYTES),
      returnedBytes: outBytes
    });
    logAction(cfg, {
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

  if (cfg.readHeadOverwrite !== false && !hasExplicitRange && st.size >= cfg.readHeadMinBytes) {
    const useLower = "startLine" in ctx.toolInput || "endLine" in ctx.toolInput;
    const startKey = useLower ? "startLine" : "StartLine";
    const endKey = useLower ? "endLine" : "EndLine";
    const maxLines = cfg.readHeadMaxLines || 250;
    const head = measureHeadSlice(absPath, maxLines, st.size);
    const savedBytes = Math.max(0, st.size - head.bytes);
    const minSavingsBytes = Math.max(READ_HEAD_MIN_SAVINGS_BYTES, Math.floor(st.size * READ_HEAD_MIN_SAVINGS_RATIO));
    // If the entire file already fits in <= maxLines and <= READ_FILE_MAX_BYTES,
    // or capping saves too little (<4 KB or <15%, e.g. SKILL.md trailing lines),
    // skip rewriting so we avoid useless truncation and preserve full-read snapshots.
    if ((head.fitsAll || savedBytes < minSavingsBytes) && st.size <= READ_FILE_MAX_BYTES) {
      return null;
    }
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

  if (!isMultimodal && (hasByteOffset || hasPartialStart || isInvertedRange)) {
    if (!isInvertedRange) {
      deductActiveFileReadSaving(ctx, store, absPath, st.size, {
        reqStart: startLine > 0 ? startLine : 1,
        reqEnd: hasExplicitRange ? endLine : 0,
        byteOffset: hasByteOffset ? byteOffset : 0
      });
    }
    return {};
  }

  const { latestContextTokens, transcriptPath } = syncTranscriptToStore(ctx, store, { config: cfg });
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

  const reqStart = startLine > 0 ? startLine : 1;
  const reqEnd = hasExplicitRange ? endLine : 0;
  const turnSeq = store.getSessionTurnSeq(ctx.sessionId);
  const prevRead = store.getFileRead(ctx.sessionId, absPath, ctx.subagentId);

  const dedupVerdict = tryReadDedup({
    ctx, cfg, store, absPath, st, prevRead, latestContextTokens, hasExplicitRange, reqStart, reqEnd, deny
  });
  if (dedupVerdict) return dedupVerdict;

  const diffVerdict = tryDiffRead({
    ctx, cfg, store, absPath, st, prevRead, isSensitive: sens.sensitive, isSubagent: resolveSubagent(),
    hasExplicitRange, turnSeq, latestContextTokens, deny
  });
  if (diffVerdict) return diffVerdict;

  const largeVerdict = applyLargeFileGuard({
    ctx, cfg, store, absPath, st, isSensitive: sens.sensitive, hasExplicitRange, reqStart, reqEnd,
    turnSeq, latestContextTokens, deny, allowWithUpdate
  });
  if (largeVerdict) return largeVerdict;

  const deductedBytes = deductActiveFileReadSaving(ctx, store, absPath, st.size, {
    reqStart,
    reqEnd: hasExplicitRange ? reqEnd : 0,
    byteOffset: 0
  });

  // Record allowed read and optional snapshot (never store sensitive file contents in SQLite)
  let isFull = !hasExplicitRange && st.size <= READ_FILE_MAX_BYTES;
  let recordedEnd = hasExplicitRange ? clampRecordedRangeEnd(absPath, reqStart, reqEnd, st.size) : reqEnd;
  let fullContentForSnap = null;
  const needSnap =
    isFull &&
    !sens.sensitive &&
    cfg.diffRead !== false &&
    st.size >= cfg.diffReadMinBytes &&
    st.size <= cfg.reviewMaxReadBytes &&
    !shouldSkipSnapshotPath(absPath, ctx.cwd) &&
    !resolveSubagent();

  if (isFull && (st.size >= cfg.readDedupMinBytes || needSnap)) {
    try {
      const content = fs.readFileSync(absPath, "utf8");
      const lineCount = content.split(/\r?\n/).length;
      if (lineCount > 800) {
        isFull = false;
        recordedEnd = 800;
      } else if (needSnap) {
        fullContentForSnap = content;
      }
    } catch {}
  }

  const recordedBytes =
    deductedBytes > 0
      ? deductedBytes
      : hasExplicitRange
        ? Math.min(st.size, Math.max(256, (reqEnd - reqStart + 1) * 64))
        : st.size;
  store.upsertFileRead({
    sessionId: ctx.sessionId,
    subagentId: ctx.subagentId,
    absPath,
    mtimeMs: st.mtimeMs,
    fileSize: st.size,
    startLine: reqStart,
    endLine: recordedEnd,
    isFull,
    readBytes: recordedBytes,
    turnSeq,
    contextTokens: latestContextTokens
  });

  if (isFull && needSnap && fullContentForSnap !== null) {
    try {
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
