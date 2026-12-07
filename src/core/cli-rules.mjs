import path from "node:path";

export const CLI_MAX_BYTES = 8800;

const FILTERABLE_PATTERNS = [
  { name: "git-diff", re: /(?:^|\s|&&|\|\||;)git\s+(?:-C\s+\S+\s+)?diff\b/i },
  { name: "git-log", re: /(?:^|\s|&&|\|\||;)git\s+(?:-C\s+\S+\s+)?log\b/i },
  { name: "git-status", re: /(?:^|\s|&&|\|\||;)git\s+(?:-C\s+\S+\s+)?status\b/i },
  { name: "node-test", re: /(?:^|\s|&&|\|\||;)(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|build|check|typecheck)\b|(?:^|\s)node\s+--test\b|(?:^|\s)(?:vitest|jest|mocha|pytest|mvn|gradle|gradlew|cargo|go)\s+(?:test|check|build|install|verify|clippy)\b/i },
  { name: "docker-logs", re: /(?:^|\s|&&|\|\||;)(?:docker|kubectl)\s+(?:logs|compose\s+logs|describe)\b/i }
];

const UNSAFE_SHELL_REWRITE_RE = /(?:<<|>>|>\s*[^&]|<\s*\S|\bssh\b|\bdocker\s+exec\b|\bvim?\b|\bnano\b|\bless\b|\bmore\b)/i;

export function shouldFilterCommand(cmd) {
  if (typeof cmd !== "string") return { match: false, rule: "" };
  const trimmed = cmd.trim();
  if (!trimmed || trimmed.length > 4000) return { match: false, rule: "" };
  if (trimmed.includes("cli-filter.mjs") || trimmed.includes("AGY_PULSE_NO_FILTER")) {
    return { match: false, rule: "" };
  }
  if (UNSAFE_SHELL_REWRITE_RE.test(trimmed)) return { match: false, rule: "" };
  if (/\|\s*(?:head|tail|grep|rg|awk|sed|wc|Select-Object|Select-String)\b/i.test(trimmed)) {
    return { match: false, rule: "" };
  }
  // Allow targeted single-file `git diff -- <file>` as suggested by compactGitDiff tip
  if (/(?:^|\s)git\s+(?:-C\s+\S+\s+)?diff\b[^\n]*\s--\s+\S+/i.test(trimmed)) {
    return { match: false, rule: "" };
  }
  for (const p of FILTERABLE_PATTERNS) {
    if (p.re.test(trimmed)) return { match: true, rule: p.name };
  }
  return { match: false, rule: "" };
}

function stripAnsi(text) {
  return String(text || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function clipUtf8(str, maxBytes) {
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  const buf = Buffer.from(str, "utf8");
  let end = Math.max(0, maxBytes - 48);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, end).toString("utf8")}\n...[truncated by agy-pulse cli-filter]`;
}

function compactGitDiff(text, maxBytes) {
  const lines = text.split(/\r?\n/);
  const files = [];
  let cur = null;
  for (const line of lines) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) {
      cur = { file: m[2], added: 0, removed: 0, hunks: [] };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("@@")) {
      if (cur.hunks.length < 4) cur.hunks.push(line);
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      cur.added += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      cur.removed += 1;
    }
  }
  if (files.length === 0) return clipUtf8(text, maxBytes);
  const totalAdd = files.reduce((s, f) => s + f.added, 0);
  const totalDel = files.reduce((s, f) => s + f.removed, 0);
  const out = [`[agy-pulse cli-filter: git diff compacted — ${files.length} files, +${totalAdd}/-${totalDel}]`];
  for (const f of files.slice(0, 60)) {
    out.push(`  ${f.file} (+${f.added} -${f.removed})`);
    for (const h of f.hunks.slice(0, 2)) out.push(`    ${h}`);
  }
  if (files.length > 60) out.push(`  ...and ${files.length - 60} more files`);
  out.push("Tip: run `git diff -- <specific-file>` to inspect full hunks for one file.");
  return clipUtf8(out.join("\n"), maxBytes);
}

function compactTestOrBuildLog(text, maxBytes) {
  const lines = text.split(/\r?\n/);
  const failIdx = [];
  const summaryLines = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/(?:\bFAIL\b|\bERROR\b|AssertionError|not ok\b|Exception|Traceback|BUILD FAILURE|FAILED|✖|×)/i.test(l)) {
      failIdx.push(i);
    }
    if (/(?:^\s*(?:ℹ|#)\s*(?:tests|pass|fail|cancelled|skipped)|Tests?\s+run:|passed|failed|Build\s+(?:SUCCESS|FAILED)|Done in\s+)/i.test(l)) {
      summaryLines.push(l);
    }
  }

  const out = [`[agy-pulse cli-filter: compacted ${lines.length} lines -> <=${maxBytes}B]`];
  if (failIdx.length > 0) {
    out.push("--- Failures / Errors ---");
    const picked = new Set();
    for (const idx of failIdx.slice(0, 12)) {
      for (let j = Math.max(0, idx - 1); j <= Math.min(lines.length - 1, idx + 4); j++) {
        picked.add(j);
      }
    }
    for (const j of [...picked].sort((a, b) => a - b)) {
      out.push(lines[j]);
    }
  }
  if (summaryLines.length > 0) {
    out.push("--- Summary ---");
    out.push(...summaryLines.slice(-24));
  } else {
    out.push("--- Tail ---");
    out.push(...lines.slice(-45));
  }
  return clipUtf8(out.join("\n"), maxBytes);
}

export function compactCliOutput(rawOutput, { rule = "", maxBytes = CLI_MAX_BYTES } = {}) {
  const cleaned = stripAnsi(rawOutput);
  const rawBytes = Buffer.byteLength(cleaned, "utf8");
  if (rawBytes <= maxBytes) {
    return { text: cleaned, compacted: false, rawBytes, returnedBytes: rawBytes };
  }
  let text;
  if (rule === "git-diff" || /^diff --git /m.test(cleaned)) {
    text = compactGitDiff(cleaned, maxBytes);
  } else {
    text = compactTestOrBuildLog(cleaned, maxBytes);
  }
  const returnedBytes = Buffer.byteLength(text, "utf8");
  return { text, compacted: returnedBytes < rawBytes, rawBytes, returnedBytes };
}

/**
 * Detects unbounded shell file dump commands such as `cat big.js`, `type big.js`, `Get-Content big.js`
 * that do not slice, pipe, or redirect output.
 */
export function detectUnboundedFileDump(cmd, cwd = process.cwd()) {
  if (typeof cmd !== "string") return null;
  const trimmed = cmd.trim();
  if (!trimmed) return null;
  // Ignore pipelines, redirects, multi-command chains, or bounded flags (-Head/-Tail/-TotalCount)
  if (/[|><]|&&|\|\||;|\$(?:\(|[A-Za-z_])/.test(trimmed)) return null;
  if (/(?:-Head|-Tail|-TotalCount|-First|-Last|\bhead\b|\btail\b)/i.test(trimmed)) return null;

  // POSIX `cat <file>` (avoid flags other than -n/-b, support quoted paths with spaces)
  let m = /^(?:cat|nl)\s+(?:-[nbEsv]+\s+)*(?:"([^"]+)"|'([^']+)'|([^"'\s-][^"'\s]*))\s*$/.exec(trimmed);
  if (!m) {
    // PowerShell `Get-Content` / `gc`, plus Windows `type` (never match POSIX shell builtin `type`)
    const winPrefix = process.platform === "win32" ? "(?:type|Get-Content|gc)" : "(?:Get-Content|gc)";
    const re = new RegExp(`^${winPrefix}\\s+(?:-Raw\\s+|-Path\\s+)*(?:"([^"]+)"|'([^']+)'|([^"'\\s-][^"'\\s]*))\\s*$`, "i");
    m = re.exec(trimmed);
  }
  if (!m) return null;

  const target = (m[1] || m[2] || m[3] || "").trim();
  // Avoid matching PowerShell hash/env/special tokens or globs
  if (!target || /[*?{}[\]$@#]/.test(target)) return null;
  return {
    tool: trimmed.split(/\s+/)[0],
    rawTarget: target,
    resolvedPath: path.isAbsolute(target) ? path.resolve(target) : path.resolve(cwd || process.cwd(), target)
  };
}
