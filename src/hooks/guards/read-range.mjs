import fs from "node:fs";

export const READ_FILE_MAX_BYTES = 46080;
const CHUNK_BYTES = 65536;
const DEFAULT_LINES = 800;

// The host paginates the numbered UTF-8 text ("N: text" joined with LF),
// not the original byte stream. Keep source and rendered lengths separate.
export function measureReadRange(absPath, st, { start = 1, end = 0, offset = 0, capAt = 0 } = {}) {
  const limit = end || start + DEFAULT_LINES - 1;
  if (![start, limit, offset].every(Number.isSafeInteger) || start < 1 || limit < start || offset < 0) return null;
  let fd;
  let line = 0;
  let sourceBytes = 0;
  let rendered = 0;
  let actualEndLine = start - 1;
  let capped = null;
  let pos = 0;
  let lineStart = 0;
  const snapshot = () => ({
    effectiveEnd: line,
    span: Math.max(0, line - start + 1),
    sourceBytes,
    bytes: Math.min(READ_FILE_MAX_BYTES, Math.max(0, rendered - offset)),
    actualEndLine,
    byteTruncated: rendered > offset + READ_FILE_MAX_BYTES,
    fitsAll: start === 1 && offset === 0 && lineStart === st.size && rendered <= READ_FILE_MAX_BYTES
  });
  function finishLine(next, eol) {
    const size = next - lineStart;
    lineStart = next;
    line++;
    if (line < start) return;
    sourceBytes += size;
    rendered += (line === start ? 0 : 1) + String(line).length + 2 + size - eol;
    if (!offset && rendered <= READ_FILE_MAX_BYTES) actualEndLine = line;
    if (line === capAt) capped = snapshot();
  }

  try {
    fd = fs.openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    const deadline = Date.now() + 1500;
    let previous = -1;
    while (pos < st.size && line < limit) {
      // Leave time for the hook to return. Unknown coverage must never deny a retry.
      if (Date.now() > deadline) return null;
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos);
      if (!n) return null;
      const chunk = buf.subarray(0, n);
      let from = 0;
      while (line < limit) {
        const nl = chunk.indexOf(10, from);
        if (nl < 0) break;
        const crlf = (nl === 0 ? previous : chunk[nl - 1]) === 13;
        finishLine(pos + nl + 1, crlf ? 2 : 1);
        from = nl + 1;
      }
      previous = chunk[n - 1];
      pos += n;
    }
    if (line < limit && lineStart < st.size) finishLine(st.size, 0);
    const after = fs.fstatSync(fd);
    if (st.size !== after.size || st.mtimeMs !== after.mtimeMs) return null;
    return { ...snapshot(), capped };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}
