import { logDiag } from "../../src/core/diag-log.mjs";
import { listRecentMainConversations, readConversationMeta } from "../../src/core/summary-meta.mjs";
import { findTranscriptForConversation } from "../../src/core/transcript-io.mjs";
import { parseBoolFlag } from "./http-security.mjs";

export function createSessionSelector({ store, env = process.env, dataDir = "" }) {
  let lastIslandConvId = "";
  let lastIgnoredPinSubagentId = "";

  function getPinnedPanelState() {
    return {
      convId: String(store.getMeta("island_panel_conv", "") || "").trim(),
      signalAtMs: Number(store.getMeta("island_panel_signal_ms", 0) || 0)
    };
  }

  function setPinnedPanelState(convId, signalAtMs) {
    store.setMeta("island_panel_conv", String(convId || "").trim());
    store.setMeta("island_panel_signal_ms", Number.isFinite(signalAtMs) ? Math.floor(signalAtMs) : 0);
  }

  function getManualSelectionState() {
    return {
      convId: String(store.getMeta("island_manual_conv", "") || "").trim(),
      atMs: Number(store.getMeta("island_manual_at_ms", 0) || 0)
    };
  }

  function setManualSelectionState(convId, atMs) {
    store.setMeta("island_manual_conv", String(convId || "").trim());
    store.setMeta("island_manual_at_ms", Number.isFinite(atMs) ? Math.floor(atMs) : 0);
  }

  function isMainTranscriptHit(hit) {
    if (!hit || !hit.conversationId) return false;
    const meta = readConversationMeta(hit.conversationId, {
      env,
      dataDir,
      transcriptPath: hit.transcriptPath
    });
    return !meta.isSubagent;
  }

  function resolveTargetConversation(reqData = {}, recentMain = []) {
    const reqConv = typeof reqData.conversationId === "string" ? reqData.conversationId.trim() : "";
    const isFocused = parseBoolFlag(reqData.focused);
    const isVisible = parseBoolFlag(reqData.visible);
    const rawSignal = Number(reqData.signalAtMs || 0);
    const hasExplicitSignal = Number.isFinite(rawSignal) && rawSignal > 0;

    // 1. Explicit conversationId from side pane always reflects that pane's own conversation
    if (reqConv) {
      const exact = findTranscriptForConversation(reqConv, { exactOnly: true, env });
      if (exact && (isFocused || isVisible)) {
        if (isMainTranscriptHit(exact)) {
          const cur = getPinnedPanelState();
          const effectiveSignal = hasExplicitSignal ? rawSignal : isFocused ? Date.now() : 0;
          if (!cur.convId || reqConv === cur.convId) {
            if (effectiveSignal > cur.signalAtMs || !cur.convId) {
              setPinnedPanelState(reqConv, Math.max(cur.signalAtMs, effectiveSignal));
            }
          } else if (effectiveSignal > cur.signalAtMs) {
            setPinnedPanelState(reqConv, effectiveSignal);
          }
        } else if (lastIgnoredPinSubagentId !== reqConv) {
          lastIgnoredPinSubagentId = reqConv;
          logDiag("sidecar", "panel_pin_ignored_subagent", { convId: reqConv }, { dataDir, env });
        }
      }
      // Never fall back to a stale/other conversation when the requested conversation has no transcript yet
      return { found: exact || null };
    }

    // 2. Floating island: compete strictly among genuine human-initiated signals
    const candidates = [];

    const manual = getManualSelectionState();
    if (manual.convId && manual.atMs > 0) {
      candidates.push({ convId: manual.convId, tsMs: manual.atMs, kind: "manual" });
    }

    const pinned = getPinnedPanelState();
    if (pinned.convId && pinned.signalAtMs > 0) {
      candidates.push({ convId: pinned.convId, tsMs: pinned.signalAtMs, kind: "panel" });
    }

    const hookActiveConv = String(store.getMeta("last_active_conv", "") || "").trim();
    const hookActiveUserMs = Number(store.getMeta("last_active_user_at_ms", 0) || 0);
    if (hookActiveConv && hookActiveUserMs > 0) {
      candidates.push({ convId: hookActiveConv, tsMs: hookActiveUserMs, kind: "hook_user" });
    }

    let newestSummaryUser = null;
    for (const item of recentMain) {
      if (item.lastUserInputAtMs > 0 && (!newestSummaryUser || item.lastUserInputAtMs > newestSummaryUser.lastUserInputAtMs)) {
        newestSummaryUser = item;
      }
    }
    if (newestSummaryUser) {
      candidates.push({
        convId: newestSummaryUser.conversationId,
        tsMs: newestSummaryUser.lastUserInputAtMs,
        kind: "summary_user"
      });
    }

    candidates.sort((a, b) => b.tsMs - a.tsMs);
    for (const cand of candidates) {
      const hit = findTranscriptForConversation(cand.convId, { exactOnly: true, env });
      if (hit && isMainTranscriptHit(hit)) {
        if (hit.conversationId && hit.conversationId !== lastIslandConvId) {
          logDiag(
            "sidecar",
            "island_target_changed",
            { from: lastIslandConvId || "", to: hit.conversationId, reason: cand.kind },
            { dataDir, env }
          );
          lastIslandConvId = hit.conversationId;
        }
        return { found: hit };
      }
    }

    // 3. Cold-start fallback when no human timestamp exists yet
    if (hookActiveConv) {
      const exact = findTranscriptForConversation(hookActiveConv, { exactOnly: true, env });
      if (exact && isMainTranscriptHit(exact)) return { found: exact };
    }
    for (const item of recentMain) {
      const hit = findTranscriptForConversation(item.conversationId, { exactOnly: true, env });
      if (hit && isMainTranscriptHit(hit)) return { found: hit };
    }
    const latestAny = findTranscriptForConversation("", { exactOnly: false, env });
    return { found: latestAny && isMainTranscriptHit(latestAny) ? latestAny : null };
  }

  function selectConversation(targetId = "") {
    const cleanId = typeof targetId === "string" ? targetId.trim() : "";
    if (!cleanId) {
      setManualSelectionState("", 0);
      return "";
    }
    const recentMain = listRecentMainConversations({ limit: 5, env, dataDir });
    let maxTs = Date.now();
    const pinned = getPinnedPanelState();
    if (pinned.signalAtMs >= maxTs) maxTs = pinned.signalAtMs + 1;
    const hookUserMs = Number(store.getMeta("last_active_user_at_ms", 0) || 0);
    if (hookUserMs >= maxTs) maxTs = hookUserMs + 1;
    for (const item of recentMain) {
      if (item.lastUserInputAtMs >= maxTs) maxTs = item.lastUserInputAtMs + 1;
    }
    setManualSelectionState(cleanId, maxTs);
    return cleanId;
  }

  return {
    getPinnedPanelState,
    getManualSelectionState,
    resolveTargetConversation,
    selectConversation
  };
}
