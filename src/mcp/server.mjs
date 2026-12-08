#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { findTranscriptForConversation } from "../core/cache-analyzer.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { StateStore } from "../core/state-db.mjs";
import { readConversationMeta } from "../core/summary-meta.mjs";
import { APP_VERSION, APP_VERSION_LABEL } from "../core/version.mjs";
import { executeApplyEdits } from "./apply-edits.mjs";
import { executeBatchSearch } from "./batch-search.mjs";
import { executeReadSlices } from "./read-slices.mjs";
import { executeRunChecks } from "./run-checks.mjs";

const SERVER_INFO = { name: "agy-pulse", version: APP_VERSION };

const TOOLS = [
  {
    name: "batch_search",
    description: "Batch file or read-only git searches (pass cwd; maxChars<=8800).",
    inputSchema: {
      type: "object",
      required: ["queries"],
      properties: {
        cwd: { type: "string" },
        maxChars: { type: "integer", minimum: 1 },
        queries: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["type", "pattern"],
            properties: {
              type: { type: "string", enum: ["text", "regex", "glob", "git"] },
              pattern: { type: "string" },
              path: { type: "string" },
              glob: { type: "string" },
              fileType: { type: "string" },
              caseSensitive: { type: "boolean" },
              contextLines: { type: "integer", minimum: 0, maximum: 5 },
              multiline: { type: "boolean" },
              maxResults: { type: "integer", minimum: 1, maximum: 200 },
              outputMode: { type: "string", enum: ["content", "files_with_matches", "count"] }
            }
          }
        }
      }
    }
  },
  {
    name: "read_slices",
    description: "Outline files or read lineRanges like 'path:1-5,9-12' (pass cwd; maxChars<=8800).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        maxChars: { type: "integer", minimum: 1 },
        outlines: { type: "array", maxItems: 40, items: { type: "string" } },
        lineRanges: { type: "array", maxItems: 40, items: { type: "string" } },
        slices: {
          type: "array",
          maxItems: 40,
          items: {
            type: "object",
            required: ["path", "ranges"],
            properties: {
              path: { type: "string" },
              ranges: { type: "array", items: { type: "array", items: { type: "integer" } } }
            }
          }
        }
      }
    }
  },
  {
    name: "apply_edits",
    description: "Atomic multi-file edits (pass cwd). Supports dryRun, bestEffort, and optional verify command.",
    inputSchema: {
      type: "object",
      required: ["edits"],
      properties: {
        cwd: { type: "string" },
        dryRun: { type: "boolean" },
        bestEffort: { type: "boolean" },
        verify: { type: "string" },
        verifyCwd: { type: "string" },
        maxVerifyChars: { type: "integer", minimum: 1 },
        verifyTimeoutSec: { type: "integer", minimum: 1, maximum: 170 },
        edits: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["path"],
            properties: {
              path: { type: "string" },
              create: { type: "string" },
              overwrite: { type: "boolean" },
              hunks: {
                type: "array",
                items: {
                  type: "object",
                  required: ["target", "replacement"],
                  properties: {
                    target: { type: "string" },
                    replacement: { type: "string" },
                    replaceAll: { type: "boolean" }
                  }
                }
              }
            }
          }
        }
      }
    }
  },
  {
    name: "run_checks",
    description: "Run independent short shell checks concurrently (pass cwd; maxChars<=8800).",
    inputSchema: {
      type: "object",
      required: ["commands"],
      properties: {
        cwd: { type: "string" },
        concurrency: { type: "integer", minimum: 1, maximum: 6 },
        maxChars: { type: "integer", minimum: 1 },
        outputMode: { type: "string", enum: ["compact", "full"] },
        timeoutSec: { type: "integer", minimum: 1, maximum: 180 },
        commands: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["command"],
            properties: {
              name: { type: "string" },
              command: { type: "string" },
              cwd: { type: "string" },
              timeoutSec: { type: "integer", minimum: 1, maximum: 180 }
            }
          }
        }
      }
    }
  }
];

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

function resolveActiveSessionAttribution(toolArgs = {}) {
  try {
    const s = getStore();
    const rawLast = String(s.getMeta("last_active_conv", "") || "").trim();
    const lastMeta = getSessionMeta(rawLast);
    const preferred =
      lastMeta?.isSubagent
        ? String(lastMeta.parentConversationId || "").trim()
        : rawLast;

    const hintCwd = extractPathHintFromToolArgs(toolArgs);
    if (hintCwd) {
      const matched = s.findSessionForCwd(hintCwd, {
        preferredSessionId: preferred,
        isExcluded: (sid) => Boolean(getSessionMeta(sid)?.isSubagent)
      });
      if (matched) return { sessionId: matched, source: "cwd_match", hintCwd };
    }
    return { sessionId: preferred, source: preferred ? "preferred" : "none", hintCwd };
  } catch {
    return { sessionId: "", source: "error", hintCwd: "" };
  }
}

function recordToolSavings(toolName, res, cwd, activeConv = "") {
  if (!res) return;
  try {
    const s = getStore();
    const sid = activeConv || "mcp";
    if (toolName === "read_slices" && Array.isArray(res.fileItems) && res.fileItems.length > 0) {
      for (const item of res.fileItems) {
        s.recordFileReadSaving({
          sessionId: sid,
          worktree: cwd || "",
          kind: "mcp_read_slices",
          tool: toolName,
          filePath: item.path,
          fileSize: item.fileSize,
          returnedBytes: item.returnedBytes
        });
      }
      return;
    }
    if (!(res.rawBytes > res.returnedBytes)) return;
    s.recordSaving({
      sessionId: sid,
      worktree: cwd || "",
      kind: `mcp_${toolName}`,
      tool: toolName,
      rawBytes: res.rawBytes,
      returnedBytes: res.returnedBytes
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
    const toolArgs = params?.arguments || {};
    const t0 = Date.now();
    const attr = resolveActiveSessionAttribution(toolArgs);
    const activeConv = attr.sessionId;
    try {
      let res;
      if (name === "batch_search") {
        res = await executeBatchSearch(toolArgs);
        recordToolSavings("batch_search", res, toolArgs.cwd, activeConv);
      } else if (name === "read_slices") {
        res = await executeReadSlices(toolArgs, { store: getStore() });
        recordToolSavings("read_slices", res, toolArgs.cwd, activeConv);
      } else if (name === "apply_edits") {
        res = await executeApplyEdits(toolArgs, { store: getStore(), sessionId: activeConv });
      } else if (name === "run_checks") {
        res = await executeRunChecks(toolArgs);
        recordToolSavings("run_checks", res, toolArgs.cwd, activeConv);
      } else {
        emit({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${name}` }
        });
        return;
      }

      logDiag("mcp", "tool_call", {
        tool: name,
        sessionId: activeConv || "",
        attribution: attr.source,
        hintDir: attr.hintCwd ? path.basename(attr.hintCwd) : "",
        durationMs: Date.now() - t0,
        isError: Boolean(res?.isError),
        rawBytes: Number(res?.rawBytes || 0),
        returnedBytes: Number(res?.returnedBytes || Buffer.byteLength(String(res?.text || ""), "utf8"))
      });

      emit({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: res.text }],
          ...(res.isError ? { isError: true } : {})
        }
      });
    } catch (err) {
      logDiagError("mcp", "tool_error", err, { tool: name, sessionId: activeConv || "" });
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

function maybeExitAfterDrain() {
  if (stdinEnded && inFlight === 0) {
    if (store) store.close();
    process.exit(0);
  }
}

function dispatchMessage(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    logDiagError("mcp", "parse_err", err);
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
    // Trim leading whitespace/newlines between messages
    let start = 0;
    while (start < rxBuf.length && (rxBuf[start] === 0x0d || rxBuf[start] === 0x0a || rxBuf[start] === 0x20 || rxBuf[start] === 0x09)) {
      start += 1;
    }
    if (start > 0) rxBuf = rxBuf.subarray(start);
    if (rxBuf.length === 0) break;

    if (rxBuf[0] !== 0x7b && rxBuf[0] !== 0x5b) {
      // Header-framed LSP/MCP message (Content-Length / Content-Type in any order)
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
        if (rxBuf.length > 65536) rxBuf = Buffer.alloc(0);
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
        if (rxBuf.length > MAX_RX_BYTES) rxBuf = Buffer.alloc(0);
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

process.on("SIGINT", () => {
  if (store) store.close();
  process.exit(0);
});
process.on("SIGTERM", () => {
  if (store) store.close();
  process.exit(0);
});
