import path from "node:path";
import { clipUtf8, normalizeUserPath } from "./security.mjs";

export const CLI_MAX_BYTES = 8800;
const WIN_DUMP_RE = new RegExp(
  `^${process.platform === "win32" ? "(?:type|Get-Content|gc)" : "Get-Content"}\\s+(?:(?:-Raw|-ReadCount\\s+\\d+|-Encoding\\s+\\S+|-ErrorAction\\s+\\S+|-LiteralPath|-Path)\\s+)*(?:"([^"]+)"|'([^']+)'|([^"'\\s-][^"'\\s]*))\\s*$`,
  "i"
);

// Order test/build & logs before git-status/diff/log so compound commands like
// `git status && npm test` pick the failure-preserving compactor.
const FILTERABLE_PATTERNS = [
  { name: "node-test", re: /(?:^|&&|\|\||;)\s*(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|build|check|typecheck)\b|node\s+--test\b|(?:vitest|jest|mocha|pytest|mvn|gradle|gradlew|cargo|go)\s+(?:run\b|test|check|build|install|verify|clippy)\b)/i },
  { name: "docker-logs", re: /(?:^|&&|\|\||;)\s*(?:docker|kubectl)\s+(?:logs|compose\s+logs|describe)\b/i },
  { name: "git-diff", re: /(?:^|&&|\|\||;)\s*git\s+(?:-C\s+\S+\s+)?diff\b/i },
  { name: "git-log", re: /(?:^|&&|\|\||;)\s*git\s+(?:-C\s+\S+\s+)?log\b/i },
  { name: "git-status", re: /(?:^|&&|\|\||;)\s*git\s+(?:-C\s+\S+\s+)?status\b/i }
];

const UNSAFE_SHELL_REWRITE_RE = /(?:<<|>>|>\s*[^&]|<\s*\S|\bssh\b|\bdocker\s+exec\b|\bvim?\b|\bnano\b|\bless\b|\bmore\b)/i;
const STREAMING_FLAG_RE = /(?:^|\s)(?:-f|--follow|-w|--watch)\b/i;
const SIDE_EFFECT_ORCHESTRATION_RE =
  /\b(?:npm|pnpm|yarn|bun)\s+(?:version|publish)\b|\bgit\s+(?:-C\s+\S+\s+)?(?:commit|push|rebase|merge|cherry-pick|reset|checkout|switch|tag)\b/i;

function stripQuotedText(cmd) {
  return String(cmd || "").replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, " ");
}

function isCompactGitSegment(seg) {
  const trimmed = String(seg || "").trim();
  if (!trimmed) return false;
  // Allow single-file `git diff -- <file>` and compact stat/name summaries (without patch flags)
  if (
    /^git\s+(?:-C\s+\S+\s+)?diff\b[^\n]*\s--\s+\S+/i.test(trimmed) ||
    (/^git\s+(?:-C\s+\S+\s+)?diff\b[^\n]*\s--(?:stat|shortstat|numstat|name-only|name-status)\b/i.test(trimmed) &&
      !/(?:^|\s)(?:-p|--patch)\b/i.test(trimmed))
  ) {
    return true;
  }
  // Allow `git status` with short/porcelain flags, including combined short flags like `-sb`, `-sbu` (unless verbose)
  if (
    /^git\s+(?:-C\s+\S+\s+)?status\b[^\n]*\s(?:-[bzu]*s[bzu]*|--short|--porcelain(?:=\S+)?)(?=\s|$)/i.test(trimmed) &&
    !/(?:^|\s)(?:-v|--verbose)\b/i.test(trimmed)
  ) {
    return true;
  }
  const logMatch = /^git\s+(?:-C\s+\S+\s+)?log\b([^\n]*)$/i.exec(trimmed);
  if (logMatch) {
    const args = logMatch[1];
    const hasPatch = /(?:^|\s)(?:-p|--patch|--raw|-U\d*)\b/i.test(args);
    const cnt = /(?:\s-n\s*|\s--max-count=|\s-)(\d+)\b/.exec(args);
    const count = cnt ? Number(cnt[1]) : 0;
    if (
      count > 0 &&
      count <= 30 &&
      !hasPatch &&
      /(?:--oneline\b|--format(?:=|\s|$)|--pretty(?:=|\s|$)|--name-only\b|--name-status\b|--shortstat\b)/i.test(args)
    ) {
      return true;
    }
    // Small bounded `git log -n N` (<=15 commits) without patch stays well under CLI_MAX_BYTES
    if (count > 0 && count <= 15 && !hasPatch && !/(?:^|\s)--stat\b/i.test(args)) {
      return true;
    }
  }
  return false;
}

export function shouldFilterCommand(cmd) {
  if (typeof cmd !== "string") return { match: false, rule: "" };
  const trimmed = cmd.trim();
  if (!trimmed || trimmed.length > 4000) return { match: false, rule: "" };
  // Never wrap multi-line scripts (e.g. release/deploy orchestrations) in a base64 cli-filter wrapper
  if (/[\r\n]/.test(trimmed)) return { match: false, rule: "" };
  if (trimmed.includes("cli-filter.mjs") || trimmed.includes("AGY_PULSE_NO_FILTER")) {
    return { match: false, rule: "" };
  }
  if (UNSAFE_SHELL_REWRITE_RE.test(trimmed)) return { match: false, rule: "" };
  const unquoted = stripQuotedText(trimmed);
  if (STREAMING_FLAG_RE.test(unquoted)) return { match: false, rule: "" };
  if (SIDE_EFFECT_ORCHESTRATION_RE.test(unquoted)) return { match: false, rule: "" };
  // Vitest without `run` defaults to watch mode; never buffer a watch session
  if (/(?:^|&&|\|\||;)\s*vitest\b/i.test(unquoted) && !/\brun\b/i.test(unquoted)) {
    return { match: false, rule: "" };
  }
  if (/\|\s*(?:head|tail|grep|rg|awk|sed|wc|Select-Object|Select-String)\b/i.test(unquoted)) {
    return { match: false, rule: "" };
  }

  const segments = unquoted
    .split(/(?:&&|\|\||;)/)
    .map((s) => s.trim())
    .filter(Boolean);
  let bestPriority = FILTERABLE_PATTERNS.length;
  let bestRule = "";
  for (const seg of segments) {
    if (isCompactGitSegment(seg)) continue;
    for (let i = 0; i < bestPriority; i++) {
      if (FILTERABLE_PATTERNS[i].re.test(seg)) {
        bestPriority = i;
        bestRule = FILTERABLE_PATTERNS[i].name;
        break;
      }
    }
  }
  return bestRule ? { match: true, rule: bestRule } : { match: false, rule: "" };
}

export function stripAnsi(text) {
  // CSI (colors/cursor) plus OSC (e.g. OSC 8 hyperlinks, window titles) terminated by BEL or ST.
  // OSC body excludes ESC/BEL, so an unterminated sequence fails in linear time (no ReDoS).
  return String(text || "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function clipCliUtf8(str, maxBytes) {
  return clipUtf8(str, maxBytes, "\n...[truncated by agy-pulse cli-filter]");
}

function compactHeadTail(text, maxBytes, label) {
  const lines = text.split(/\r?\n/);
  const headCount = lines.length > 55 ? 40 : Math.min(25, lines.length);
  const tailCount = lines.length > 55 ? 15 : lines.length > 35 ? 10 : 0;
  const head = lines.slice(0, headCount);
  const tail = tailCount > 0 ? lines.slice(Math.max(headCount, lines.length - tailCount)) : [];
  const omitted = Math.max(0, lines.length - head.length - tail.length);
  const out = [`[agy-pulse cli-filter: ${label} compacted ${lines.length} lines -> <=${maxBytes}B]`, ...head];
  if (omitted > 0) out.push(`...(${omitted} lines omitted)...`);
  if (tail.length > 0) out.push(...tail);
  return clipCliUtf8(out.join("\n"), maxBytes);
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
  if (files.length === 0) return clipCliUtf8(text, maxBytes);
  const totalAdd = files.reduce((s, f) => s + f.added, 0);
  const totalDel = files.reduce((s, f) => s + f.removed, 0);
  const out = [`[agy-pulse cli-filter: git diff compacted — ${files.length} files, +${totalAdd}/-${totalDel}]`];
  for (const f of files.slice(0, 60)) {
    out.push(`  ${f.file} (+${f.added} -${f.removed})`);
    for (const h of f.hunks.slice(0, 2)) out.push(`    ${h}`);
  }
  if (files.length > 60) out.push(`  ...and ${files.length - 60} more files`);
  out.push("Tip: run `git diff -- <specific-file>` to inspect full hunks for one file.");
  return clipCliUtf8(out.join("\n"), maxBytes);
}

function compactTestOrBuildLog(text, maxBytes, { exitCode = 0 } = {}) {
  const lines = text.split(/\r?\n/);
  const failIdx = [];
  const summaryLines = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/(?:\bFAIL\b|\bERROR\b|Error\b|not ok\b|Exception|Traceback|BUILD FAILURE|FAILED|\bpanic:|\bfatal:|TS\d{4}:|error\[E\d+\]|✖|×)/i.test(l)) {
      failIdx.push(i);
    }
    if (/(?:^\s*(?:ℹ|#)\s*(?:tests|pass|fail|cancelled|skipped)|Tests?\s+run:|passed|failed|Build\s+(?:SUCCESS|FAILED)|Done in\s+)/i.test(l)) {
      summaryLines.push(l);
    }
  }

  const out = [`[agy-pulse cli-filter: compacted ${lines.length} lines -> <=${maxBytes}B]`];
  if (failIdx.length > 0) {
    out.push(exitCode === 0 ? "--- Key Matches ---" : "--- Failures / Errors ---");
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
  }
  if (summaryLines.length === 0 || (failIdx.length === 0 && exitCode !== 0)) {
    out.push("--- Tail ---");
    const headerBytes = Buffer.byteLength(out.join("\n"), "utf8");
    const tailBudget = Math.max(512, maxBytes - headerBytes - 64);
    const pickedTail = [];
    let tailBytes = 0;
    const tailSlice = lines.slice(-45);
    for (let k = tailSlice.length - 1; k >= 0; k--) {
      const line = tailSlice[k];
      const lb = Buffer.byteLength(line, "utf8") + 1;
      if (pickedTail.length > 0 && tailBytes + lb > tailBudget) break;
      pickedTail.push(line);
      tailBytes += lb;
    }
    pickedTail.reverse();
    out.push(...pickedTail);
  }
  return clipCliUtf8(out.join("\n"), maxBytes);
}

export function compactCliOutput(rawOutput, { rule = "", maxBytes = CLI_MAX_BYTES, exitCode = 0 } = {}) {
  const cleaned = stripAnsi(rawOutput);
  const rawBytes = Buffer.byteLength(cleaned, "utf8");
  if (rawBytes <= maxBytes) {
    return { text: cleaned, compacted: false, rawBytes, returnedBytes: rawBytes };
  }
  let text;
  if (rule === "git-diff" || (!rule && /^diff --git /m.test(cleaned))) {
    text = compactGitDiff(cleaned, maxBytes);
  } else if (rule === "git-log" || rule === "git-status") {
    text = compactHeadTail(cleaned, maxBytes, rule);
  } else {
    text = compactTestOrBuildLog(cleaned, maxBytes, { exitCode });
  }
  const returnedBytes = Buffer.byteLength(text, "utf8");
  return { text, compacted: returnedBytes < rawBytes, rawBytes, returnedBytes };
}

/**
 * Detects unbounded shell file dump commands such as `cat big.js`, `type big.js`, `Get-Content big.js`
 * that do not slice, pipe, or redirect output.
 */
export function detectUnboundedFileDump(cmd, cwd = process.cwd(), env = process.env) {
  if (typeof cmd !== "string") return null;
  let trimmed = cmd.trim();
  if (!trimmed) return null;
  let baseCwd = cwd || process.cwd();
  // Unwrap a single leading directory switch such as `cd src && cat huge.js` or `Set-Location src; gc huge.js`
  const cdLead = /^(?:cd|Set-Location|sl)\s+(?:"([^"]+)"|'([^']+)'|([^"'\s;&|]+))\s*(?:&&|;)\s*(.+)$/i.exec(trimmed);
  if (cdLead) {
    const dirArg = (cdLead[1] || cdLead[2] || cdLead[3] || "").trim();
    if (dirArg && !/[*?{}[\]$@#]/.test(dirArg)) {
      baseCwd = normalizeUserPath(dirArg, baseCwd, env) || path.resolve(baseCwd, dirArg);
      trimmed = cdLead[4].trim();
    }
  }
  // Ignore pipelines, redirects, multi-command chains, or bounded flags (-Head/-Tail/-TotalCount)
  if (/[|><]|&&|\|\||;|\$(?:\(|[A-Za-z_])/.test(trimmed)) return null;
  if (/(?:-Head|-Tail|-TotalCount|-First|-Last|\bhead\b|\btail\b)/i.test(trimmed)) return null;

  // POSIX `cat <file>` (avoid flags other than -n/-b, support quoted paths with spaces)
  let m = /^(?:cat|nl)\s+(?:-[nbEsv]+\s+)*(?:"([^"]+)"|'([^']+)'|([^"'\s-][^"'\s]*))\s*$/.exec(trimmed);
  if (!m) {
    m = WIN_DUMP_RE.exec(trimmed);
  }
  if (!m) return null;

  const target = (m[1] || m[2] || m[3] || "").trim();
  // Avoid matching PowerShell hash/env/special tokens or globs
  if (!target || /[*?{}[\]$@#]/.test(target)) return null;
  return {
    tool: trimmed.split(/\s+/)[0],
    rawTarget: target,
    resolvedPath: normalizeUserPath(target, baseCwd, env) || (path.isAbsolute(target) ? path.resolve(target) : path.resolve(baseCwd, target))
  };
}
