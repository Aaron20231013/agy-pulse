/**
 * Clean-room compact unified diff generator for State-3 edit-then-read responses.
 * Uses prefix/suffix trimming + bounded LCS matrix so large files stay fast and bounded.
 */
export function buildCompactUnifiedDiff(oldText, newText, { contextLines = 2, maxBytes = 6500, label = "file" } = {}) {
  const a = String(oldText || "").split(/\r?\n/);
  const b = String(newText || "").split(/\r?\n/);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  if (start > endA && start > endB) {
    return { changed: false, truncated: false, diff: "" };
  }

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  const ops = [];

  if (midA.length * midB.length <= 250000) {
    const m = midA.length;
    const n = midB.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: " ", line: midA[i], lineA: start + i + 1, lineB: start + j + 1 });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: "-", line: midA[i], lineA: start + i + 1, lineB: start + j + 1 });
        i += 1;
      } else {
        ops.push({ type: "+", line: midB[j], lineA: start + i + 1, lineB: start + j + 1 });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: "-", line: midA[i], lineA: start + i + 1, lineB: start + j + 1 });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: "+", line: midB[j], lineA: start + i + 1, lineB: start + j + 1 });
      j += 1;
    }
  } else {
    for (let i = 0; i < midA.length; i++) ops.push({ type: "-", line: midA[i], lineA: start + i + 1, lineB: start + 1 });
    for (let j = 0; j < midB.length; j++) ops.push({ type: "+", line: midB[j], lineA: start + 1, lineB: start + j + 1 });
  }

  // Add leading/trailing equal context from trimmed regions
  const leadStart = Math.max(0, start - contextLines);
  const fullOps = [];
  for (let i = leadStart; i < start; i++) {
    fullOps.push({ type: " ", line: a[i], lineA: i + 1, lineB: i + 1 });
  }
  fullOps.push(...ops);
  const trailCount = Math.min(contextLines, a.length - 1 - endA);
  for (let k = 1; k <= trailCount; k++) {
    fullOps.push({ type: " ", line: a[endA + k], lineA: endA + k + 1, lineB: endB + k + 1 });
  }

  // Group changed ops into compact hunks
  const out = [`--- a/${label}`, `+++ b/${label}`];
  let idx = 0;
  while (idx < fullOps.length) {
    while (idx < fullOps.length && fullOps[idx].type === " ") idx += 1;
    if (idx >= fullOps.length) break;
    const hStart = Math.max(0, idx - contextLines);
    let hEnd = idx;
    let eqRun = 0;
    while (hEnd < fullOps.length) {
      if (fullOps[hEnd].type === " ") {
        eqRun += 1;
        if (eqRun > contextLines * 2) {
          hEnd -= eqRun - contextLines - 1;
          break;
        }
      } else {
        eqRun = 0;
      }
      hEnd += 1;
    }
    const slice = fullOps.slice(hStart, Math.min(fullOps.length, hEnd));
    const aStart = slice[0]?.lineA || 1;
    const bStart = slice[0]?.lineB || 1;
    const aCount = slice.filter((x) => x.type !== "+").length;
    const bCount = slice.filter((x) => x.type !== "-").length;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) out.push(`${op.type}${op.line}`);
    idx = hEnd;
  }

  const diff = out.join("\n");
  if (Buffer.byteLength(diff, "utf8") > maxBytes) {
    return { changed: true, truncated: true, diff: "" };
  }
  return { changed: true, truncated: false, diff };
}
