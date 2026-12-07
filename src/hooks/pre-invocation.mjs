import { findTranscriptForConversation, inspectTranscriptReadState, resolveModelProfile } from "../core/cache-analyzer.mjs";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { StateStore } from "../core/state-db.mjs";
import { readConversationMeta } from "../core/summary-meta.mjs";
import { readHookStdin, resolveHookContext, writeHookOutput } from "./runtime.mjs";

async function main() {
  const payload = await readHookStdin();
  const ctx = resolveHookContext(payload);
  const cfg = getEffectiveConfig();

  let store;
  try {
    store = new StateStore({ hookMode: true });
    store.bumpSessionTurnSeq(ctx.sessionId);

    if (!ctx.conversationId || ctx.isSubagent) {
      writeHookOutput({ decision: "allow" });
      return;
    }

    const found = findTranscriptForConversation(ctx.conversationId, { exactOnly: true });
    const meta = readConversationMeta(ctx.conversationId, { transcriptPath: found?.transcriptPath || "" });
    if (meta.isSubagent) {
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
        store.setMeta("last_active_conv", ctx.conversationId);
        store.setMeta("last_active_user_at_ms", nextTs);
        logDiag("hook", "active_conv_switched", {
          from: prevActive,
          to: ctx.conversationId,
          userAtMs: nextTs,
          reason: "new_conversation"
        });
      } else if (nowMs > prevUserAtMs) {
        store.setMeta("last_active_user_at_ms", nowMs);
      }
      writeHookOutput({ decision: "allow" });
      return;
    }

    const state = inspectTranscriptReadState(found.transcriptPath);

    // Multi-session anti-hijack rule: only switch last_active_conv when this conversation
    // has a strictly newer genuine user input (never hijack on background tool loops).
    const prevActive = String(store.getMeta("last_active_conv", "") || "");
    const prevUserAtMs = Number(store.getMeta("last_active_user_at_ms", 0) || 0);
    if (!prevActive || prevActive === ctx.conversationId) {
      if (!prevActive) store.setMeta("last_active_conv", ctx.conversationId);
      if (state.latestUserInputAtMs > prevUserAtMs) {
        store.setMeta("last_active_user_at_ms", state.latestUserInputAtMs);
      }
    } else if (state.latestUserInputAtMs > prevUserAtMs) {
      store.setMeta("last_active_conv", ctx.conversationId);
      store.setMeta("last_active_user_at_ms", state.latestUserInputAtMs);
      logDiag("hook", "active_conv_switched", {
        from: prevActive,
        to: ctx.conversationId,
        userAtMs: state.latestUserInputAtMs
      });
    }

    if (state.latestContextTokens > 0) {
      store.setSessionContextTokens(ctx.sessionId, state.latestContextTokens);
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
        logDiag("hook", "compaction_cache_reset", { sessionId: ctx.sessionId, step: state.compactionStep });
      }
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
            { level: "warn" }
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
            { level: "warn" }
          );
          writeHookOutput({ decision: "allow" });
          return;
        }
      }
    }

    writeHookOutput({ decision: "allow" });
  } catch (err) {
    logDiagError("hook", "pre_invocation_error", err);
    writeHookOutput({ decision: "allow" });
  } finally {
    if (store) store.close();
  }
}

main();
