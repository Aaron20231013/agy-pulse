import { fileURLToPath } from "node:url";
import { logDiag } from "../core/diag-log.mjs";
import { getFileStamp } from "../core/fs-utils.mjs";
import { normalizeUserPath } from "../core/security.mjs";
import { findTranscriptForConversation } from "../core/transcript-io.mjs";
import { inspectTranscriptReadState } from "../core/transcript-state.mjs";

export function readHookStdin(maxBytes = 2 * 1024 * 1024, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let truncated = false;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", finish);
      process.stdin.off("error", finish);
      if (truncated) {
        logDiag("hook", "stdin_truncated", { maxBytes }, { level: "warn" });
      }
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
      if (total >= maxBytes) {
        truncated = true;
        return;
      }
      if (total + buf.length > maxBytes) {
        truncated = true;
        chunks.push(buf.subarray(0, maxBytes - total));
        total = maxBytes;
        return;
      }
      chunks.push(buf);
      total += buf.length;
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
  const agentRole = String(
    p.agent_role || p.agentRole || common.agentRole || common.agent_role || ""
  ).trim().toLowerCase();
  const isSubagent = Boolean(
    subagentId ||
      parentConversationId ||
      p.isSubagent === true ||
      p.is_subagent === true ||
      common.isSubagent === true ||
      common.is_subagent === true ||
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

export function syncTranscriptToStore(ctx, store, { config = null, force = false, transcriptPath = "" } = {}) {
  let latestContextTokens = store.getSessionContextTokens(ctx.sessionId);
  if (!ctx.conversationId) return { latestContextTokens, transcriptPath: "", state: null };
  let resolvedPath = transcriptPath;
  if (!resolvedPath) {
    const found = findTranscriptForConversation(ctx.conversationId, { exactOnly: true });
    if (!found) return { latestContextTokens, transcriptPath: "", state: null };
    resolvedPath = found.transcriptPath;
  }

  const stamp = getFileStamp(resolvedPath);
  const syncKey = `transcript_sync:${ctx.sessionId}`;
  if (!force && stamp) {
    const prevStamp = String(store.getMeta(syncKey, "") || "");
    if (prevStamp === stamp) {
      return { latestContextTokens, transcriptPath: resolvedPath, state: null };
    }
  }

  const state = inspectTranscriptReadState(resolvedPath);
  if (state.latestContextTokens > 0) {
    latestContextTokens = state.latestContextTokens;
    store.setSessionContextTokens(ctx.sessionId, latestContextTokens);
  }
  if (state.lastModel) {
    store.setSessionModel(ctx.sessionId, state.lastModel);
  }
  if (state.compactionStep >= 0) {
    const seenKey = `compaction_step:${ctx.sessionId}`;
    const seen = Number(store.getMeta(seenKey, -1));
    if (state.compactionStep > seen) {
      store.invalidateSessionReads(ctx.sessionId, { clearSnapshots: true });
      store.setMeta(seenKey, state.compactionStep);
      logDiag("hook", "compaction_cache_reset", { sessionId: ctx.sessionId, step: state.compactionStep }, { config });
    }
  }
  for (const failed of state.failedEdits) {
    const p = typeof failed === "string" ? failed : failed?.path;
    const failedAtMs = typeof failed === "object" ? Number(failed?.failedAtMs || 0) : 0;
    const abs = normalizeUserPath(p, ctx.cwd);
    if (abs) store.unlockFileReadForFailedEdit(ctx.sessionId, abs, failedAtMs);
  }
  if (stamp) {
    store.setMeta(syncKey, stamp);
  }
  return { latestContextTokens, transcriptPath: resolvedPath, state };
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
