import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "../core/config.mjs";

export function readHookStdin(maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    process.stdin.on("data", (buf) => {
      if (total >= maxBytes) return;
      const take = total + buf.length > maxBytes ? buf.subarray(0, maxBytes - total) : buf;
      chunks.push(take);
      total += take.length;
    });
    process.stdin.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        resolve({});
      }
    });
    process.stdin.on("error", () => resolve({}));
  });
}

export function writeHookOutput(obj = {}) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

export function resolveHookContext(payload = {}) {
  const p = payload && typeof payload === "object" ? payload : {};
  const common = p.common && typeof p.common === "object" ? p.common : {};
  const tc = p.toolCall && typeof p.toolCall === "object" ? p.toolCall : null;
  const isBridge = !tc && (p.hook_event_name === "PreToolUse" || typeof p.tool_name === "string");

  const conversationId = String(
    p.conversation_id ||
      p.conversationId ||
      common.conversationId ||
      common.conversation_id ||
      p.trajectory_id ||
      p.trajectoryId ||
      p.session_id ||
      p.sessionId ||
      ""
  ).trim();

  const sessionId = conversationId || "default";
  const subagentId = String(
    p.subagent_id ||
      p.subagentId ||
      common.subagentId ||
      common.subagent_id ||
      p.agent_id ||
      ""
  ).trim();

  let cwd = String(
    p.cwd ||
      common.cwd ||
      p.workspace_root ||
      p.workspaceRoot ||
      p.workspacePath ||
      common.workspace ||
      ""
  ).trim();
  if (!cwd) {
    const roots = p.workspace_roots || p.workspaceRoots || common.workspaceRoots || p.workspacePaths || common.workspacePaths;
    if (Array.isArray(roots) && roots.length > 0) {
      cwd = String(roots[0] || "").trim();
    }
  }
  if (!cwd) cwd = process.cwd();

  const toolName = String(p.tool_name || p.toolName || tc?.name || p.tool_call?.name || "").trim();
  const toolInput =
    (p.tool_input && typeof p.tool_input === "object" && p.tool_input) ||
    (p.toolInput && typeof p.toolInput === "object" && p.toolInput) ||
    (tc?.args && typeof tc.args === "object" && tc.args) ||
    (tc?.arguments && typeof tc.arguments === "object" && tc.arguments) ||
    {};
  const toolResponse =
    p.tool_response ??
    p.toolResponse ??
    p.toolResult ??
    p.tool_result ??
    p.result ??
    tc?.result ??
    null;

  return {
    sessionId,
    conversationId,
    subagentId,
    cwd,
    toolName,
    toolInput,
    toolResponse,
    isBridge,
    raw: p
  };
}

export function maybePruneDaily(store) {
  try {
    const last = Number(store.getMeta("last_prune_ms", 0) || 0);
    const now = Date.now();
    if (now - last >= 86400000) {
      store.pruneStale(7, 180);
      store.setMeta("last_prune_ms", now);
    }
  } catch {}
}

export function ensureCompileCacheDir() {
  try {
    const dir = path.join(getDataDir(), "compile-cache");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return "";
  }
}
