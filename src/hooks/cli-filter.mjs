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
      `try { ${cmd}; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } elseif (-not $?) { exit 1 } else { exit 0 } } catch { Write-Error $_; exit 1 }`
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

const chunks = [];
let totalLen = 0;
const MAX_CAPTURE = 4 * 1024 * 1024;
const onData = (buf) => {
  if (totalLen >= MAX_CAPTURE) return;
  const take = totalLen + buf.length > MAX_CAPTURE ? buf.subarray(0, MAX_CAPTURE - totalLen) : buf;
  chunks.push(take);
  totalLen += take.length;
};

child.stdout.on("data", onData);
child.stderr.on("data", onData);

child.on("error", (err) => {
  logDiagError("cli-filter", "spawn_error", err, { rule: args.rule });
  process.stderr.write(`${err?.message || "spawn error"}\n`);
  process.exit(1);
});

child.on("close", (code) => {
  const raw = Buffer.concat(chunks).toString("utf8");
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
        code: code ?? 0,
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

  process.exit(code ?? 0);
});
