import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { logDiag } from "../core/diag-log.mjs";
import { getFileStamp } from "../core/fs-utils.mjs";
import { normalizeUserPath } from "../core/security.mjs";
import { readConversationMeta } from "../core/summary-meta.mjs";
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
  const tcArguments = tc?.["arguments"];
  const toolInput =
    (p.tool_input && typeof p.tool_input === "object" && p.tool_input) ||
    (p.toolInput && typeof p.toolInput === "object" && p.toolInput) ||
    (tc?.args && typeof tc.args === "object" && tc.args) ||
    (tcArguments && typeof tcArguments === "object" && tcArguments) ||
    {};
  const toolResponse =
    p.tool_response ??
    p.toolResponse ??
    p.toolResult ??
    p.tool_result ??
    p.result ??
    tc?.result ??
    null;

  let transcriptPath = String(
    p.transcriptPath || p.transcript_path || common.transcriptPath || common.transcript_path || ""
  ).trim();
  if (/^file:\/\//i.test(transcriptPath)) {
    try {
      transcriptPath = fileURLToPath(transcriptPath);
    } catch {
      transcriptPath = transcriptPath.replace(/^file:\/\//i, "");
    }
  }

  const rawInv = p.invocationNum ?? p.invocation_num ?? common.invocationNum ?? common.invocation_num;
  const invocationNum =
    rawInv !== undefined && rawInv !== null && rawInv !== "" && Number.isFinite(Number(rawInv))
      ? Math.floor(Number(rawInv))
      : null;

  const lastUserInput = String(
    p.lastUserInput || p.last_user_input || common.lastUserInput || common.last_user_input || ""
  ).trim();

  const modelName = String(
    p.modelName || p.model_name || common.modelName || common.model_name || ""
  ).trim();

  return {
    sessionId,
    conversationId,
    subagentId,
    parentConversationId,
    isSubagent,
    cwd,
    transcriptPath,
    invocationNum,
    lastUserInput,
    modelName,
    toolName,
    toolInput,
    toolResponse,
    isBridge,
    raw: p
  };
}

export function resolveHookTranscriptPath(ctx, explicitPath = "") {
  const candidates = [explicitPath, ctx?.transcriptPath];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim() && fs.existsSync(c.trim())) {
      return c.trim();
    }
  }
  if (!ctx?.conversationId) return "";
  const found = findTranscriptForConversation(ctx.conversationId, { exactOnly: true });
  return found?.transcriptPath || "";
}

export function resolveConversationRole(convId, store, { transcriptPath = "", isSubagentHint = false, parentHint = "" } = {}) {
  const id = String(convId || "").trim();
  if (isSubagentHint) {
    if (id && store) {
      store.setMeta(`conv_role:${id}`, { role: "subagent", parent: String(parentHint || "").trim() });
    }
    return { isSubagent: true, parentConversationId: String(parentHint || "").trim(), source: "payload", verified: true };
  }
  if (!id) return { isSubagent: false, parentConversationId: "", source: "none", verified: false };

  const cached = store ? store.getMeta(`conv_role:${id}`, null) : null;
  if (cached && typeof cached === "object") {
    if (cached.role === "subagent") {
      return { isSubagent: true, parentConversationId: String(cached.parent || ""), source: "cache", verified: true };
    }
    // Require verifiedMain (positive human-input / summaries proof); ignore legacy
    // verifiedWithTranscript entries that could have been poisoned by 0-byte SessionStart files.
    if (cached.role === "main" && cached.verifiedMain === true) {
      return { isSubagent: false, parentConversationId: "", source: "cache", verified: true };
    }
  }

  const meta = readConversationMeta(id, { transcriptPath });
  if (meta.isSubagent) {
    if (store) {
      store.setMeta(`conv_role:${id}`, { role: "subagent", parent: meta.parentConversationId || "" });
    }
    return { isSubagent: true, parentConversationId: meta.parentConversationId || "", source: "meta", verified: true };
  }
  if (meta.verifiedMain) {
    if (store) {
      store.setMeta(`conv_role:${id}`, { role: "main", verifiedMain: true });
    }
    return { isSubagent: false, parentConversationId: "", source: "meta", verified: true };
  }
  return { isSubagent: false, parentConversationId: "", source: "unverified", verified: false };
}

export function syncTranscriptToStore(ctx, store, { config = null, force = false, transcriptPath = "" } = {}) {
  let latestContextTokens = store.getSessionContextTokens(ctx.sessionId);
  if (!ctx.conversationId) return { latestContextTokens, transcriptPath: "", state: null };
  const resolvedPath = resolveHookTranscriptPath(ctx, transcriptPath);
  if (!resolvedPath) {
    if (ctx.modelName && ctx.modelName.toLowerCase() !== "auto") {
      store.setSessionModel(ctx.sessionId, ctx.modelName);
    }
    return { latestContextTokens, transcriptPath: "", state: null };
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
  } else if (ctx.modelName && ctx.modelName.toLowerCase() !== "auto") {
    store.setSessionModel(ctx.sessionId, ctx.modelName);
  }
  if (state.compactionStep >= 0) {
    const seenKey = `compaction_step:${ctx.sessionId}`;
    const seen = Number(store.getMeta(seenKey, -1));
    if (state.compactionStep > seen && store.invalidateSessionReads(ctx.sessionId, { compactionStep: state.compactionStep })) {
      logDiag("hook", "compaction_cache_reset", { sessionId: ctx.sessionId, step: state.compactionStep }, { config });
    }
  }
  // On upgrade (or after metadata pruning), the transcript tail also contains
  // spills from older builds. Establish a baseline before logging new notices.
  const lastSpill = store.getMeta(`host_truncated_step:${ctx.sessionId}`);
  if (lastSpill === null) {
    store.markHostTruncation(ctx.sessionId, state.hostTruncations.at(-1)?.step ?? -1);
  } else {
    for (const { step, sourceTsMs } of state.hostTruncations) {
      if (step > lastSpill && store.markHostTruncation(ctx.sessionId, step)) {
        logDiag("hook", "host_output_truncated", { sessionId: ctx.sessionId, step, sourceTsMs }, { config });
      }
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
