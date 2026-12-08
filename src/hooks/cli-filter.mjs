#!/usr/bin/env node
import { spawn } from "node:child_process";
import { CLI_MAX_BYTES, compactCliOutput } from "../core/cli-rules.mjs";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { redactSecrets } from "../core/security.mjs";
import { StateStore } from "../core/state-db.mjs";

function parseArgs(argv) {
  const out = { b64: "", rule: "", sid: "default", cwd: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--b64" && v) {
      out.b64 = v;
      i += 1;
    } else if (k === "--rule" && v) {
      out.rule = v;
      i += 1;
    } else if (k === "--sid" && v) {
      out.sid = v;
      i += 1;
    } else if (k === "--cwd" && v) {
      out.cwd = v;
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
let cmd = "";
try {
  cmd = Buffer.from(args.b64, "base64").toString("utf8");
} catch {
  process.stderr.write("agy-pulse cli-filter: invalid --b64 payload\n");
  process.exit(2);
}

if (!cmd.trim()) {
  process.exit(0);
}

const isWin = process.platform === "win32";
const shellCmd = isWin ? "powershell.exe" : "/bin/sh";
const shellArgs = isWin
  ? [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$global:LASTEXITCODE = $null\n$__ok = $true\ntry {\n  & {\n${cmd}\n    if (-not $?) { $script:__ok = $false }\n  } | Out-Default\n} catch { Write-Error $_; $__ok = $false }\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } elseif (-not $__ok) { exit 1 } else { exit 0 }`
    ]
  : ["-c", cmd];

const child = spawn(shellCmd, shellArgs, {
  cwd: args.cwd || process.cwd(),
  detached: !isWin,
  stdio: ["inherit", "pipe", "pipe"],
  windowsHide: true
});

const forwardSignal = (sig) => {
  try {
    if (!isWin && child.pid) process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {}
};

process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));
process.on("SIGHUP", () => forwardSignal("SIGHUP"));

const headChunks = [];
let headLen = 0;
let tailChunks = [];
let tailHead = 0;
let tailLen = 0;
const MAX_HEAD = 1024 * 1024;
const MAX_TAIL = 3 * 1024 * 1024;
let truncatedCapture = false;
const onData = (buf) => {
  if (headLen < MAX_HEAD) {
    const need = MAX_HEAD - headLen;
    if (buf.length <= need) {
      headChunks.push(buf);
      headLen += buf.length;
      return;
    }
    headChunks.push(buf.subarray(0, need));
    headLen += need;
    buf = buf.subarray(need);
  }
  tailChunks.push(buf);
  tailLen += buf.length;
  while (tailLen > MAX_TAIL && tailChunks.length - tailHead > 1) {
    tailLen -= tailChunks[tailHead].length;
    tailHead += 1;
    truncatedCapture = true;
  }
  if (tailHead > 1024 && tailHead * 2 >= tailChunks.length) {
    tailChunks = tailChunks.slice(tailHead);
    tailHead = 0;
  }
  if (tailLen > MAX_TAIL && tailChunks.length - tailHead === 1) {
    const only = tailChunks[tailHead];
    tailChunks[tailHead] = only.subarray(only.length - MAX_TAIL);
    tailLen = tailChunks[tailHead].length;
    truncatedCapture = true;
  }
};

child.stdout.on("data", onData);
child.stderr.on("data", onData);

child.on("error", (err) => {
  logDiagError("cli-filter", "spawn_error", err, { rule: args.rule });
  process.stderr.write(`${err?.message || "spawn error"}\n`);
  process.exit(1);
});

child.on("close", (code, signal) => {
  const activeTail = tailHead > 0 ? tailChunks.slice(tailHead) : tailChunks;
  const parts = truncatedCapture
    ? [...headChunks, Buffer.from("\n...[middle output omitted >4MB]...\n"), ...activeTail]
    : [...headChunks, ...activeTail];
  const raw = Buffer.concat(parts).toString("utf8");
  const exitCode = code !== null && code !== undefined ? code : signal ? 1 : 0;
  const cfg = getEffectiveConfig();
  const res = compactCliOutput(raw, { rule: args.rule, maxBytes: CLI_MAX_BYTES });
  const finalText = cfg.secretRedaction !== false ? redactSecrets(res.text).text : res.text;
  process.stdout.write(finalText.endsWith("\n") || !finalText ? finalText : `${finalText}\n`);

  if (res.compacted && res.rawBytes > res.returnedBytes) {
    let store;
    try {
      store = new StateStore({ hookMode: true });
      store.recordSaving({
        sessionId: args.sid || "default",
        worktree: args.cwd || "",
        kind: "cli_filter",
        tool: args.rule || "run_command",
        rawBytes: res.rawBytes,
        returnedBytes: res.returnedBytes
      });
      logDiag("cli-filter", "compacted", {
        rule: args.rule || "run_command",
        sessionId: args.sid || "default",
        code: exitCode,
        rawBytes: res.rawBytes,
        returnedBytes: res.returnedBytes
      });
    } catch (err) {
      logDiagError("cli-filter", "record_saving_failed", err, {
        rule: args.rule || "run_command",
        sessionId: args.sid || "default"
      });
    } finally {
      if (store) store.close();
    }
  }

  process.exit(exitCode);
});
