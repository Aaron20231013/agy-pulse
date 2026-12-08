import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { logDiag } from "../core/diag-log.mjs";

const execFileAsync = promisify(execFile);

const GIT_SAFE_PREFIX = [
  "--no-pager",
  "--no-optional-locks",
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=",
  "-c", "diff.external=",
  "-c", "credential.helper="
];

const GIT_EXTDIFF_SUBCMDS = new Set(["diff", "show", "log"]);

const READONLY_GIT_SUBCMDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "tag",
  "rev-parse",
  "ls-files",
  "blame",
  "shortlog",
  "describe"
]);

const GLOBAL_BLOCKED_LONG_RE =
  /^--?(?:output|ext-diff|textconv|no-index|contents|git-dir|work-tree|upload-pack|receive-pack|config|config-env|exec|delete|force|move|copy|set-upstream(?:-to)?|track|unset-upstream|edit-description|sign|annotate|message|file|create-reflog|cleanup|edit)(?:=|$)/i;

// Per-subcommand disallowed single-letter short flags (avoids false positives on
// `git status -s`/`-u`, `git diff -M`/`-C`, `git log -s`, while strictly blocking
// mutating short flags on branch/tag and `-o` output redirection everywhere).
const SUBCMD_BLOCKED_SHORTS = {
  branch: new Set(["d", "D", "f", "m", "M", "c", "C", "u", "t", "o"]),
  tag: new Set(["d", "f", "a", "s", "u", "m", "F", "o"])
};
const DEFAULT_BLOCKED_SHORTS = new Set(["o"]);

export function splitShellArgs(str) {
  const out = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = "";
      else if (ch === "\\" && quote === '"' && i + 1 < str.length) cur += str[++i];
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function hasDisallowedShortFlag(arg, sub) {
  if (!arg || arg[0] !== "-" || arg.startsWith("--") || arg.length < 2) return false;
  const blocked = SUBCMD_BLOCKED_SHORTS[sub] || DEFAULT_BLOCKED_SHORTS;
  // Immediate flag with optional attached value like -o/tmp/x, -mfoo, -Ffile, -dfoo
  if (blocked.has(arg[1])) return true;
  // Combined short flag cluster like -df, -am, -uorigin/main
  if (/^-[a-zA-Z]{2,}$/.test(arg)) {
    for (let idx = 1; idx < arg.length; idx++) {
      if (blocked.has(arg[idx])) return true;
    }
  }
  return false;
}

export async function runReadOnlyGitQuery(pattern, targetDir, { config = null, env = process.env, dataDir = "" } = {}) {
  const argv = splitShellArgs(pattern);
  const sub = String(argv[0] || "").toLowerCase();
  if (!READONLY_GIT_SUBCMDS.has(sub)) {
    return { label: `git:${pattern}`, output: `Blocked non-read-only git subcommand: ${sub || "(none)"}`, rawBytes: 0 };
  }
  const restArgs = argv.slice(1);
  // Only inspect options before `--` for flag checks, while still checking positional args for branch/tag
  const sepIdx = restArgs.indexOf("--");
  const flagArgs = sepIdx === -1 ? restArgs : restArgs.slice(0, sepIdx);

  if (flagArgs.some((a) => GLOBAL_BLOCKED_LONG_RE.test(a) || hasDisallowedShortFlag(a, sub))) {
    logDiag("mcp", "batch_search_git_blocked", { sub, reason: "mutating_flag" }, { level: "warn", config, env, dataDir });
    return { label: `git:${pattern}`, output: "Blocked mutating git flag in batch_search.", rawBytes: 0 };
  }

  if (sub === "branch" || sub === "tag") {
    const hasListFlag = flagArgs.some(
      (a) =>
        /^(-l|--list|--contains|--merged|--no-merged|--points-at|--show-current)$/i.test(a) ||
        /^--(?:contains|merged|no-merged|points-at|sort|format)=/i.test(a)
    );
    const positional = restArgs.filter((a) => a !== "--" && !a.startsWith("-"));
    if (positional.length > 0 && !hasListFlag) {
      logDiag("mcp", "batch_search_git_blocked", { sub, reason: "positional_without_list" }, { level: "warn", config, env, dataDir });
      return {
        label: `git:${pattern}`,
        output: `Blocked mutating git ${sub} invocation; pass --list for read-only filtering.`,
        rawBytes: 0
      };
    }
  }

  const safeSubArgs = GIT_EXTDIFF_SUBCMDS.has(sub) ? [sub, "--no-ext-diff", "--no-textconv", ...restArgs] : argv;
  try {
    const { stdout, stderr } = await execFileAsync("git", [...GIT_SAFE_PREFIX, ...safeSubArgs], {
      cwd: targetDir,
      env,
      timeout: 8000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true
    });
    const text = (stdout || stderr || "(no output)").trim();
    return { label: `git ${pattern}`, output: text, rawBytes: Buffer.byteLength(text, "utf8") };
  } catch (err) {
    const out = String(err?.stdout || err?.stderr || err?.message || "git error").trim();
    return { label: `git ${pattern}`, output: out, rawBytes: Buffer.byteLength(out, "utf8") };
  }
}
