import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { StateStore } from "../core/state-db.mjs";
import { readConversationMeta } from "../core/summary-meta.mjs";
import { findTranscriptForConversation, resolveModelProfile } from "../core/transcript-io.mjs";
import { readHookStdin, resolveHookContext, syncTranscriptToStore, writeHookOutput } from "./runtime.mjs";

function revertSubagentPollution(store, subagentId, parentConvId = "", cfg = null) {
  if (!subagentId) return;
  store.deleteMeta(`workspace:${subagentId}`);
  const curActive = String(store.getMeta("last_active_conv", "") || "");
  if (curActive !== subagentId) return;
  const fallbackMain = String(parentConvId || store.getMeta("prev_main_active_conv", "") || "").trim();
  const prevMainUserAtMs = Number(store.getMeta("prev_main_user_at_ms", 0) || 0);
  if (fallbackMain && fallbackMain !== subagentId) {
    store.setMeta("last_active_conv", fallbackMain);
    if (prevMainUserAtMs > 0) store.setMeta("last_active_user_at_ms", prevMainUserAtMs);
  } else {
    store.setMeta("last_active_conv", "");
    store.setMeta("last_active_user_at_ms", 0);
  }
  logDiag(
    "hook",
    "subagent_pollution_reverted",
    {
      subagentId,
      restoredConvId: fallbackMain || "",
      restoredUserAtMs: prevMainUserAtMs
    },
    { config: cfg }
  );
}

async function main() {
  const payload = await readHookStdin();
  const ctx = resolveHookContext(payload);
  const cfg = getEffectiveConfig();

  let store;
  try {
    store = new StateStore({ hookMode: true });
    store.bumpSessionTurnSeq(ctx.sessionId);

    if (!ctx.conversationId || ctx.isSubagent) {
      if (ctx.conversationId && ctx.isSubagent) {
        revertSubagentPollution(store, ctx.conversationId, "", cfg);
        logDiag(
          "hook",
          "pre_invocation_subagent_skip",
          {
            convId: ctx.conversationId,
            source: "payload"
          },
          { config: cfg }
        );
      }
      writeHookOutput({ decision: "allow" });
      return;
    }

    const found = findTranscriptForConversation(ctx.conversationId, { exactOnly: true });
    const meta = readConversationMeta(ctx.conversationId, { transcriptPath: found?.transcriptPath || "" });
    if (meta.isSubagent) {
      revertSubagentPollution(store, ctx.conversationId, meta.parentConversationId, cfg);
      logDiag(
        "hook",
        "pre_invocation_subagent_skip",
        {
          convId: ctx.conversationId,
          source: "meta",
          parentConversationId: meta.parentConversationId || ""
        },
        { config: cfg }
      );
      writeHookOutput({ decision: "allow" });
      return;
    }

    if (ctx.cwd) store.rememberSessionWorkspace(ctx.conversationId, ctx.cwd);

    if (!found) {
      const prevActive = String(store.getMeta("last_active_conv", "") || "");
      const prevUserAtMs = Number(store.getMeta("last_active_user_at_ms", 0) || 0);
      const nowMs = Date.now();
      const nextTs = Math.max(nowMs, prevUserAtMs + 1);
      if (prevActive !== ctx.conversationId) {
        if (prevActive) {
          const prevFound = findTranscriptForConversation(prevActive, { exactOnly: true });
          const prevMeta = readConversationMeta(prevActive, { transcriptPath: prevFound?.transcriptPath || "" });
          if (!prevMeta.isSubagent) {
            store.setMeta("prev_main_active_conv", prevActive);
            store.setMeta("prev_main_user_at_ms", prevUserAtMs);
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
            reason: "new_conversation"
          },
          { config: cfg }
        );
      } else if (nowMs > prevUserAtMs) {
        store.setMeta("last_active_user_at_ms", nowMs);
      }
      writeHookOutput({ decision: "allow" });
      return;
    }

    const { state } = syncTranscriptToStore(ctx, store, {
      config: cfg,
      force: true,
      transcriptPath: found.transcriptPath
    });
    if (!state) {
      writeHookOutput({ decision: "allow" });
      return;
    }

    // Multi-session anti-hijack rule: only switch last_active_conv when this conversation
    // has a strictly newer genuine user input (never hijack on background tool loops).
    // Exception: if prevActive later turned out to be a subagent, recover immediately.
    const prevActive = String(store.getMeta("last_active_conv", "") || "");
    const prevUserAtMs = Number(store.getMeta("last_active_user_at_ms", 0) || 0);
    let prevIsSubagent = false;
    if (prevActive && prevActive !== ctx.conversationId) {
      const prevFound = findTranscriptForConversation(prevActive, { exactOnly: true });
      const prevMeta = readConversationMeta(prevActive, { transcriptPath: prevFound?.transcriptPath || "" });
      prevIsSubagent = Boolean(prevMeta.isSubagent);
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
      store.setMeta("prev_main_active_conv", prevActive);
      store.setMeta("prev_main_user_at_ms", prevUserAtMs);
      store.setMeta("last_active_conv", ctx.conversationId);
      store.setMeta("last_active_user_at_ms", state.latestUserInputAtMs);
      logDiag(
        "hook",
        "active_conv_switched",
        {
          from: prevActive,
          to: ctx.conversationId,
          userAtMs: state.latestUserInputAtMs
        },
        { config: cfg }
      );
    }

    // Idle wake-up guard: prevent cold-cache refill on isolated system wake-ups at high context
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
          logDiag(
            "hook",
            "idle_wakeup_guard",
            { decision: "block", sessionId: ctx.sessionId, idleSec, ttlSec, tokens: state.latestContextTokens },
            { level: "warn", config: cfg }
          );
          writeHookOutput({
            decision: "block",
            reason: `[agy-pulse] Blocked idle wake-up on cold cache (${idleSec}s > ${ttlSec}s TTL, ${(state.latestContextTokens / 1000).toFixed(1)}k tokens) to avoid a full cold-prefill bill.`
          });
          return;
        }
        if (decision === "warn") {
          logDiag(
            "hook",
            "idle_wakeup_guard",
            { decision: "warn", sessionId: ctx.sessionId, idleSec, ttlSec, tokens: state.latestContextTokens },
            { level: "warn", config: cfg }
          );
          writeHookOutput({ decision: "allow" });
          return;
        }
      }
    }

    writeHookOutput({ decision: "allow" });
  } catch (err) {
    logDiagError("hook", "pre_invocation_error", err, {}, { config: cfg });
    writeHookOutput({ decision: "allow" });
  } finally {
    if (store) store.close();
  }
}

main();
