import fs from "node:fs";
import path from "node:path";
import { getEffectiveConfig } from "../core/config.mjs";
import { fileVersionFromStat } from "../core/fs-utils.mjs";
import { logDiag } from "../core/diag-log.mjs";
import { getOrBuildCachedOutline } from "../core/outline.mjs";
import { clipUtf8, detectSensitiveFile, normalizeUserPath, redactSecrets } from "../core/security.mjs";
import {
  allocateSectionBudgets,
  clipSectionText,
  MAX_FILE_SAVINGS_BASELINE,
  READ_SLICES_DEFAULT_SINGLE,
  READ_SLICES_PER_EXTRA,
  resolveBatchMaxChars
} from "./budget.mjs";

const MAX_READ_FILE_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS_PER_FIELD = 40;

function clipSliceLines(bodyLines, budget, totalFileLines) {
  const full = bodyLines.join("\n");
  const fullBytes = Buffer.byteLength(full, "utf8");
  if (fullBytes <= budget) return { text: full, truncated: false };
  if (budget <= 0) return { text: "", truncated: fullBytes > 0 };

  const codeLineIndices = [];
  for (let i = 0; i < bodyLines.length; i++) {
    if (/^\d+: /.test(bodyLines[i])) codeLineIndices.push(i);
  }
  const totalCodeLines = codeLineIndices.length;

  const kept = [];
  let accBytes = 0;
  let shownCodeLines = 0;
  let lastLineNum = 0;

  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    const m = /^(\d+): /.exec(line);
    const nextShown = shownCodeLines + (m ? 1 : 0);
    const nextLast = m ? Number(m[1]) : lastLineNum;
    const remCode = Math.max(0, totalCodeLines - nextShown);
    const estSuffix =
      nextLast > 0
        ? `\n...[truncated at L${nextLast}/${totalFileLines}, ${remCode} lines omitted]`
        : "\n...[truncated by agy-pulse read_slices]";
    if (accBytes + lineBytes + Buffer.byteLength(estSuffix, "utf8") > budget) {
      break;
    }
    kept.push(line);
    accBytes += lineBytes;
    shownCodeLines = nextShown;
    lastLineNum = nextLast;
  }

  if (kept.length === 0) {
    return clipSectionText(full, budget, "\n...[truncated by agy-pulse read_slices]");
  }
  const remCode = Math.max(0, totalCodeLines - shownCodeLines);
  const suffix =
    lastLineNum > 0
      ? `\n...[truncated at L${lastLineNum}/${totalFileLines}, ${remCode} lines omitted]`
      : "\n...[truncated by agy-pulse read_slices]";
  return { text: `${kept.join("\n")}${suffix}`, truncated: true };
}

function parseLineRangeSpec(spec) {
  const s = String(spec || "").trim();
  if (!s) return null;
  // Support Windows drive letters like C:\path\file.js:1-10,20-30
  const m = /^(.*):(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/.exec(s);
  if (!m) return null;
  const rawPath = m[1];
  const ranges = m[2].split(",").map((seg) => {
    const [a, b] = seg.split("-").map((n) => Math.max(1, parseInt(n, 10)));
    return [a, Number.isFinite(b) ? Math.max(a, b) : a];
  });
  return { path: rawPath, ranges };
}

function validateReadableFile(rawPath, cwd, cfg, { header, tooLargeLabel, env, dataDir }) {
  const abs = normalizeUserPath(rawPath, cwd, env);
  if (!abs) {
    return { ok: false, message: `${header}\n(file not found)` };
  }
  const sens = detectSensitiveFile(rawPath, cwd, env);
  if (sens.sensitive && cfg.sensitiveFileGuard === "deny") {
    return { ok: false, message: `${header}\n(blocked by sensitiveFileGuard: ${sens.reason})` };
  }
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return { ok: false, message: `${header}\n(file not found)` };
  }
  if (!st.isFile()) {
    return { ok: false, message: `${header}\n(not a regular file)` };
  }
  if (st.size > MAX_READ_FILE_BYTES) {
    return { ok: false, message: `${header}\n(${tooLargeLabel}: ${(st.size / 1024 / 1024).toFixed(1)} MB)` };
  }
  if (sens.sensitive && cfg.sensitiveFileGuard === "warn") {
    logDiag(
      "mcp",
      "read_slices_sensitive_warn",
      { target: path.basename(abs), reason: sens.reason },
      { level: "warn", config: cfg, env, dataDir }
    );
  }
  return { ok: true, abs, st, sens };
}

export async function executeReadSlices(args = {}, { store = null, env = process.env, dataDir = "" } = {}) {
  const cwd = path.resolve(args.cwd || process.cwd());
  const cfg = getEffectiveConfig(env);

  const rawOutlines = Array.isArray(args.outlines) ? args.outlines : [];
  const rawLineRanges = Array.isArray(args.lineRanges) ? args.lineRanges : [];
  const rawSlices = Array.isArray(args.slices) ? args.slices : [];

  const outlines = rawOutlines.slice(0, MAX_ITEMS_PER_FIELD);
  const sliceItems = [];
  let truncatedCount = Math.max(0, rawOutlines.length - outlines.length);

  for (const lr of rawLineRanges.slice(0, MAX_ITEMS_PER_FIELD)) {
    const parsed = parseLineRangeSpec(lr);
    if (parsed) sliceItems.push(parsed);
  }
  truncatedCount += Math.max(0, rawLineRanges.length - MAX_ITEMS_PER_FIELD);

  for (const s of rawSlices.slice(0, MAX_ITEMS_PER_FIELD)) {
    if (s && typeof s.path === "string" && Array.isArray(s.ranges)) {
      sliceItems.push({ path: s.path, ranges: s.ranges });
    }
  }
  truncatedCount += Math.max(0, rawSlices.length - MAX_ITEMS_PER_FIELD);

  if (outlines.length === 0 && sliceItems.length === 0) {
    return { text: "Error: provide at least one entry in outlines, lineRanges, or slices.", rawBytes: 0, returnedBytes: 0, isError: true };
  }

  const maxChars = resolveBatchMaxChars(args.maxChars, outlines.length + sliceItems.length, {
    defaultSingle: READ_SLICES_DEFAULT_SINGLE,
    perExtra: READ_SLICES_PER_EXTRA
  });
  const sections = [];
  let totalRawBytes = 0;

  for (const rawPath of outlines) {
    const check = validateReadableFile(rawPath, cwd, cfg, {
      header: `## Outline: ${rawPath}`,
      tooLargeLabel: "file too large for outline",
      env,
      dataDir
    });
    if (!check.ok) {
      sections.push({ kind: "error", header: "", body: check.message });
      continue;
    }
    const { abs, st, sens } = check;
    const baselineBytes = Math.min(st.size, MAX_FILE_SAVINGS_BASELINE);
    totalRawBytes += baselineBytes;
    let outline = getOrBuildCachedOutline(store, abs, st, cfg, {
      sensitive: sens.sensitive,
      maxBytes: MAX_READ_FILE_BYTES
    });
    if (sens.sensitive && cfg.sensitiveFileGuard === "warn") {
      outline = `! Warning: ${sens.reason}\n${outline}`;
    }
    const nl = outline.indexOf("\n");
    const header = nl >= 0 ? outline.slice(0, nl + 1) : "";
    const body = nl >= 0 ? outline.slice(nl + 1) : outline;
    sections.push({
      kind: "outline",
      path: abs,
      fileVersion: fileVersionFromStat(st),
      fileSize: baselineBytes,
      header,
      body,
      chunkBytes: Buffer.byteLength(outline, "utf8")
    });
  }

  for (const item of sliceItems) {
    const check = validateReadableFile(item.path, cwd, cfg, {
      header: `### ${item.path}`,
      tooLargeLabel: "file too large",
      env,
      dataDir
    });
    if (!check.ok) {
      sections.push({ kind: "error", header: "", body: check.message });
      continue;
    }
    const { abs, st, sens } = check;
    let content;
    try {
      content = fs.readFileSync(abs, "utf8");
    } catch (err) {
      sections.push({ kind: "error", header: "", body: `### ${item.path}\n(unable to read file: ${err?.message || "read error"})` });
      continue;
    }
    const lines = content.split(/\r?\n/);
    const rel = path.relative(cwd, abs).replace(/\\/g, "/") || path.basename(abs);
    const header = `### ${rel} (${lines.length} lines)\n`;
    const bodyLines = [];
    if (sens.sensitive && cfg.sensitiveFileGuard === "warn") {
      bodyLines.push(`! Warning: ${sens.reason}`);
    }
    for (const r of item.ranges) {
      if (!Array.isArray(r) || r.length === 0) continue;
      const start = Math.max(1, Math.min(lines.length, Math.floor(Number(r[0] || 1))));
      const end = Math.max(start, Math.min(lines.length, Math.floor(Number(r[1] || start))));
      bodyLines.push(`-- L${start}-L${end} --`);
      for (let i = start; i <= end; i++) {
        bodyLines.push(`${i}: ${lines[i - 1] ?? ""}`);
      }
    }
    const body = bodyLines.join("\n");
    const chunkBytes = Buffer.byteLength(`${header}${body}`, "utf8");
    totalRawBytes += chunkBytes;
    sections.push({
      kind: "slice",
      path: abs,
      fileVersion: fileVersionFromStat(st),
      fileSize: Math.min(st.size, MAX_FILE_SAVINGS_BASELINE),
      header,
      body,
      bodyLines,
      totalFileLines: lines.length,
      chunkBytes
    });
  }

  const noteBlock =
    truncatedCount > 0 ? `Note: ${truncatedCount} additional entry(ies) omitted (max ${MAX_ITEMS_PER_FIELD} per field).` : "";
  const noteReserve = noteBlock ? Buffer.byteLength(noteBlock, "utf8") + 2 : 0;

  const budgetInputs = sections.map((s) => ({
    headerBytes: Buffer.byteLength(s.header, "utf8"),
    bodyBytes: Buffer.byteLength(s.body, "utf8")
  }));
  const budgets = allocateSectionBudgets(budgetInputs, maxChars, { separatorBytes: 2, reserveBytes: noteReserve });

  let anyTruncated = false;
  const renderedChunks = [];
  const fileItems = [];

  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const budget = budgets[i];
    let clipped;
    if (s.kind === "slice") {
      clipped = clipSliceLines(s.bodyLines, budget, s.totalFileLines);
    } else {
      clipped = clipSectionText(s.body, budget, "\n...[truncated by agy-pulse read_slices]");
    }
    if (clipped.truncated) anyTruncated = true;
    const chunkText = `${s.header}${clipped.text}`;
    renderedChunks.push(chunkText);
    if (s.kind === "outline" || s.kind === "slice") {
      fileItems.push({
        mode: s.kind,
        path: s.path,
        fileVersion: s.fileVersion,
        fileSize: s.fileSize,
        chunkBytes: s.chunkBytes,
        returnedBytes: Buffer.byteLength(chunkText, "utf8")
      });
    }
  }

  if (noteBlock) renderedChunks.push(noteBlock);

  let text = renderedChunks.join("\n\n");
  if (cfg.secretRedaction !== false) {
    text = redactSecrets(text).text;
  }
  const beforeFinalClip = Buffer.byteLength(text, "utf8");
  text = clipUtf8(text, maxChars, "\n...[truncated by agy-pulse read_slices]");
  const returnedBytes = Buffer.byteLength(text, "utf8");
  if (returnedBytes < beforeFinalClip) anyTruncated = true;

  const sumItemRet = fileItems.reduce((acc, it) => acc + it.returnedBytes, 0);
  const scaledItems = fileItems.map((it) => {
    let ret = it.returnedBytes;
    if (fileItems.length === 1) {
      ret = returnedBytes;
    } else if (sumItemRet > 0 && returnedBytes < sumItemRet) {
      ret = Math.max(1, Math.round((it.returnedBytes / sumItemRet) * returnedBytes));
    }
    return {
      mode: it.mode,
      path: it.path,
      fileVersion: it.fileVersion,
      fileSize: it.fileSize,
      chunkBytes: it.chunkBytes,
      returnedBytes: ret
    };
  });
  return {
    text,
    rawBytes: Math.max(totalRawBytes, returnedBytes),
    returnedBytes,
    fileItems: scaledItems,
    truncated: anyTruncated
  };
}
