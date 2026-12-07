import fs from "node:fs";
import path from "node:path";
import { getEffectiveConfig } from "../core/config.mjs";
import { buildOutline } from "../core/outline.mjs";
import { clipUtf8, detectSensitiveFile, normalizeUserPath, redactSecrets } from "../core/security.mjs";

const HARD_MAX_CHARS = 8800;
const MAX_READ_FILE_BYTES = 4 * 1024 * 1024;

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

export async function executeReadSlices(args = {}, { store = null } = {}) {
  const cwd = path.resolve(args.cwd || process.cwd());
  const maxChars = Math.min(HARD_MAX_CHARS, Math.max(512, Number(args.maxChars || HARD_MAX_CHARS)));
  const cfg = getEffectiveConfig();

  const outlines = Array.isArray(args.outlines) ? args.outlines : [];
  const sliceItems = [];

  if (Array.isArray(args.lineRanges)) {
    for (const lr of args.lineRanges) {
      const parsed = parseLineRangeSpec(lr);
      if (parsed) sliceItems.push(parsed);
    }
  }
  if (Array.isArray(args.slices)) {
    for (const s of args.slices) {
      if (s && typeof s.path === "string" && Array.isArray(s.ranges)) {
        sliceItems.push({ path: s.path, ranges: s.ranges });
      }
    }
  }

  if (outlines.length === 0 && sliceItems.length === 0) {
    return { text: "Error: provide at least one entry in outlines, lineRanges, or slices.", rawBytes: 0, returnedBytes: 0, isError: true };
  }

  const chunks = [];
  const fileItems = [];
  let totalRawBytes = 0;

  for (const rawPath of outlines) {
    const abs = normalizeUserPath(rawPath, cwd);
    if (!abs || !fs.existsSync(abs)) {
      chunks.push(`## Outline: ${rawPath}\n(file not found)`);
      continue;
    }
    const sens = detectSensitiveFile(rawPath, cwd);
    if (sens.sensitive && cfg.sensitiveFileGuard === "deny") {
      chunks.push(`## Outline: ${rawPath}\n(blocked by sensitiveFileGuard: ${sens.reason})`);
      continue;
    }
    const st = fs.statSync(abs);
    if (!st.isFile()) {
      chunks.push(`## Outline: ${rawPath}\n(not a regular file)`);
      continue;
    }
    if (st.size > MAX_READ_FILE_BYTES) {
      chunks.push(`## Outline: ${rawPath}\n(file too large for outline: ${(st.size / 1024 / 1024).toFixed(1)} MB)`);
      continue;
    }
    totalRawBytes += st.size;
    let outline = null;
    if (store && cfg.outlineDb !== false && !sens.sensitive) {
      try {
        outline = store.getCachedOutline(abs, st.mtimeMs, st.size);
      } catch {}
    }
    if (!outline) {
      const content = fs.readFileSync(abs, "utf8");
      outline = buildOutline(content, abs);
      if (store && cfg.outlineDb !== false && !sens.sensitive) {
        try {
          store.setCachedOutline(abs, st.mtimeMs, st.size, outline);
        } catch {}
      }
    }
    if (sens.sensitive && cfg.sensitiveFileGuard === "warn") {
      outline = `! Warning: ${sens.reason}\n${outline}`;
    }
    chunks.push(outline);
    fileItems.push({ path: abs, fileSize: st.size, chunkBytes: Buffer.byteLength(outline, "utf8") });
  }

  for (const item of sliceItems) {
    const abs = normalizeUserPath(item.path, cwd);
    if (!abs || !fs.existsSync(abs)) {
      chunks.push(`### ${item.path}\n(file not found)`);
      continue;
    }
    const sens = detectSensitiveFile(item.path, cwd);
    if (sens.sensitive && cfg.sensitiveFileGuard === "deny") {
      chunks.push(`### ${item.path}\n(blocked by sensitiveFileGuard: ${sens.reason})`);
      continue;
    }
    const st = fs.statSync(abs);
    if (!st.isFile()) {
      chunks.push(`### ${item.path}\n(not a regular file)`);
      continue;
    }
    if (st.size > MAX_READ_FILE_BYTES) {
      chunks.push(`### ${item.path}\n(file too large: ${(st.size / 1024 / 1024).toFixed(1)} MB)`);
      continue;
    }
    totalRawBytes += st.size;
    const content = fs.readFileSync(abs, "utf8");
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
