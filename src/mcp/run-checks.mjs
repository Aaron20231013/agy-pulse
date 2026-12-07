import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { compactCliOutput } from "../core/cli-rules.mjs";
import { getEffectiveConfig } from "../core/config.mjs";
import { clipUtf8, redactSecrets } from "../core/security.mjs";

const HARD_MAX_CHARS = 8800;

function spawnShell(command, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const shellCmd = isWin ? "powershell.exe" : "/bin/sh";
    const shellArgs = isWin
      ? [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$global:LASTEXITCODE = $null\n$__ok = $true\ntry {\n  & {\n${command}\n    if (-not $?) { $script:__ok = $false }\n  } | Out-Default\n} catch { Write-Error $_; $__ok = $false }\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } elseif (-not $__ok) { exit 1 } else { exit 0 }`
        ]
      : ["-c", command];

    const child = spawn(shellCmd, shellArgs, {
      cwd,
      detached: !isWin,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    const chunks = [];
    let totalLen = 0;
    const maxCollect = 2 * 1024 * 1024;
    const onData = (buf) => {
      if (totalLen >= maxCollect) return;
      const slice = totalLen + buf.length > maxCollect ? buf.subarray(0, maxCollect - totalLen) : buf;
      chunks.push(slice);
      totalLen += slice.length;
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (!isWin && child.pid) {
          process.kill(-child.pid, "SIGKILL");
        } else if (isWin && child.pid) {
          execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
        } else {
          child.kill("SIGKILL");
        }
      } catch {}
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 1, output: err?.message || "spawn error", timedOut });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const output = Buffer.concat(chunks).toString("utf8");
      resolve({ exitCode: timedOut ? 124 : code ?? 1, output, timedOut });
    });
  });
}

export async function executeRunChecks(args = {}) {
  const baseCwd = path.resolve(args.cwd || process.cwd());
  const commands = Array.isArray(args.commands) ? args.commands.slice(0, 12) : [];
  if (commands.length === 0) {
    return { text: "Error: commands must be a non-empty array.", rawBytes: 0, returnedBytes: 0, isError: true };
  }

  const concurrency = Math.min(6, Math.max(1, Number(args.concurrency || 4)));
  const maxChars = Math.min(HARD_MAX_CHARS, Math.max(512, Number(args.maxChars || HARD_MAX_CHARS)));
  const defaultTimeoutSec = Math.min(180, Math.max(2, Number(args.timeoutSec || 30)));
  const outputMode = args.outputMode === "full" ? "full" : "compact";
  const cfg = getEffectiveConfig();

  const results = new Array(commands.length);
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < commands.length) {
      const i = nextIdx++;
      const item = commands[i];
      const name = String(item?.name || `check-${i + 1}`);
      const cmd = String(item?.command || "").trim();
      if (!cmd) {
        results[i] = { name, exitCode: 1, output: "(empty command)", rawBytes: 0, timedOut: false };
        continue;
      }
      const cwd = item.cwd ? path.resolve(baseCwd, item.cwd) : baseCwd;
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        results[i] = { name, exitCode: 1, output: `Directory not found: ${cwd}`, rawBytes: 0, timedOut: false };
        continue;
      }
      const timeoutMs = Math.min(180, Math.max(2, Number(item.timeoutSec || defaultTimeoutSec))) * 1000;
      const res = await spawnShell(cmd, cwd, timeoutMs);
      const rawBytes = Buffer.byteLength(res.output, "utf8");
      const perBudget = Math.max(800, Math.floor((maxChars - 256) / commands.length));
      const text =
        outputMode === "compact"
          ? compactCliOutput(res.output, { maxBytes: perBudget }).text
          : res.output;
      results[i] = {
        name,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        output: text.trim() || "(no output)",
        rawBytes
      };
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, commands.length) }, () => worker()));

  let totalRawBytes = 0;
  const blocks = [];
  for (const r of results) {
    totalRawBytes += r.rawBytes;
    const badge = r.timedOut ? "TIMEOUT" : r.exitCode === 0 ? "PASS" : `FAIL(${r.exitCode})`;
    blocks.push(`### [${badge}] ${r.name}\n${r.output}`);
  }

  let text = blocks.join("\n\n");
  if (cfg.secretRedaction !== false) {
    text = redactSecrets(text).text;
  }
  text = clipUtf8(text, maxChars, "\n...[truncated by agy-pulse run_checks]");
  const returnedBytes = Buffer.byteLength(text, "utf8");
  return {
    text,
    rawBytes: Math.max(totalRawBytes, returnedBytes),
    returnedBytes
  };
}
