import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag } from "../core/diag-log.mjs";
import { clipUtf8, detectSensitiveFile, redactSecrets, RG_SENSITIVE_IGLOBS } from "../core/security.mjs";
import {
  allocateSectionBudgets,
  clipSectionText,
  MAX_CMD_SAVINGS_BASELINE,
  resolveBatchMaxChars
} from "./budget.mjs";
import { runReadOnlyGitQuery } from "./git-query.mjs";

const execFileAsync = promisify(execFile);
const MAX_QUERIES = 12;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "target", ".next", ".nuxt", ".venv", "__pycache__"]);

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
  if (/\([^)]*[+*?]\s*\)\s*[+*{]/.test(pattern)) return false;
  return true;
}

function isExistingFileCached(targetDir, relCandidate, cache) {
  if (!relCandidate) return false;
  if (cache && cache.has(relCandidate)) return cache.get(relCandidate);
  let ok = false;
  try {
    ok = fs.statSync(path.resolve(targetDir, relCandidate)).isFile();
  } catch {}
  if (cache) cache.set(relCandidate, ok);
  return ok;
}

function extractRgLinePath(line, { mode = "content", hasContext = false, targetDir = "", existsCache = null } = {}) {
  if (mode === "glob" || mode === "files_with_matches") return line;
  if (mode === "count") {
    const mc = /^(.+):\d+$/.exec(line);
    return mc ? mc[1] : line;
  }

  // Content match lines: path:lineno:text
  let firstColonCand = "";
  for (const m of line.matchAll(/:\d+:/g)) {
    if (m.index <= 0) continue;
    const cand = line.slice(0, m.index);
    if (!firstColonCand) firstColonCand = cand;
    if (isExistingFileCached(targetDir, cand, existsCache)) return cand;
  }

  // Context lines when -C is active: path-lineno-text
  // Check actual file existence so directory names containing -<digits>- (e.g. app-12-cfg/.env) never bypass filtering.
  if (hasContext) {
    let firstDashCand = "";
    for (const m of line.matchAll(/-\d+-/g)) {
      if (m.index <= 0) continue;
      const cand = line.slice(0, m.index);
      if (!firstDashCand) firstDashCand = cand;
      if (isExistingFileCached(targetDir, cand, existsCache)) return cand;
    }
    if (firstColonCand) return firstColonCand;
    if (firstDashCand) return firstDashCand;
  } else if (firstColonCand) {
    return firstColonCand;
  }

  return line;
}

function filterSensitiveRgLines(
  lines,
  targetDir,
  denySensitive,
  { mode = "content", hasContext = false, config = null, env = process.env, dataDir = "" } = {}
) {
  if (!denySensitive) return lines;
  const out = [];
  const existsCache = new Map();
  let filteredCount = 0;
  let prevDropped = false;
  for (const line of lines) {
    if (line === "--") {
      if (!prevDropped) out.push(line);
      prevDropped = false;
      continue;
    }
    const rel = extractRgLinePath(line, { mode, hasContext, targetDir, existsCache });
    const candidate = path.resolve(targetDir, rel);
    if (detectSensitiveFile(candidate, targetDir, env).sensitive) {
      filteredCount += 1;
      prevDropped = true;
      continue;
    }
    prevDropped = false;
    out.push(line);
  }
  if (filteredCount > 0) {
    logDiag("mcp", "batch_search_sensitive_filtered", { filteredCount, targetDir }, { config, env, dataDir });
  }
  return out;
}

async function runSingleQuery(q, baseCwd, rgBin, cfg = {}, { env = process.env, dataDir = "" } = {}) {
  const type = String(q?.type || "text").toLowerCase();
  const pattern = String(q?.pattern || "");
  if (!pattern) return { label: `${type}:(empty)`, output: "(empty pattern)", rawBytes: 0 };
  const denySensitive = cfg.sensitiveFileGuard === "deny";

  const targetPath = q?.path ? path.resolve(baseCwd, q.path) : baseCwd;
  let targetStat;
  try {
    targetStat = fs.statSync(targetPath);
  } catch {
    return { label: `${type}:${pattern}`, output: `(path not found: ${q?.path || baseCwd})`, rawBytes: 0 };
  }
  const isSingleFile = targetStat.isFile();
  if (denySensitive && isSingleFile) {
    const sens = detectSensitiveFile(targetPath, baseCwd, env);
    if (sens.sensitive) {
      return { label: `${type}:${pattern}`, output: `(blocked by sensitiveFileGuard: ${sens.reason})`, rawBytes: 0 };
    }
  }
  const targetDir = isSingleFile ? path.dirname(targetPath) : targetPath;
  const rgTargetArg = isSingleFile ? path.basename(targetPath) : ".";
  const maxResults = Math.min(200, Math.max(1, Number(q?.maxResults || 40)));
  const outputMode = q?.outputMode || "content";

  if (type === "git") {
    return runReadOnlyGitQuery(pattern, targetDir, { config: cfg, env, dataDir });
  }

  if (type === "glob") {
    if (rgBin) {
      try {
        const args = ["--files", "--glob", pattern];
        if (denySensitive) {
          for (const ex of RG_SENSITIVE_IGLOBS) args.push("--iglob", ex);
        }
        const { stdout } = await execFileAsync(rgBin, args, {
          cwd: targetDir,
          env,
          timeout: 8000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true
        });
        const lines = filterSensitiveRgLines(stdout.trim().split(/\r?\n/).filter(Boolean), targetDir, denySensitive, {
          mode: "glob",
          config: cfg,
          env,
          dataDir
        });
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
      .filter((f) => !denySensitive || !detectSensitiveFile(f, targetDir, env).sensitive)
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
  const contextLines = outputMode === "content" && Number(q.contextLines) > 0
    ? Math.min(5, Math.floor(Number(q.contextLines)))
    : 0;

  if (rgBin) {
    const args = ["--no-heading", "--color=never"];
    if (type === "text") args.push("-F");
    if (q.caseSensitive === true) args.push("--case-sensitive");
    else if (q.caseSensitive === false) args.push("--ignore-case");
    else args.push("--smart-case");
    if (q.multiline) args.push("-U");
    if (q.glob) args.push("--glob", String(q.glob));
    if (denySensitive) {
      for (const ex of RG_SENSITIVE_IGLOBS) args.push("--iglob", ex);
    }
    if (q.fileType) args.push("--type", String(q.fileType));
    if (outputMode === "files_with_matches") args.push("--files-with-matches");
    else if (outputMode === "count") args.push("--count");
    else {
      args.push("-n");
      if (contextLines > 0) args.push("-C", String(contextLines));
    }
    args.push("--max-count", String(maxResults));
    args.push("--", pattern, rgTargetArg);

    try {
      const { stdout } = await execFileAsync(rgBin, args, {
        cwd: targetDir,
        env,
        timeout: 8000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      });
      const lines = filterSensitiveRgLines(stdout.trim().split(/\r?\n/).filter(Boolean), targetDir, denySensitive, {
        mode: outputMode,
        hasContext: contextLines > 0,
        config: cfg,
        env,
        dataDir
      });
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
    logDiag("mcp", "batch_search_unsafe_regex", { pattern }, { level: "warn", config: cfg, env, dataDir });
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
    if (denySensitive && detectSensitiveFile(abs, targetDir, env).sensitive) continue;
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
  const env = opts.env || process.env;
  const dataDir = opts.dataDir || "";
  const cwd = path.resolve(args.cwd || process.cwd());
  const rawQueries = Array.isArray(args.queries) ? args.queries : [];
  const queries = rawQueries.slice(0, MAX_QUERIES);
  if (queries.length === 0) {
    return { text: "Error: queries must be a non-empty array.", rawBytes: 0, returnedBytes: 0, isError: true };
  }
  const maxChars = resolveBatchMaxChars(args.maxChars, queries.length);
  const rgBin = opts.rgBin !== undefined ? opts.rgBin : resolveRgBinary();
  const cfg = getEffectiveConfig(env);

  const results = await Promise.all(queries.map((q) => runSingleQuery(q, cwd, rgBin, cfg, { env, dataDir })));
  let totalRawBytes = 0;
  let savingsRawBytes = 0;
  const noteBlock =
    rawQueries.length > MAX_QUERIES
      ? `Note: ${rawQueries.length - MAX_QUERIES} additional query(ies) omitted (max ${MAX_QUERIES} per batch_search call).`
      : "";
  const noteReserve = noteBlock ? Buffer.byteLength(noteBlock, "utf8") + 2 : 0;

  const prepared = results.map((r) => {
    totalRawBytes += r.rawBytes;
    savingsRawBytes += Math.min(r.rawBytes, MAX_CMD_SAVINGS_BASELINE);
    const header = `### [${r.label}]\n`;
    return {
      ...r,
      header,
      headerBytes: Buffer.byteLength(header, "utf8"),
      bodyBytes: Buffer.byteLength(r.output, "utf8")
    };
  });
  const budgets = allocateSectionBudgets(prepared, maxChars, { separatorBytes: 2, reserveBytes: noteReserve });
  let anyTruncated = Boolean(noteBlock);
  const sections = prepared.map((r, idx) => {
    const clipped = clipSectionText(r.output, budgets[idx], `\n...[truncated ${r.bodyBytes}B -> ${budgets[idx]}B]`);
    if (clipped.truncated) anyTruncated = true;
    return `${r.header}${clipped.text}`;
  });
  if (noteBlock) sections.push(noteBlock);

  let text = sections.join("\n\n");
  if (cfg.secretRedaction !== false) {
    text = redactSecrets(text).text;
  }
  const beforeFinalClip = Buffer.byteLength(text, "utf8");
  text = clipUtf8(text, maxChars, "\n...[truncated by agy-pulse batch_search]");
  const returnedBytes = Buffer.byteLength(text, "utf8");
  if (returnedBytes < beforeFinalClip) anyTruncated = true;
  return {
    text,
    rawBytes: Math.max(totalRawBytes, returnedBytes),
    savingsRawBytes: Math.max(savingsRawBytes, returnedBytes),
    budgetBytes: maxChars,
    returnedBytes,
    truncated: anyTruncated
  };
}
