import { fileURLToPath } from "node:url";

export function readHookStdin(maxBytes = 2 * 1024 * 1024, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", finish);
      process.stdin.off("error", finish);
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        resolve({});
      }
    };
    const onData = (buf) => {
      if (total >= maxBytes) return;
      const take = total + buf.length > maxBytes ? buf.subarray(0, maxBytes - total) : buf;
      chunks.push(take);
      total += take.length;
    };
    const timer = setTimeout(() => {
      try {
        process.stdin.pause();
        process.stdin.unref?.();
      } catch {}
      finish();
    }, timeoutMs);
    timer.unref?.();
    process.stdin.on("data", onData);
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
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
  const parentConversationId = String(
    p.parent_conversation_id ||
      p.parentConversationId ||
      common.parentConversationId ||
      common.parent_conversation_id ||
      process.env.ANTIGRAVITY_PARENT_CONVERSATION_ID ||
      ""
  ).trim();
  const agentRole = String(p.agent_role || p.agentRole || common.agentRole || "").trim().toLowerCase();
  const isSubagent = Boolean(
    subagentId ||
      parentConversationId ||
      p.isSubagent === true ||
      p.is_subagent === true ||
      common.isSubagent === true ||
      (agentRole && agentRole !== "main" && agentRole !== "default" && agentRole !== "planner")
  );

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
  if (/^file:\/\//i.test(cwd)) {
    try {
      cwd = fileURLToPath(cwd);
    } catch {
      cwd = cwd.replace(/^file:\/\//i, "");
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
    parentConversationId,
    isSubagent,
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
