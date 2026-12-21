import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectUnboundedFileDump, shouldFilterCommand } from "../../core/cli-rules.mjs";
import { logDiag } from "../../core/diag-log.mjs";
import { getOrBuildCachedOutline } from "../../core/outline.mjs";
import { fileVersionFromStat } from "../../core/fs-utils.mjs";
import { syncTranscriptToStore } from "../runtime.mjs";
import { detectSensitiveFile } from "../../core/security.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_FILTER_SCRIPT = path.resolve(THIS_DIR, "..", "cli-filter.mjs");

const MAX_SHELL_DUMP_SAVINGS_BASELINE = 65536;

const BINARY_MEDIA_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp",
  ".pdf", ".mp4", ".mov", ".mp3", ".wav", ".zip", ".gz", ".tar", ".wasm"
]);

function isExempt(absPath, cfg) {
  const ext = path.extname(absPath).toLowerCase();
  if (Array.isArray(cfg.exemptExtensions) && cfg.exemptExtensions.some((e) => e.toLowerCase() === ext)) {
    return true;
  }
  const slash = absPath.replace(/\\/g, "/").toLowerCase();
  if (Array.isArray(cfg.exemptPaths) && cfg.exemptPaths.some((p) => slash.includes(String(p).replace(/\\/g, "/").toLowerCase()))) {
    return true;
  }
  return false;
}

function quoteShellArg(s) {
  if (process.platform === "win32") {
    return `'${String(s).replace(/'/g, "''")}'`;
  }
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

export function handleRunCommand(ctx, cfg, store, { deny, allowWithUpdate }) {
  const cmdKey = "CommandLine" in ctx.toolInput ? "CommandLine" : "command";
  const rawCmd = String(ctx.toolInput[cmdKey] || "").trim();
  if (!rawCmd) return {};
  const cmdCwd = String(ctx.toolInput.Cwd || ctx.toolInput.cwd || ctx.toolInput.workdir || ctx.cwd || process.cwd()).trim();

  // 1. Unbounded shell file dump guard (cat / type / Get-Content) + sensitive file check
  const dump = detectUnboundedFileDump(rawCmd, cmdCwd);
  if (dump) {
    const sens = detectSensitiveFile(dump.resolvedPath, cmdCwd);
    if (cfg.sensitiveFileGuard !== "off" && sens.sensitive) {
      logDiag(
        "hook",
        "pre_tool_action",
        {
          action: cfg.sensitiveFileGuard === "deny" ? "deny" : "warn",
          kind: "sensitive_file_guard",
          tool: "run_command",
          sessionId: ctx.sessionId,
          target: path.basename(dump.resolvedPath),
          reason: sens.reason
        },
        { level: "warn", config: cfg }
      );
      if (cfg.sensitiveFileGuard === "deny") {
        return deny(`[agy-pulse] Blocked \`${dump.tool}\` on ${sens.reason}: ${path.basename(dump.resolvedPath)} (sensitiveFileGuard=deny).`);
      }
    }
    if (cfg.readGuard !== false && fs.existsSync(dump.resolvedPath)) {
      try {
        const st = fs.statSync(dump.resolvedPath);
        const dumpExt = path.extname(dump.resolvedPath).toLowerCase();
        if (st.isFile() && st.size > cfg.shellDumpMaxBytes && !BINARY_MEDIA_EXTS.has(dumpExt) && !isExempt(dump.resolvedPath, cfg)) {
          const outline = getOrBuildCachedOutline(store, dump.resolvedPath, st, cfg, { sensitive: sens.sensitive });
          const outBytes = Buffer.byteLength(outline, "utf8");
          syncTranscriptToStore(ctx, store, { config: cfg });
          store.recordFileReadSaving({
            fileVersion: fileVersionFromStat(st),
            sessionId: ctx.sessionId,
            worktree: cmdCwd,
            kind: "shell_dump_guard",
            tool: "run_command",
            filePath: dump.resolvedPath,
            fileSize: Math.min(st.size, MAX_SHELL_DUMP_SAVINGS_BASELINE),
            returnedBytes: outBytes
          });
          logDiag(
            "hook",
            "pre_tool_action",
            {
              action: "deny",
              kind: "shell_dump_guard",
              tool: "run_command",
              sessionId: ctx.sessionId,
              target: path.basename(dump.resolvedPath),
              rawBytes: st.size,
              returnedBytes: outBytes
            },
            { config: cfg }
          );
          return deny(
            `[agy-pulse] Blocked unbounded \`${dump.tool}\` on ${(st.size / 1024).toFixed(1)} KB file (${path.basename(dump.resolvedPath)}). Use \`read_slices\` with targeted line ranges instead.\n${outline}`
          );
        }
      } catch {}
    }
  }

  // 2. Transparent CLI filter rewrite (never wrap background daemons)
  const isDaemon = ctx.toolInput.IsDaemon === true || ctx.toolInput.isDaemon === true;
  if (cfg.cliFilter !== false && !isDaemon) {
    const match = shouldFilterCommand(rawCmd);
    if (match.match) {
      const b64 = Buffer.from(rawCmd, "utf8").toString("base64");
      const parts = [
        quoteShellArg(process.execPath),
        quoteShellArg(CLI_FILTER_SCRIPT),
        "--b64",
        quoteShellArg(b64),
        "--rule",
        quoteShellArg(match.rule),
        "--sid",
        quoteShellArg(ctx.sessionId),
        "--cwd",
        quoteShellArg(cmdCwd)
      ];
      const rewritten = process.platform === "win32" ? `& ${parts.join(" ")}` : parts.join(" ");
      logDiag(
        "hook",
        "pre_tool_action",
        {
          action: "rewrite",
          kind: "cli_filter",
          rule: match.rule,
          tool: "run_command",
          sessionId: ctx.sessionId
        },
        { config: cfg }
      );
      return allowWithUpdate({ [cmdKey]: rewritten });
    }
  }

  return {};
}
