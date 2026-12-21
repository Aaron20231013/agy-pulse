import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { compactCliOutput, stripAnsi } from "../core/cli-rules.mjs";
import { getEffectiveConfig } from "../core/config.mjs";
import { clipUtf8, redactSecrets } from "../core/security.mjs";
import { buildShellCommand, terminateChildTree } from "../core/shell-exec.mjs";
import {
  allocateSectionBudgets,
  clipSectionText,
  MAX_CMD_SAVINGS_BASELINE,
  resolveBatchMaxChars
} from "./budget.mjs";

const MAX_COMMANDS = 12;
const MAX_HEAD_CAPTURE = 512 * 1024;
const MAX_TAIL_CAPTURE = 1536 * 1024;

function spawnShell(command, cwd, timeoutMs, env = process.env) {
  return new Promise((resolve) => {
    const shell = buildShellCommand(command, env);
    const child = spawn(shell.bin, shell.args, {
      cwd,
      env,
      detached: shell.detached,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    const headChunks = [];
    let headLen = 0;
    let tailChunks = [];
    let tailHead = 0;
    let tailLen = 0;
    let truncatedCapture = false;
    let totalStreamedBytes = 0;

    const onData = (buf) => {
      totalStreamedBytes += buf.length;
      if (headLen < MAX_HEAD_CAPTURE) {
        const need = MAX_HEAD_CAPTURE - headLen;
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
      while (tailLen > MAX_TAIL_CAPTURE && tailChunks.length - tailHead > 1) {
        tailLen -= tailChunks[tailHead].length;
        tailHead += 1;
        truncatedCapture = true;
      }
      if (tailHead > 1024 && tailHead * 2 >= tailChunks.length) {
        tailChunks = tailChunks.slice(tailHead);
        tailHead = 0;
      }
      if (tailLen > MAX_TAIL_CAPTURE && tailChunks.length - tailHead === 1) {
        const only = tailChunks[tailHead];
        tailChunks[tailHead] = only.subarray(only.length - MAX_TAIL_CAPTURE);
        tailLen = tailChunks[tailHead].length;
        truncatedCapture = true;
      }
    };

    const collectOutput = () => {
      const activeTail = tailHead > 0 ? tailChunks.slice(tailHead) : tailChunks;
      const parts = truncatedCapture
        ? [...headChunks, Buffer.from("\n...[middle output omitted >2MB]...\n"), ...activeTail]
        : [...headChunks, ...activeTail];
      return Buffer.concat(parts).toString("utf8");
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    let settled = false;
    let timedOut = false;
    let forceTimer = null;

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChildTree(child, { signal: "SIGTERM" });
      forceTimer = setTimeout(() => {
        terminateChildTree(child, { signal: "SIGKILL" });
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {}
        done({ exitCode: 124, output: collectOutput(), streamedBytes: totalStreamedBytes, timedOut: true });
      }, 2000);
      forceTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (err) => {
      done({ exitCode: 1, output: err?.message || "spawn error", streamedBytes: totalStreamedBytes, timedOut });
    });

    child.on("close", (code) => {
      done({ exitCode: timedOut ? 124 : code ?? 1, output: collectOutput(), streamedBytes: totalStreamedBytes, timedOut });
    });
  });
}

export async function executeRunChecks(args = {}, opts = {}) {
  const env = opts.env || process.env;
  const baseCwd = path.resolve(args.cwd || process.cwd());
  const rawCommands = Array.isArray(args.commands) ? args.commands : [];
  const commands = rawCommands.slice(0, MAX_COMMANDS);
  if (commands.length === 0) {
    return { text: "Error: commands must be a non-empty array.", rawBytes: 0, returnedBytes: 0, isError: true };
  }

  const concurrency = Math.min(6, Math.max(1, Number(args.concurrency || 4)));
  const maxChars = resolveBatchMaxChars(args.maxChars, commands.length);
  const defaultTimeoutSec = Math.min(180, Math.max(2, Number(args.timeoutSec || 30)));
  const outputMode = args.outputMode === "full" ? "full" : "compact";
  const cfg = getEffectiveConfig(env);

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
      let isDir = false;
      try {
        isDir = fs.statSync(cwd).isDirectory();
      } catch {}
      if (!isDir) {
        results[i] = { name, exitCode: 1, output: `Directory not found: ${cwd}`, rawBytes: 0, timedOut: false };
        continue;
      }
      const timeoutMs = Math.min(180, Math.max(2, Number(item.timeoutSec || defaultTimeoutSec))) * 1000;
      const res = await spawnShell(cmd, cwd, timeoutMs, env);
      const rawBytes = Math.max(Buffer.byteLength(res.output, "utf8"), Number(res.streamedBytes || 0));
      results[i] = {
        name,
        exitCode: res.exitCode,
        timedOut: res.timedOut,
        output: res.output.trim() || "(no output)",
        rawBytes
      };
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, commands.length) }, () => worker()));

  let totalRawBytes = 0;
  let savingsRawBytes = 0;
  let failedCount = 0;
  const noteBlock =
    rawCommands.length > MAX_COMMANDS
      ? `Note: ${rawCommands.length - MAX_COMMANDS} additional command(s) omitted (max ${MAX_COMMANDS} per run_checks call).`
      : "";

  const prepared = results.map((r) => {
    totalRawBytes += r.rawBytes;
    savingsRawBytes += Math.min(r.rawBytes, MAX_CMD_SAVINGS_BASELINE);
    if (r.timedOut || r.exitCode !== 0) failedCount += 1;
    const badge = r.timedOut ? "TIMEOUT" : r.exitCode === 0 ? "PASS" : `FAIL(${r.exitCode})`;
    const header = `### [${badge}] ${r.name}\n`;
    const displayOutput = outputMode === "compact" ? stripAnsi(r.output).trim() || "(no output)" : r.output;
    return {
      ...r,
      output: displayOutput,
      header,
      headerBytes: Buffer.byteLength(header, "utf8"),
      bodyBytes: Buffer.byteLength(displayOutput, "utf8")
    };
  });

  const timeoutCount = results.filter((r) => r.timedOut).length;
  const summary = `Checks — ${results.length - failedCount} passed, ${failedCount - timeoutCount} failed, ${timeoutCount} timed out`;
  const prefix = noteBlock ? `${summary}\n${noteBlock}\n\n` : `${summary}\n\n`;
  const budgets = allocateSectionBudgets(prepared, maxChars, { separatorBytes: 2, reserveBytes: Buffer.byteLength(prefix) });
  let anyTruncated = Boolean(noteBlock);
  const blocks = prepared.map((r, idx) => {
    const budget = budgets[idx];
    let bodyText = r.output;
    if (outputMode === "compact") {
      if (r.bodyBytes > budget && budget >= 256) {
        const compacted = compactCliOutput(r.output, { maxBytes: budget, exitCode: r.exitCode });
        bodyText = compacted.text.trim() || "(no output)";
        if (compacted.compacted) anyTruncated = true;
      }
      const clipped = clipSectionText(bodyText, budget, `\n...[truncated ${r.rawBytes}B -> ${budget}B]`);
      bodyText = clipped.text;
      if (clipped.truncated) anyTruncated = true;
    } else {
      const clipped = clipSectionText(r.output, budget, `\n...[truncated ${r.rawBytes}B -> ${budget}B]`);
      bodyText = clipped.text;
      if (clipped.truncated) anyTruncated = true;
    }
    return `${r.header}${bodyText}`;
  });
  let text = prefix + blocks.join("\n\n");
  if (cfg.secretRedaction !== false) {
    text = redactSecrets(text).text;
  }
  const beforeFinalClip = Buffer.byteLength(text, "utf8");
  text = clipUtf8(text, maxChars, "\n...[truncated by agy-pulse run_checks]");
  const returnedBytes = Buffer.byteLength(text, "utf8");
  if (returnedBytes < beforeFinalClip) anyTruncated = true;
  return {
    text,
    rawBytes: Math.max(totalRawBytes, returnedBytes),
    savingsRawBytes: Math.max(savingsRawBytes, returnedBytes),
    returnedBytes,
    failedCount,
    timeoutCount,
    budgetBytes: maxChars,
    truncated: anyTruncated
  };
}
