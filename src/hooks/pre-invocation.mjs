import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { StateStore } from "../core/state-db.mjs";
import { resolveAntigravityRoot } from "../core/summary-meta.mjs";
import { findTranscriptForConversation, resolveModelProfile } from "../core/transcript-io.mjs";
import {
  readHookStdin,
  resolveConversationRole,
  resolveHookContext,
  resolveHookTranscriptPath,
  syncTranscriptToStore,
  writeHookOutput
} from "./runtime.mjs";

function revertSubagentPollution(store, subagentId, parentConvId = "", cfg = null) {
  if (!subagentId) return;
  store.deleteMeta(`workspace:${subagentId}`);
  const curActive = String(store.getMeta("last_active_conv", "") || "");
  if (curActive !== subagentId) return;

  // Prefer prev_main_active_conv paired with its own prev_main_user_at_ms to avoid mixing timestamps
  const prevMain = String(store.getMeta("prev_main_active_conv", "") || "").trim();
  const prevMainUserAtMs = Number(store.getMeta("prev_main_user_at_ms", 0) || 0);
  if (prevMain && prevMain !== subagentId) {
    store.setMeta("last_active_conv", prevMain);
    if (prevMainUserAtMs > 0) store.setMeta("last_active_user_at_ms", prevMainUserAtMs);
    logDiag(
      "hook",
      "subagent_pollution_reverted",
      {
        subagentId,
        restoredConvId: prevMain,
        restoredUserAtMs: prevMainUserAtMs,
        source: "prev_main"
      },
      { config: cfg }
    );
    return;
  }

  const fallbackParent = String(parentConvId || "").trim();
  if (fallbackParent && fallbackParent !== subagentId) {
    store.setMeta("last_active_conv", fallbackParent);
    store.setMeta("last_active_user_at_ms", 0);
    logDiag(
      "hook",
      "subagent_pollution_reverted",
      {
        subagentId,
        restoredConvId: fallbackParent,
        restoredUserAtMs: 0,
        source: "parent"
      },
      { config: cfg }
    );
    return;
  }

  store.setMeta("last_active_conv", "");
  store.setMeta("last_active_user_at_ms", 0);
  logDiag(
    "hook",
    "subagent_pollution_reverted",
    {
      subagentId,
      restoredConvId: "",
      restoredUserAtMs: 0,
      source: "cleared"
    },
    { config: cfg }
  );
}

async function main() {
  const payload = await readHookStdin();
  const ctx = resolveHookContext(payload);
  const cfg = getEffectiveConfig();
  const isTurnStart = ctx.invocationNum === null || ctx.invocationNum === 0;

  let store;
  try {
    store = new StateStore({ hookMode: true });

    if (!ctx.conversationId || ctx.isSubagent) {
      if (ctx.conversationId && ctx.isSubagent) {
        resolveConversationRole(ctx.conversationId, store, {
          isSubagentHint: true,
          parentHint: ctx.parentConversationId
        });
        revertSubagentPollution(store, ctx.conversationId, ctx.parentConversationId, cfg);
        if (isTurnStart) {
          logDiag(
            "hook",
            "pre_invocation_subagent_skip",
            {
              convId: ctx.conversationId,
              source: "payload",
              invocationNum: ctx.invocationNum
            },
            { config: cfg }
          );
        }
      }
      writeHookOutput({});
      return;
    }

    const transcriptPath = resolveHookTranscriptPath(ctx);
    const role = resolveConversationRole(ctx.conversationId, store, { transcriptPath });
    if (role.isSubagent) {
      revertSubagentPollution(store, ctx.conversationId, role.parentConversationId, cfg);
      if (isTurnStart || role.source !== "cache") {
        logDiag(
          "hook",
          "pre_invocation_subagent_skip",
          {
            convId: ctx.conversationId,
            source: role.source,
            parentConversationId: role.parentConversationId || "",
            invocationNum: ctx.invocationNum
          },
          { config: cfg }
        );
      }
      writeHookOutput({});
      return;
    }

    if (isTurnStart) {
      store.bumpSessionTurnSeq(ctx.sessionId);
    }

    if (!transcriptPath) {
      // Never persist workspace:<id> before transcript exists: subagents often fire
      // invocationNum=0 before parent metadata or transcript.jsonl is flushed.
      const prevActive = String(store.getMeta("last_active_conv", "") || "");
      const prevUserAtMs = Number(store.getMeta("last_active_user_at_ms", 0) || 0);
      // When an active main conversation already exists and the host sent explicit invocationNum
      // without a genuine lastUserInput, avoid hijacking last_active_conv on an unverified session.
      if (prevActive && prevActive !== ctx.conversationId && ctx.invocationNum !== null && !ctx.lastUserInput) {
        logDiag(
          "hook",
          "pre_invocation_unverified_skip",
          {
            convId: ctx.conversationId,
            prevActive,
            invocationNum: ctx.invocationNum
          },
          { config: cfg }
        );
        writeHookOutput({});
        return;
      }

      const nowMs = Date.now();
      const nextTs = Math.max(nowMs, prevUserAtMs + 1);
      if (prevActive !== ctx.conversationId) {
        if (prevActive) {
          const prevFound = findTranscriptForConversation(prevActive, { exactOnly: true });
          if (prevFound) {
            const prevRole = resolveConversationRole(prevActive, store, { transcriptPath: prevFound.transcriptPath });
            if (!prevRole.isSubagent && prevRole.verified) {
              store.setMeta("prev_main_active_conv", prevActive);
              store.setMeta("prev_main_user_at_ms", prevUserAtMs);
            }
          }
        }
        store.setMeta("last_active_conv", ctx.conversationId);
        store.setMeta("last_active_user_at_ms", nextTs);
        logDiag(
          "hook",
          "active_conv_switched",
          {
            from: prevActive,
            to: ctx.conversationId,
            userAtMs: nextTs,
            reason: "new_conversation",
            invocationNum: ctx.invocationNum,
            hasUserInput: Boolean(ctx.lastUserInput)
          },
          { config: cfg }
        );
      } else if (nowMs > prevUserAtMs) {
        store.setMeta("last_active_user_at_ms", nowMs);
      }
      if (isTurnStart) {
        logDiag(
          "hook",
          "pre_invocation_sync",
          {
            sessionId: ctx.sessionId,
            transcriptFound: false,
            antigravityRoot: resolveAntigravityRoot()
          },
          { level: "warn", config: cfg }
        );
      }
      writeHookOutput({});
      return;
    }

    if (ctx.cwd && role.verified) store.rememberSessionWorkspace(ctx.conversationId, ctx.cwd);

    // Follow-up tool-loop calls (invocationNum > 0): incremental stamp sync only, skip turn-level checks
    if (!isTurnStart) {
      syncTranscriptToStore(ctx, store, {
        config: cfg,
        force: false,
        transcriptPath
      });
      writeHookOutput({});
      return;
    }

    const { state } = syncTranscriptToStore(ctx, store, {
      config: cfg,
      force: true,
      transcriptPath
    });
    if (!state) {
      writeHookOutput({});
      return;
    }

    logDiag(
      "hook",
      "pre_invocation_sync",
      {
        sessionId: ctx.sessionId,
        transcriptFound: true,
        model: state.lastModel || ctx.modelName || "",
        contextTokens: Number(state.latestContextTokens || 0),
        compactionStep: Number(state.compactionStep ?? -1)
      },
      { config: cfg }
    );

    // Multi-session anti-hijack rule: only switch last_active_conv when this conversation
    // has a strictly newer genuine user input (never hijack on background tool loops).
    // Exception: if prevActive later turned out to be a subagent, recover immediately.
    const prevActive = String(store.getMeta("last_active_conv", "") || "");
    const prevUserAtMs = Number(store.getMeta("last_active_user_at_ms", 0) || 0);
    let prevIsSubagent = false;
    let prevIsVerifiedMain = false;
    if (prevActive && prevActive !== ctx.conversationId) {
      const prevFound = findTranscriptForConversation(prevActive, { exactOnly: true });
      const prevRole = resolveConversationRole(prevActive, store, { transcriptPath: prevFound?.transcriptPath || "" });
      prevIsSubagent = Boolean(prevRole.isSubagent);
      prevIsVerifiedMain = Boolean(!prevRole.isSubagent && prevRole.verified);
    }

    if (!prevActive || prevActive === ctx.conversationId) {
      if (!prevActive) store.setMeta("last_active_conv", ctx.conversationId);
      if (state.latestUserInputAtMs > prevUserAtMs) {
        store.setMeta("last_active_user_at_ms", state.latestUserInputAtMs);
      }
    } else if (prevIsSubagent) {
      store.deleteMeta(`workspace:${prevActive}`);
      const restoredTs = Math.max(state.latestUserInputAtMs, Number(store.getMeta("prev_main_user_at_ms", 0) || 0));
      store.setMeta("last_active_conv", ctx.conversationId);
      store.setMeta("last_active_user_at_ms", restoredTs);
      logDiag(
        "hook",
        "active_conv_recovered_from_subagent",
        {
          fromSubagent: prevActive,
          to: ctx.conversationId,
          userAtMs: restoredTs
        },
        { config: cfg }
      );
    } else if (state.latestUserInputAtMs > prevUserAtMs) {
      if (prevIsVerifiedMain) {
        store.setMeta("prev_main_active_conv", prevActive);
        store.setMeta("prev_main_user_at_ms", prevUserAtMs);
      }
      store.setMeta("last_active_conv", ctx.conversationId);
      store.setMeta("last_active_user_at_ms", state.latestUserInputAtMs);
      logDiag(
        "hook",
        "active_conv_switched",
        {
          from: prevActive,
          to: ctx.conversationId,
          userAtMs: state.latestUserInputAtMs,
          invocationNum: ctx.invocationNum
        },
        { config: cfg }
      );
    }

    // Idle wake-up guard (turn-start only): prevent cold-cache refill on isolated system wake-ups at high context
    if (
      cfg.idleWakeupGuard !== "off" &&
      state.hasPendingSystemNotice &&
      !state.hasPendingUserInput &&
      state.latestContextTokens >= 120000 &&
      state.lastTurnAtMs > 0
    ) {
      const profile = resolveModelProfile(state.lastModel);
      const ttlSec = cfg.cacheTtlSec || profile.defaultTtlSec;
      const idleSec = Math.round((Date.now() - state.lastTurnAtMs) / 1000);
      if (idleSec > ttlSec) {
        const decision = store.recordIdleWakeupAction(ctx.sessionId, cfg.idleWakeupGuard, {
          cooldownSec: cfg.idleWakeupSpinCooldownSec || 180,
          tokens: state.latestContextTokens
        });
        if (decision === "block") {
          const msg = `[agy-pulse] Blocked idle wake-up on cold cache (${idleSec}s > ${ttlSec}s TTL, ${(state.latestContextTokens / 1000).toFixed(1)}k tokens) to avoid a full cold-prefill bill.`;
          logDiag(
            "hook",
            "idle_wakeup_guard",
            { decision: "block", sessionId: ctx.sessionId, idleSec, ttlSec, tokens: state.latestContextTokens },
            { level: "warn", config: cfg }
          );
          // Antigravity PreInvocationHookResult protojson contract: errorMessage + terminationBehavior:"terminate"
          writeHookOutput({
            injectSteps: [
              {
                errorMessage: {
                  userMessage: msg
                }
              }
            ],
            terminationBehavior: "terminate"
          });
          return;
        }
        if (decision === "warn") {
          const warnMsg = `[agy-pulse] Cold cache idle wake-up (${idleSec}s > ${ttlSec}s TTL, ${(state.latestContextTokens / 1000).toFixed(1)}k tokens).`;
          logDiag(
            "hook",
            "idle_wakeup_guard",
            { decision: "warn", sessionId: ctx.sessionId, idleSec, ttlSec, tokens: state.latestContextTokens },
            { level: "warn", config: cfg }
          );
          // User-visible inline markdown without injecting tokens into model context
          writeHookOutput({
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: "",
                  metadata: {
                    user_markdown: warnMsg
                  }
                }
              }
            ]
          });
          return;
        }
      }
    }

    writeHookOutput({});
  } catch (err) {
    logDiagError("hook", "pre_invocation_error", err, {}, { config: cfg });
    writeHookOutput({});
  } finally {
    if (store) store.close();
  }
}

main();
