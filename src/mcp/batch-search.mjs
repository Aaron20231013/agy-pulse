import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag } from "../core/diag-log.mjs";
import { clipUtf8, detectSensitiveFile, redactSecrets } from "../core/security.mjs";

const execFileAsync = promisify(execFile);
const HARD_MAX_CHARS = 8800;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "target", ".next", ".nuxt", ".venv", "__pycache__"]);
const RG_SENSITIVE_EXCLUDES = [
  "!.env", "!.env.*", "!*.env", "!.envrc",
  "!*.pem", "!*.key", "!*.p12", "!*.pfx", "!*.jks", "!*.keystore", "!master.key",
  "!id_rsa", "!id_ed25519", "!id_ecdsa", "!id_dsa",
  "!credentials.json", "!service_account*.json", "!service-account*.json",
  "!secrets.json", "!secret.json", "!secrets.yml", "!secret.yml", "!secrets.yaml", "!secret.yaml", "!secrets.toml", "!secret.toml",
  "!.npmrc", "!.pypirc", "!.netrc", "!_netrc", "!.git-credentials",
  "!.ssh/**", "!.aws/**", "!.gnupg/**", "!.kube/**", "!.docker/config.json"
];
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

let cachedRgPath;

export function resolveRgBinary() {
  if (cachedRgPath !== undefined) return cachedRgPath;
  const candidates = process.platform === "win32"
    ? ["rg.exe", "rg"]
    : ["rg", "/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"];
  for (const bin of candidates) {
    if (bin.includes("/") || bin.includes("\\")) {
      try {
        fs.accessSync(bin, fs.constants.X_OK);
        if (fs.statSync(bin).isFile()) {
          cachedRgPath = bin;
          return bin;
        }
      } catch {}
    } else {
      const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
      for (const dir of pathDirs) {
        const full = path.join(dir, bin);
        try {
          fs.accessSync(full, fs.constants.X_OK);
          if (fs.statSync(full).isFile()) {
            cachedRgPath = full;
            return full;
          }
        } catch {}
      }
    }
  }
  cachedRgPath = "";
  return "";
}

function splitShellArgs(str) {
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

function walkFilesNode(rootDir, maxFiles = 2000) {
  const results = [];
  const stack = [rootDir];
  while (stack.length > 0 && results.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        results.push(full);
        if (results.length >= maxFiles) break;
      }
    }
  }
  return results;
}

function globSegmentToRegex(seg) {
  return String(seg || "")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\?/g, "__QMARK__")
    .replace(/\*\*\//g, "__DBL_STAR_SLASH__")
    .replace(/\*\*/g, "__DBL_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DBL_STAR_SLASH__/g, "(?:.*/)?")
    .replace(/__DBL_STAR__/g, ".*")
    .replace(/__QMARK__/g, "[^/]");
}

function globToRegex(glob) {
  let s = String(glob || "*").replace(/\\/g, "/");
  // Convert simple single-level {a,b} groups before escaping, applying full glob rules per branch
  const braces = [];
  s = s.replace(/\{([^{}]+)\}/g, (_, inner) => {
    const idx = braces.length;
    braces.push(inner.split(",").map((p) => globSegmentToRegex(p)).join("|"));
    return `__BRACE_${idx}__`;
  });
  let escaped = globSegmentToRegex(s);
  for (let i = 0; i < braces.length; i++) {
    escaped = escaped.replace(`__BRACE_${i}__`, () => `(?:${braces[i]})`);
  }
  return new RegExp(`(?:^|/)${escaped}$`, "i");
}

function isSafeFallbackRegex(pattern) {
  if (pattern.length > 256) return false;
  // Reject classic catastrophic backtracking nested quantifiers like (a+)+ or (.*a){20}
  if (/\([^)]*[+*?]\s*\)\s*[+*{]/.test(pattern)) return false;
  return true;
}

function extractRgLinePath(line) {
  // Match content line "path:12:text" or context line "path-11-text"
  const m = /^(.+?)(?::\d+:|-\d+-)/.exec(line);
  if (m) return m[1];
  // Count mode "path:3"
  const mc = /^(.+?):\d+$/.exec(line);
  if (mc) return mc[1];
  // Fallback (avoid splitting Windows drive prefix like C:\...)
  const colon = line.indexOf(":");
  if (colon > 1) return line.slice(0, colon);
  return line;
}

function filterSensitiveRgLines(lines, targetDir, denySensitive) {
  if (!denySensitive) return lines;
  const out = [];
  let filteredCount = 0;
  let prevDropped = false;
  for (const line of lines) {
    if (line === "--") {
      if (!prevDropped) out.push(line);
      prevDropped = false;
      continue;
    }
    const rel = extractRgLinePath(line);
    const candidate = path.resolve(targetDir, rel);
    if (detectSensitiveFile(candidate, targetDir).sensitive) {
      filteredCount += 1;
      prevDropped = true;
      continue;
    }
    prevDropped = false;
    out.push(line);
  }
  if (filteredCount > 0) {
    logDiag("mcp", "batch_search_sensitive_filtered", { filteredCount, targetDir });
  }
  return out;
}

async function runSingleQuery(q, baseCwd, rgBin, cfg = {}) {
  const type = String(q?.type || "text").toLowerCase();
  const pattern = String(q?.pattern || "");
  if (!pattern) return { label: `${type}:(empty)`, output: "(empty pattern)", rawBytes: 0 };
  const denySensitive = cfg.sensitiveFileGuard === "deny";

  const targetPath = q?.path ? path.resolve(baseCwd, q.path) : baseCwd;
  if (!fs.existsSync(targetPath)) {
    return { label: `${type}:${pattern}`, output: `(path not found: ${q?.path || baseCwd})`, rawBytes: 0 };
  }
  const targetStat = fs.statSync(targetPath);
  const isSingleFile = targetStat.isFile();
  if (denySensitive && isSingleFile) {
    const sens = detectSensitiveFile(targetPath, baseCwd);
    if (sens.sensitive) {
      return { label: `${type}:${pattern}`, output: `(blocked by sensitiveFileGuard: ${sens.reason})`, rawBytes: 0 };
    }
  }
  const targetDir = isSingleFile ? path.dirname(targetPath) : targetPath;
  const rgTargetArg = isSingleFile ? path.basename(targetPath) : ".";
  const maxResults = Math.min(200, Math.max(1, Number(q?.maxResults || 40)));
  const outputMode = q?.outputMode || "content";

  if (type === "git") {
    const argv = splitShellArgs(pattern);
    const sub = String(argv[0] || "").toLowerCase();
    if (!READONLY_GIT_SUBCMDS.has(sub)) {
      return { label: `git:${pattern}`, output: `Blocked non-read-only git subcommand: ${sub || "(none)"}`, rawBytes: 0 };
    }
    const restArgs = argv.slice(1);
    const mutatingFlagRe =
      /^--?(?:output|ext-diff|textconv|no-index|contents|git-dir|work-tree|upload-pack|receive-pack|config|config-env|exec|delete|force|move|copy|set-upstream(?:-to)?|track|unset-upstream|edit-description|sign|annotate|message|file)(?:=|$)/i;
    const shortMutating = new Set(["-d", "-D", "-f", "-m", "-M", "-c", "-C", "-s", "-u", "-o"]);
    const hasMutatingShortFlag = (arg) => {
      if (shortMutating.has(arg)) return true;
      if (/^-[a-zA-Z]{2,}$/.test(arg)) {
        for (let idx = 1; idx < arg.length; idx++) {
          if (shortMutating.has(`-${arg[idx]}`)) return true;
        }
      }
      return false;
    };
    if (restArgs.some((a) => mutatingFlagRe.test(a) || hasMutatingShortFlag(a))) {
      logDiag("mcp", "batch_search_git_blocked", { sub, reason: "mutating_flag" }, { level: "warn" });
      return { label: `git:${pattern}`, output: "Blocked mutating git flag in batch_search.", rawBytes: 0 };
    }
    if (sub === "branch" || sub === "tag") {
      const hasListFlag = restArgs.some(
        (a) =>
          /^(-l|--list|--contains|--merged|--no-merged|--points-at|--show-current)$/i.test(a) ||
          /^--(?:contains|merged|no-merged|points-at|sort|format)=/i.test(a)
      );
      const positional = restArgs.filter((a) => !a.startsWith("-"));
      if (positional.length > 0 && !hasListFlag) {
        logDiag("mcp", "batch_search_git_blocked", { sub, reason: "positional_without_list" }, { level: "warn" });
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

  if (type === "glob") {
    if (rgBin) {
      try {
        const args = ["--files", "--glob", pattern];
        if (denySensitive) {
          for (const ex of RG_SENSITIVE_EXCLUDES) args.push("--glob", ex);
        }
        const { stdout } = await execFileAsync(rgBin, args, {
          cwd: targetDir,
          timeout: 8000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true
        });
        const lines = filterSensitiveRgLines(stdout.trim().split(/\r?\n/).filter(Boolean), targetDir, denySensitive);
        const clipped = lines.slice(0, maxResults).join("\n");
        const suffix = lines.length > maxResults ? `\n...(${lines.length - maxResults} more files)` : "";
        return {
          label: `glob:${pattern}`,
          output: clipped ? `${clipped}${suffix}` : "(no matches)",
          rawBytes: Buffer.byteLength(stdout, "utf8")
        };
      } catch (err) {
        if (err?.code === 1) return { label: `glob:${pattern}`, output: "(no matches)", rawBytes: 0 };
      }
    }
    let re;
    try {
      re = globToRegex(pattern);
    } catch (err) {
      return { label: `glob:${pattern}`, output: `Invalid glob: ${err?.message || String(err)}`, rawBytes: 0 };
    }
    const files = walkFilesNode(targetDir)
      .filter((f) => !denySensitive || !detectSensitiveFile(f, targetDir).sensitive)
      .map((f) => path.relative(targetDir, f).replace(/\\/g, "/"))
      .filter((rel) => re.test(rel));
    const clipped = files.slice(0, maxResults).join("\n");
    return {
      label: `glob:${pattern}`,
      output: clipped || "(no matches)",
      rawBytes: Buffer.byteLength(files.join("\n"), "utf8")
    };
  }

  // text / regex
  if (rgBin) {
    const args = ["--no-heading", "--color=never"];
    if (type === "text") args.push("-F");
    if (q.caseSensitive === true) args.push("--case-sensitive");
    else if (q.caseSensitive === false) args.push("--ignore-case");
    else args.push("--smart-case");
    if (q.multiline) args.push("-U");
    if (q.glob) args.push("--glob", String(q.glob));
    if (denySensitive) {
      for (const ex of RG_SENSITIVE_EXCLUDES) args.push("--glob", ex);
    }
    if (q.fileType) args.push("--type", String(q.fileType));
    if (outputMode === "files_with_matches") args.push("--files-with-matches");
    else if (outputMode === "count") args.push("--count");
    else {
      args.push("-n");
      if (Number(q.contextLines) > 0) args.push("-C", String(Math.min(5, Math.floor(Number(q.contextLines)))));
    }
    args.push("--max-count", String(maxResults));
    args.push("--", pattern, rgTargetArg);

    try {
      const { stdout } = await execFileAsync(rgBin, args, {
        cwd: targetDir,
        timeout: 8000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      });
      const lines = filterSensitiveRgLines(stdout.trim().split(/\r?\n/).filter(Boolean), targetDir, denySensitive);
      const shown = lines.slice(0, maxResults * 2).join("\n");
      const extra = lines.length > maxResults * 2 ? `\n...(${lines.length - maxResults * 2} more lines)` : "";
      return {
        label: `${type}:${pattern}`,
        output: shown ? `${shown}${extra}` : "(no matches)",
        rawBytes: Buffer.byteLength(stdout, "utf8")
      };
    } catch (err) {
      if (err?.code === 1) return { label: `${type}:${pattern}`, output: "(no matches)", rawBytes: 0 };
      const msg = String(err?.stderr || err?.message || "rg failed").trim();
      return { label: `${type}:${pattern}`, output: msg, rawBytes: Buffer.byteLength(msg, "utf8") };
    }
  }

  // Pure Node fallback when rg is unavailable
  const flags = q.caseSensitive ? "" : "i";
  if (type === "regex" && !isSafeFallbackRegex(pattern)) {
    logDiag("mcp", "batch_search_unsafe_regex", { pattern }, { level: "warn" });
    return { label: `${type}:${pattern}`, output: "Blocked unsafe/complex regex in fallback search.", rawBytes: 0 };
  }
  let matcher;
  try {
    matcher =
      type === "regex"
        ? new RegExp(pattern, flags)
        : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  } catch (err) {
    return { label: `${type}:${pattern}`, output: `Invalid regex: ${err?.message || String(err)}`, rawBytes: 0 };
  }
  let globRe = null;
  if (q.glob) {
    try {
      globRe = globToRegex(q.glob);
    } catch (err) {
      return { label: `${type}:${pattern}`, output: `Invalid glob: ${err?.message || String(err)}`, rawBytes: 0 };
    }
  }
  const files = isSingleFile ? [targetPath] : walkFilesNode(targetDir);
  const hits = [];
  let rawBytes = 0;

  for (const abs of files) {
    if (denySensitive && detectSensitiveFile(abs, targetDir).sensitive) continue;
    const rel = path.relative(targetDir, abs).replace(/\\/g, "/");
    if (globRe && !globRe.test(rel)) continue;
    let st;
    try {
      st = fs.statSync(abs);
      if (st.size > 1024 * 1024) continue;
    } catch {
      continue;
    }
    let content;
    try {
      content = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    if (content.includes("\0")) continue;
    const lines = content.split(/\r?\n/);
    let fileCount = 0;
    for (let i = 0; i < lines.length; i++) {
      if (matcher.test(lines[i])) {
        fileCount += 1;
        if (outputMode === "content") {
          const entry = `${rel}:${i + 1}:${lines[i].slice(0, 220)}`;
          rawBytes += Buffer.byteLength(entry, "utf8");
          if (hits.length < maxResults) hits.push(entry);
        }
      }
    }
    if (fileCount > 0) {
      if (outputMode === "files_with_matches" && hits.length < maxResults) hits.push(rel);
      else if (outputMode === "count" && hits.length < maxResults) hits.push(`${rel}:${fileCount}`);
    }
  }

  return {
    label: `${type}:${pattern}`,
    output: hits.length > 0 ? hits.join("\n") : "(no matches)",
    rawBytes: Math.max(rawBytes, Buffer.byteLength(hits.join("\n"), "utf8"))
  };
}

export async function executeBatchSearch(args = {}, opts = {}) {
  const cwd = path.resolve(args.cwd || process.cwd());
  const queries = Array.isArray(args.queries) ? args.queries.slice(0, 12) : [];
  if (queries.length === 0) {
    return { text: "Error: queries must be a non-empty array.", rawBytes: 0, returnedBytes: 0, isError: true };
  }
  const maxChars = Math.min(HARD_MAX_CHARS, Math.max(512, Number(args.maxChars || HARD_MAX_CHARS)));
  const rgBin = opts.rgBin !== undefined ? opts.rgBin : resolveRgBinary();
  const cfg = getEffectiveConfig();

  const results = await Promise.all(queries.map((q) => runSingleQuery(q, cwd, rgBin, cfg)));
  let totalRawBytes = 0;
  const sections = [];
  for (const r of results) {
    totalRawBytes += r.rawBytes;
    sections.push(`### [${r.label}]\n${r.output}`);
  }

  let text = sections.join("\n\n");
  if (cfg.secretRedaction !== false) {
    text = redactSecrets(text).text;
  }
  text = clipUtf8(text, maxChars, "\n...[truncated by agy-pulse batch_search]");
  const returnedBytes = Buffer.byteLength(text, "utf8");
  return {
    text,
    rawBytes: Math.max(totalRawBytes, returnedBytes),
    returnedBytes
  };
}
