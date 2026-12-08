import fs from "node:fs";
import path from "node:path";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag } from "../core/diag-log.mjs";
import { getOrBuildCachedOutline } from "../core/outline.mjs";
import { clipUtf8, detectSensitiveFile, normalizeUserPath, redactSecrets } from "../core/security.mjs";

const HARD_MAX_CHARS = 8800;
const MAX_READ_FILE_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS_PER_FIELD = 40;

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
  const maxChars = Math.min(HARD_MAX_CHARS, Math.max(512, Number(args.maxChars || HARD_MAX_CHARS)));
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

  const chunks = [];
  const fileItems = [];
  let totalRawBytes = 0;

  for (const rawPath of outlines) {
    const check = validateReadableFile(rawPath, cwd, cfg, {
      header: `## Outline: ${rawPath}`,
      tooLargeLabel: "file too large for outline",
      env,
      dataDir
    });
    if (!check.ok) {
      chunks.push(check.message);
      continue;
    }
    const { abs, st, sens } = check;
    totalRawBytes += st.size;
    let outline = getOrBuildCachedOutline(store, abs, st, cfg, {
      sensitive: sens.sensitive,
      maxBytes: MAX_READ_FILE_BYTES
    });
    if (sens.sensitive && cfg.sensitiveFileGuard === "warn") {
      outline = `! Warning: ${sens.reason}\n${outline}`;
    }
    chunks.push(outline);
    fileItems.push({ path: abs, fileSize: st.size, chunkBytes: Buffer.byteLength(outline, "utf8") });
  }

  for (const item of sliceItems) {
    const check = validateReadableFile(item.path, cwd, cfg, {
      header: `### ${item.path}`,
      tooLargeLabel: "file too large",
      env,
      dataDir
    });
    if (!check.ok) {
      chunks.push(check.message);
      continue;
    }
    const { abs, st, sens } = check;
    let content;
    try {
      content = fs.readFileSync(abs, "utf8");
    } catch (err) {
      chunks.push(`### ${item.path}\n(unable to read file: ${err?.message || "read error"})`);
      continue;
    }
    totalRawBytes += st.size;
    const lines = content.split(/\r?\n/);
    const rel = path.relative(cwd, abs).replace(/\\/g, "/") || path.basename(abs);
    const out = [`### ${rel} (${lines.length} lines)`];
    if (sens.sensitive && cfg.sensitiveFileGuard === "warn") {
      out.push(`! Warning: ${sens.reason}`);
    }
    for (const r of item.ranges) {
      if (!Array.isArray(r) || r.length === 0) continue;
      const start = Math.max(1, Math.min(lines.length, Math.floor(Number(r[0] || 1))));
      const end = Math.max(start, Math.min(lines.length, Math.floor(Number(r[1] || start))));
      out.push(`-- L${start}-L${end} --`);
      for (let i = start; i <= end; i++) {
        out.push(`${i}: ${lines[i - 1] ?? ""}`);
      }
    }
    const sliceText = out.join("\n");
    chunks.push(sliceText);
    fileItems.push({ path: abs, fileSize: st.size, chunkBytes: Buffer.byteLength(sliceText, "utf8") });
  }

  if (truncatedCount > 0) {
    chunks.push(`Note: ${truncatedCount} additional entry(ies) omitted (max ${MAX_ITEMS_PER_FIELD} per field).`);
  }

  let text = chunks.join("\n\n");
  if (cfg.secretRedaction !== false) {
    text = redactSecrets(text).text;
  }
  text = clipUtf8(text, maxChars, "\n...[truncated by agy-pulse read_slices]");
  const returnedBytes = Buffer.byteLength(text, "utf8");
  const totalChunkBytes = fileItems.reduce((acc, it) => acc + it.chunkBytes, 0);
  const scaledItems = fileItems.map((it) => {
    let ret = it.chunkBytes;
    if (fileItems.length === 1) {
      ret = returnedBytes;
    } else if (totalChunkBytes > 0 && returnedBytes < totalChunkBytes) {
      ret = Math.max(1, Math.round((it.chunkBytes / totalChunkBytes) * returnedBytes));
    }
    return { path: it.path, fileSize: it.fileSize, returnedBytes: ret };
  });
  return {
    text,
    rawBytes: Math.max(totalRawBytes, returnedBytes),
    returnedBytes,
    fileItems: scaledItems
  };
}
