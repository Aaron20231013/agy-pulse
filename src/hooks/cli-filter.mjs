#!/usr/bin/env node
import { spawn } from "node:child_process";
import { CLI_MAX_BYTES, compactCliOutput } from "../core/cli-rules.mjs";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { redactSecrets } from "../core/security.mjs";
import { buildShellCommand, terminateChildTree } from "../core/shell-exec.mjs";
import { StateStore } from "../core/state-db.mjs";
import { findTranscriptForConversation, readTranscriptTail } from "../core/transcript-io.mjs";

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

const cfg = getEffectiveConfig();
const shell = buildShellCommand(cmd);
const child = spawn(shell.bin, shell.args, {
  cwd: args.cwd || process.cwd(),
  detached: shell.detached,
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true
});

let killFallbackTimer = null;
const clearKillFallback = () => {
  if (killFallbackTimer) {
    clearTimeout(killFallbackTimer);
    killFallbackTimer = null;
  }
};

const forwardSignal = (sig) => {
  terminateChildTree(child, { signal: sig });
  if (!killFallbackTimer) {
    killFallbackTimer = setTimeout(() => {
      terminateChildTree(child, { signal: "SIGKILL" });
    }, 2000);
    killFallbackTimer.unref?.();
  }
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
let totalStreamedBytes = 0;
const onData = (buf) => {
  totalStreamedBytes += buf.length;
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
  clearKillFallback();
  logDiagError("cli-filter", "spawn_error", err, { rule: args.rule }, { config: cfg });
  process.stderr.write(`${err?.message || "spawn error"}\n`);
  process.exit(1);
});

child.on("close", (code, signal) => {
  clearKillFallback();
  const activeTail = tailHead > 0 ? tailChunks.slice(tailHead) : tailChunks;
  const parts = truncatedCapture
    ? [...headChunks, Buffer.from("\n...[middle output omitted >4MB]...\n"), ...activeTail]
    : [...headChunks, ...activeTail];
  const raw = Buffer.concat(parts).toString("utf8");
  const exitCode = code !== null && code !== undefined ? code : signal ? 1 : 0;
  const res = compactCliOutput(raw, { rule: args.rule, maxBytes: CLI_MAX_BYTES, exitCode });
  const effectiveRawBytes = Math.max(res.rawBytes, totalStreamedBytes);
  const finalText = cfg.secretRedaction !== false ? redactSecrets(res.text).text : res.text;
  process.stdout.write(finalText.endsWith("\n") || !finalText ? finalText : `${finalText}\n`);

  if (res.compacted && effectiveRawBytes > res.returnedBytes) {
    let store;
    try {
      store = new StateStore({ hookMode: true });
      const sid = args.sid || "default";
      let effModel = store.getSessionModel(sid);
      if (!effModel && sid !== "default") {
        try {
          const hit = findTranscriptForConversation(sid, { exactOnly: true });
          if (hit?.transcriptPath) {
            const { entries } = readTranscriptTail(hit.transcriptPath, 32768);
            for (let i = entries.length - 1; i >= 0; i--) {
              const m = String(entries[i]?.model || "").trim();
              if (m) {
                effModel = m;
                store.setSessionModel(sid, m);
                break;
              }
            }
          }
        } catch {}
      }
      store.recordSaving({
        sessionId: sid,
        worktree: args.cwd || "",
        kind: "cli_filter",
        tool: args.rule || "run_command",
        rawBytes: Math.min(effectiveRawBytes, 65536),
        returnedBytes: res.returnedBytes,
        model: effModel
      });
      logDiag(
        "cli-filter",
        "compacted",
        {
          rule: args.rule || "run_command",
          sessionId: args.sid || "default",
          code: exitCode,
          rawBytes: effectiveRawBytes,
          returnedBytes: res.returnedBytes,
          ...(truncatedCapture ? { truncatedCapture: true } : {})
        },
        { config: cfg }
      );
    } catch (err) {
      logDiagError(
        "cli-filter",
        "record_saving_failed",
        err,
        {
          rule: args.rule || "run_command",
          sessionId: args.sid || "default"
        },
        { config: cfg }
      );
    } finally {
      if (store) store.close();
    }
  }

  // Let Node drain stdout pipes naturally before exiting to prevent truncated pipe writes
  process.exitCode = exitCode;
});
