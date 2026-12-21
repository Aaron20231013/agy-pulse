#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { StateStore } from "../core/state-db.mjs";
import { readConversationMeta } from "../core/summary-meta.mjs";
import { findTranscriptForConversation, getTranscriptPathForConv } from "../core/transcript-io.mjs";
import { APP_VERSION, APP_VERSION_LABEL } from "../core/version.mjs";
import { syncTranscriptToStore } from "../hooks/runtime.mjs";
import { executeApplyEdits } from "./apply-edits.mjs";
import { matchTranscriptCallerForMcpCall } from "./attribution.mjs";
import { executeBatchSearch } from "./batch-search.mjs";
import { AUTO_BATCH_MAX_BYTES } from "./budget.mjs";
import { executeReadSlices } from "./read-slices.mjs";
import { executeRunChecks } from "./run-checks.mjs";
import { TOOLS } from "./tool-schemas.mjs";

const SERVER_INFO = { name: "agy-pulse", version: APP_VERSION };

let store = null;
function getStore() {
  if (!store) {
    store = new StateStore();
    store.open();
  }
  return store;
}

let useContentLengthFraming = false;

function writeMessage(msg) {
  const json = JSON.stringify(msg);
  if (useContentLengthFraming) {
    const len = Buffer.byteLength(json, "utf8");
    process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function getSessionMeta(sid) {
  if (!sid) return null;
  try {
    const found = findTranscriptForConversation(sid, { exactOnly: true });
    return readConversationMeta(sid, { transcriptPath: found?.transcriptPath || "" });
  } catch {
    return null;
  }
}

function extractPathHintFromToolArgs(toolArgs = {}) {
  if (!toolArgs || typeof toolArgs !== "object") return "";
  const direct = [toolArgs.cwd, toolArgs.verifyCwd];
  if (toolArgs.verify && typeof toolArgs.verify === "object" && toolArgs.verify.cwd) {
    direct.push(toolArgs.verify.cwd);
  }
  if (Array.isArray(toolArgs.commands)) {
    for (const c of toolArgs.commands) {
      if (c?.cwd) direct.push(c.cwd);
    }
  }
  for (const d of direct) {
    if (typeof d === "string" && d.trim() && path.isAbsolute(d.trim())) return d.trim();
  }
  if (Array.isArray(toolArgs.queries)) {
    for (const q of toolArgs.queries) {
      if (typeof q?.path === "string" && q.path.trim() && path.isAbsolute(q.path.trim())) {
        const qp = q.path.trim();
        try {
          if (fs.statSync(qp).isDirectory()) return qp;
        } catch {}
        return path.dirname(qp);
      }
    }
  }
  const fileCandidates = [];
  if (Array.isArray(toolArgs.edits)) {
    for (const ed of toolArgs.edits) {
      if (typeof ed?.path === "string" && path.isAbsolute(ed.path.trim())) fileCandidates.push(ed.path.trim());
    }
  }
  if (Array.isArray(toolArgs.slices)) {
    for (const sl of toolArgs.slices) {
      if (typeof sl?.path === "string" && path.isAbsolute(sl.path.trim())) fileCandidates.push(sl.path.trim());
    }
  }
  if (Array.isArray(toolArgs.outlines)) {
    for (const o of toolArgs.outlines) {
      if (typeof o === "string" && path.isAbsolute(o.trim())) fileCandidates.push(o.trim());
    }
  }
  if (Array.isArray(toolArgs.lineRanges)) {
    for (const lr of toolArgs.lineRanges) {
      if (typeof lr === "string") {
        const stripped = lr.replace(/:(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/, "").trim();
        if (path.isAbsolute(stripped)) fileCandidates.push(stripped);
      }
    }
  }
  if (fileCandidates.length > 0) {
    return path.dirname(fileCandidates[0]);
  }
  return "";
}

const CWD_MATCH_MAX_STALE_MS = 2 * 60 * 1000;

function getSessionTranscriptMtimeMs(sid) {
  if (!sid) return 0;
  try {
    const tPath = getTranscriptPathForConv(sid);
    if (!tPath) return 0;
    return Number(fs.statSync(tPath).mtimeMs || 0);
  } catch {
    return 0;
  }
}

function resolveActiveSessionAttribution(toolName = "", toolArgs = {}) {
  try {
    const s = getStore();
    const rawLast = String(s.getMeta("last_active_conv", "") || "").trim();
    const prevMain = String(s.getMeta("prev_main_active_conv", "") || "").trim();
    const lastMeta = getSessionMeta(rawLast);
    const preferred =
      lastMeta?.isSubagent
        ? String(lastMeta.parentConversationId || "").trim()
        : rawLast;

    const hintCwd = extractPathHintFromToolArgs(toolArgs);
    const transcriptHit = matchTranscriptCallerForMcpCall(toolName, toolArgs, {
      candidateIds: [rawLast, preferred, prevMain].filter(Boolean),
      preferredSessionId: preferred
    });
    if (transcriptHit?.sessionId) {
      return {
        sessionId: transcriptHit.sessionId,
        source: "transcript_match",
        hintCwd,
        model: transcriptHit.model || ""
      };
    }

    if (hintCwd) {
      const matched = s.findSessionForCwd(hintCwd, {
        preferredSessionId: preferred,
        isExcluded: (sid) => Boolean(getSessionMeta(sid)?.isSubagent),
        maxStaleMs: CWD_MATCH_MAX_STALE_MS,
        getActivityMs: getSessionTranscriptMtimeMs
      });
      if (matched) return { sessionId: matched, source: "cwd_match", hintCwd, model: "" };
    }
    return { sessionId: preferred, source: preferred ? "preferred" : "none", hintCwd, model: "" };
  } catch {
    return { sessionId: "", source: "error", hintCwd: "", model: "" };
  }
}

function recordToolSavings(toolName, res, cwd, activeConv = "", model = "") {
  if (!res) return;
  try {
    const s = getStore();
    const sid = activeConv || "mcp";
    const effModel = String(model || "").trim();
    if (effModel && activeConv) {
      s.setSessionModel(activeConv, effModel);
    }
    if (toolName === "read_slices" && Array.isArray(res.fileItems) && res.fileItems.length > 0) {
      if (activeConv) syncTranscriptToStore({ sessionId: sid, conversationId: sid, cwd: cwd || process.cwd() }, s);
      for (const item of res.fileItems) {
        const isSlice = item.mode === "slice";
        s.recordFileReadSaving({
          sessionId: sid,
          worktree: cwd || "",
          kind: "mcp_read_slices",
          tool: toolName,
          filePath: item.path,
          fileSize: item.fileSize,
          fileVersion: item.fileVersion,
          returnedBytes: item.returnedBytes,
          model: effModel,
          deductOnly: isSlice,
          sliceRawBytes: isSlice ? Number(item.chunkBytes || 0) : 0
        });
      }
      return;
    }
    const effectiveRaw = Number(res.savingsRawBytes ?? res.rawBytes ?? 0);
    if (!(effectiveRaw > res.returnedBytes)) return;
    s.recordSaving({
      sessionId: sid,
      worktree: cwd || "",
      kind: `mcp_${toolName}`,
      tool: toolName,
      rawBytes: effectiveRaw,
      returnedBytes: res.returnedBytes,
      model: effModel
    });
  } catch (err) {
    logDiagError("mcp", "record_saving_failed", err, { tool: toolName });
  }
}

async function handleRequest(msg, emit = writeMessage) {
  const { id, method, params } = msg || {};
  if (!method) return;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (method === "initialize") {
    const proto = params?.protocolVersion || "2024-11-05";
    logDiag("mcp", "initialize", {
      protocolVersion: proto,
      clientName: params?.clientInfo?.name || ""
    });
    emit({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: proto,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO
      }
    });
    return;
  }

  if (method === "ping") {
    emit({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    emit({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    return;
  }

  if (method === "tools/call") {
    const name = params?.name;
    const toolArgs = params?.["arguments"] || {};
    const t0 = Date.now();
    const cfg = getEffectiveConfig();
    const attr = resolveActiveSessionAttribution(name, toolArgs);
    const activeConv = attr.sessionId;
    const activeModel = attr.model || "";
    try {
      let res;
      if (name === "batch_search") {
        res = await executeBatchSearch(toolArgs);
        recordToolSavings("batch_search", res, toolArgs.cwd, activeConv, activeModel);
      } else if (name === "read_slices") {
        res = await executeReadSlices(toolArgs, { store: getStore() });
        recordToolSavings("read_slices", res, toolArgs.cwd, activeConv, activeModel);
      } else if (name === "apply_edits") {
        res = await executeApplyEdits(toolArgs, { store: getStore(), sessionId: activeConv });
        if (Number(res?.rawBytes || 0) > Number(res?.returnedBytes || 0)) {
          recordToolSavings("apply_edits", res, toolArgs.cwd, activeConv, activeModel);
        }
      } else if (name === "run_checks") {
        res = await executeRunChecks(toolArgs);
        recordToolSavings("run_checks", res, toolArgs.cwd, activeConv, activeModel);
      } else {
        emit({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${name}` }
        });
        return;
      }

      const isErr = Boolean(res?.isError);
      logDiag(
        "mcp",
        "tool_call",
        {
          tool: name,
          sessionId: activeConv || "",
          attribution: attr.source,
          hintDir: attr.hintCwd ? path.basename(attr.hintCwd) : "",
          durationMs: Date.now() - t0,
          isError: isErr,
          rawBytes: Number(res?.rawBytes || 0),
          returnedBytes: Number(res?.returnedBytes || Buffer.byteLength(String(res?.text || ""), "utf8")),
          failedCount: res?.failedCount,
          timeoutCount: res?.timeoutCount,
          failureStage: res?.failureStage || undefined,
          writtenCount: res?.writtenCount,
          verifyFailed: res?.verifyFailed,
          budgetBytes: res?.budgetBytes,
          exceedsAutoBudget: res?.budgetBytes ? Buffer.byteLength(res.text, "utf8") > AUTO_BATCH_MAX_BYTES : undefined,
          ...(typeof res?.truncated === "boolean" ? { truncated: res.truncated } : {})
        },
        { config: cfg }
      );

      emit({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: res.text }],
          isError: isErr
        }
      });
    } catch (err) {
      logDiagError("mcp", "tool_error", err, { tool: name, sessionId: activeConv || "" }, { config: cfg });
      emit({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Error in ${name}: ${err?.message || String(err)}` }],
          isError: true
        }
      });
    }
    return;
  }

  if (id !== undefined) {
    emit({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    });
  }
}

let rxBuf = Buffer.alloc(0);
const MAX_RX_BYTES = 16 * 1024 * 1024;
let inFlight = 0;
let stdinEnded = false;

function shutdownAndExit(code = 0, reason = "normal") {
  logDiag("mcp", "shutdown", { code, reason }, { level: code === 0 ? "info" : "warn" });
  if (store) {
    try {
      store.close();
    } catch {}
    store = null;
  }
  process.exit(code);
}

function maybeExitAfterDrain() {
  if (stdinEnded && inFlight === 0) {
    shutdownAndExit(0, "stdin_end");
  }
}

function dispatchMessage(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    logDiagError("mcp", "parse_err", err);
    writeMessage({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  inFlight += 1;
  const run = async () => {
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        writeMessage({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        return;
      }
      const batchResponses = [];
      for (const item of parsed) {
        if (item && typeof item === "object") {
          await handleRequest(item, (resp) => batchResponses.push(resp));
        } else {
          batchResponses.push({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        }
      }
      if (batchResponses.length > 0) writeMessage(batchResponses);
      return;
    }
    await handleRequest(parsed, writeMessage);
  };
  run()
    .catch((err) => logDiagError("mcp", "handle_err", err))
    .finally(() => {
      inFlight -= 1;
      maybeExitAfterDrain();
    });
}

function drainBuffer() {
  while (rxBuf.length > 0) {
    let start = 0;
    while (start < rxBuf.length && (rxBuf[start] === 0x0d || rxBuf[start] === 0x0a || rxBuf[start] === 0x20 || rxBuf[start] === 0x09)) {
      start += 1;
    }
    if (start > 0) rxBuf = rxBuf.subarray(start);
    if (rxBuf.length === 0) {
      rxBuf = Buffer.alloc(0);
      break;
    }

    if (rxBuf[0] !== 0x7b && rxBuf[0] !== 0x5b) {
      const crlfEnd = rxBuf.indexOf("\r\n\r\n");
      const lfEnd = rxBuf.indexOf("\n\n");
      let headerEnd = -1;
      let sepLen = 4;
      if (crlfEnd !== -1 && (lfEnd === -1 || crlfEnd <= lfEnd)) {
        headerEnd = crlfEnd;
        sepLen = 4;
      } else if (lfEnd !== -1) {
        headerEnd = lfEnd;
        sepLen = 2;
      }
      if (headerEnd === -1) {
        if (rxBuf.length > 65536) {
          logDiag("mcp", "header_overflow", { bytes: rxBuf.length }, { level: "warn" });
          rxBuf = Buffer.alloc(0);
        }
        break;
      }
      const header = rxBuf.subarray(0, headerEnd).toString("ascii");
      const m = /content-length:\s*(\d+)/i.exec(header);
      if (!m) {
        rxBuf = rxBuf.subarray(headerEnd + sepLen);
        continue;
      }
      useContentLengthFraming = true;
      const bodyLen = parseInt(m[1], 10);
      if (bodyLen > MAX_RX_BYTES) {
        logDiag("mcp", "body_overflow", { bodyLen, maxBytes: MAX_RX_BYTES }, { level: "warn" });
        rxBuf = Buffer.alloc(0);
        break;
      }
      if (rxBuf.length < headerEnd + sepLen + bodyLen) break;
      const body = rxBuf.subarray(headerEnd + sepLen, headerEnd + sepLen + bodyLen).toString("utf8");
      rxBuf = rxBuf.subarray(headerEnd + sepLen + bodyLen);
      dispatchMessage(body);
    } else {
      const nl = rxBuf.indexOf(0x0a);
      if (nl === -1) {
        if (rxBuf.length > MAX_RX_BYTES) {
          logDiag("mcp", "line_overflow", { bytes: rxBuf.length }, { level: "warn" });
          rxBuf = Buffer.alloc(0);
        }
        break;
      }
      const line = rxBuf.subarray(0, nl).toString("utf8").trim();
      rxBuf = rxBuf.subarray(nl + 1);
      if (!line) continue;
      dispatchMessage(line);
    }
  }
}

logDiag("mcp", "start", { version: APP_VERSION, versionLabel: APP_VERSION_LABEL });

process.stdin.on("data", (chunk) => {
  if (rxBuf.length + chunk.length > MAX_RX_BYTES) {
    logDiag("mcp", "rx_buffer_overflow", { bytes: rxBuf.length + chunk.length, maxBytes: MAX_RX_BYTES }, { level: "warn" });
    rxBuf = Buffer.alloc(0);
    return;
  }
  rxBuf = Buffer.concat([rxBuf, chunk]);
  drainBuffer();
});

process.stdin.on("end", () => {
  const trailing = rxBuf.toString("utf8").trim();
  if (trailing && (trailing[0] === "{" || trailing[0] === "[")) {
    rxBuf = Buffer.alloc(0);
    dispatchMessage(trailing);
  }
  stdinEnded = true;
  maybeExitAfterDrain();
});

process.stdout.on("error", (err) => {
  if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
    shutdownAndExit(0, err.code);
  }
});

process.on("uncaughtException", (err) => {
  logDiagError("mcp", "uncaught_exception", err);
  shutdownAndExit(1, "uncaught_exception");
});
process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason || "unhandled rejection"));
  logDiagError("mcp", "unhandled_rejection", err);
});

process.on("SIGINT", () => shutdownAndExit(0, "SIGINT"));
process.on("SIGTERM", () => shutdownAndExit(0, "SIGTERM"));
