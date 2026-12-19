import { logDiag } from "../../src/core/diag-log.mjs";
import { listRecentMainConversations, readConversationMeta } from "../../src/core/summary-meta.mjs";
import { findTranscriptForConversation } from "../../src/core/transcript-io.mjs";
import { parseBoolFlag } from "./http-security.mjs";

const SIGNAL_HYSTERESIS_MS = 1500;
const VIEW_HYSTERESIS_MS = 2500;
const VIEW_AFTER_USER_HYSTERESIS_MS = 3500;
const MANUAL_BASE_VIEW_MAX_STALE_MS = 120000;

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
      atMs: Number(store.getMeta("island_manual_at_ms", 0) || 0),
      baseViewConv: String(store.getMeta("island_manual_base_view_conv", "") || "").trim()
    };
  }

  function setManualSelectionState(convId, atMs, baseViewConv = "") {
    store.setMeta("island_manual_conv", String(convId || "").trim());
    store.setMeta("island_manual_at_ms", Number.isFinite(atMs) ? Math.floor(atMs) : 0);
    store.setMeta("island_manual_base_view_conv", String(baseViewConv || "").trim());
  }

  function readTranscriptHitMeta(hit) {
    if (!hit || !hit.conversationId) return null;
    return readConversationMeta(hit.conversationId, {
      env,
      dataDir,
      transcriptPath: hit.transcriptPath
    });
  }

  function isMainTranscriptHit(hit) {
    const meta = readTranscriptHitMeta(hit);
    return Boolean(meta && !meta.isSubagent);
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
        const exactMeta = readTranscriptHitMeta(exact);
        if (exactMeta && !exactMeta.isSubagent) {
          // Defer persisting panel pin while summaries DB is transiently busy unless the
          // transcript head itself already proves genuine human input (verifiedMain).
          if (!exactMeta.hadDbError || exactMeta.verifiedMain) {
            const cur = getPinnedPanelState();
            const effectiveSignal = hasExplicitSignal
              ? rawSignal
              : isFocused && (reqConv !== cur.convId || cur.signalAtMs <= 0)
                ? Date.now()
                : 0;
            if (!cur.convId || reqConv === cur.convId) {
              if (effectiveSignal > cur.signalAtMs || !cur.convId) {
                setPinnedPanelState(reqConv, Math.max(cur.signalAtMs, effectiveSignal));
              }
            } else if (effectiveSignal > cur.signalAtMs) {
              setPinnedPanelState(reqConv, effectiveSignal);
            }
          }
        } else if (exactMeta?.isSubagent && lastIgnoredPinSubagentId !== reqConv) {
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
    let newestView = null;
    let curRecentItem = null;
    for (const item of recentMain) {
      if (lastIslandConvId && item.conversationId === lastIslandConvId) {
        curRecentItem = item;
      }
      if (item.lastUserInputAtMs > 0) {
        const tiePrefCur =
          newestSummaryUser &&
          item.lastUserInputAtMs === newestSummaryUser.lastUserInputAtMs &&
          item.conversationId === lastIslandConvId;
        if (!newestSummaryUser || item.lastUserInputAtMs > newestSummaryUser.lastUserInputAtMs || tiePrefCur) {
          newestSummaryUser = item;
        }
      }
      if (item.lastUserViewAtMs > 0) {
        // When multiple open IDE windows share an identical last_user_view_time millisecond,
        // keep the currently displayed island conversation instead of ping-ponging on mtime.
        const tiePrefCur =
          newestView &&
          item.lastUserViewAtMs === newestView.lastUserViewAtMs &&
          item.conversationId === lastIslandConvId;
        if (!newestView || item.lastUserViewAtMs > newestView.lastUserViewAtMs || tiePrefCur) {
          newestView = item;
        }
      }
    }
    if (newestSummaryUser) {
      candidates.push({
        convId: newestSummaryUser.conversationId,
        tsMs: newestSummaryUser.lastUserInputAtMs,
        kind: "summary_user"
      });
    }
    if (
      curRecentItem &&
      curRecentItem.lastUserInputAtMs > 0 &&
      curRecentItem.conversationId !== newestSummaryUser?.conversationId
    ) {
      candidates.push({
        convId: curRecentItem.conversationId,
        tsMs: curRecentItem.lastUserInputAtMs,
        kind: "summary_user"
      });
    }
    // Once the user visits or messages any tab other than baseViewConv after clicking an island chip,
    // a subsequent view timestamp on baseViewConv is a genuine switch back rather than a same-tab heartbeat.
    const otherTabViewedAfterManual =
      Boolean(manual.convId && manual.atMs > 0 && manual.baseViewConv) &&
      recentMain.some(
        (item) =>
          item.conversationId !== manual.baseViewConv &&
          (item.lastUserViewAtMs > manual.atMs || item.lastUserInputAtMs > manual.atMs)
      );
    const isSameTabManualHeartbeatFor = (item) =>
      !otherTabViewedAfterManual &&
      Boolean(manual.convId && manual.atMs > 0 && manual.baseViewConv) &&
      item.conversationId === manual.baseViewConv &&
      item.conversationId !== manual.convId &&
      item.lastUserViewAtMs > manual.atMs;

    if (newestView) {
      // Antigravity periodically ticks last_user_view_time for the active tab while the user stays
      // on it. Ignore same-tab view heartbeats against an active manual chip override, while still
      // following genuine tab switches to any different conversation immediately.
      if (!isSameTabManualHeartbeatFor(newestView)) {
        candidates.push({
          convId: newestView.conversationId,
          tsMs: newestView.lastUserViewAtMs,
          kind: "view"
        });
      }
    }
    // Keep the current island conversation's own view timestamp in candidates so hysteresis
    // can compare against it when two open windows refresh last_user_view_time within 1.5s.
    if (
      curRecentItem &&
      curRecentItem.lastUserViewAtMs > 0 &&
      curRecentItem.conversationId !== newestView?.conversationId &&
      !isSameTabManualHeartbeatFor(curRecentItem)
    ) {
      candidates.push({
        convId: curRecentItem.conversationId,
        tsMs: curRecentItem.lastUserViewAtMs,
        kind: "view"
      });
    }

    candidates.sort((a, b) => b.tsMs - a.tsMs);
    const validCandidates = [];
    for (const cand of candidates) {
      const hit = findTranscriptForConversation(cand.convId, { exactOnly: true, env });
      if (hit && isMainTranscriptHit(hit)) {
        validCandidates.push({ cand, hit });
      }
    }

    if (validCandidates.length > 0) {
      let chosen = validCandidates[0];
      // Hysteresis: absorb second vs millisecond vs microsecond timestamp skew across
      // transcript.jsonl, conversation_summaries.db, and panel signals so the island
      // does not ping-pong between two active conversations. Explicit manual clicks
      // always switch immediately.
      if (lastIslandConvId && chosen.hit.conversationId !== lastIslandConvId && chosen.cand.kind !== "manual") {
        const curEntry = validCandidates.find((entry) => entry.hit.conversationId === lastIslandConvId);
        if (curEntry) {
          let hysteresisMs = SIGNAL_HYSTERESIS_MS;
          if (chosen.cand.kind === "view") {
            if (curEntry.cand.kind === "hook_user" || curEntry.cand.kind === "summary_user") {
              hysteresisMs = VIEW_AFTER_USER_HYSTERESIS_MS;
            } else if (curEntry.cand.kind === "view") {
              hysteresisMs = VIEW_HYSTERESIS_MS;
            }
          }
          if (chosen.cand.tsMs - curEntry.cand.tsMs <= hysteresisMs) {
            chosen = curEntry;
          }
        }
      }
      // Once a genuinely newer non-manual signal supersedes a manual selection, clear the
      // stale manual pin so subsequent switches back to the original tab are never blocked.
      if (manual.convId && manual.atMs > 0 && chosen.cand.kind !== "manual" && chosen.cand.tsMs > manual.atMs) {
        setManualSelectionState("", 0, "");
      }
      if (chosen.hit.conversationId && chosen.hit.conversationId !== lastIslandConvId) {
        const curEntry = lastIslandConvId
          ? validCandidates.find((entry) => entry.hit.conversationId === lastIslandConvId)
          : null;
        logDiag(
          "sidecar",
          "island_target_changed",
          {
            from: lastIslandConvId || "",
            to: chosen.hit.conversationId,
            reason: chosen.cand.kind,
            candTsMs: chosen.cand.tsMs,
            ...(curEntry ? { prevTsMs: curEntry.cand.tsMs, deltaMs: chosen.cand.tsMs - curEntry.cand.tsMs } : {})
          },
          { dataDir, env }
        );
        lastIslandConvId = chosen.hit.conversationId;
      }
      return { found: chosen.hit };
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
      setManualSelectionState("", 0, "");
      return "";
    }
    const recentMain = listRecentMainConversations({ limit: 5, env, dataDir });
    const nowMs = Date.now();
    let maxTs = nowMs;
    const pinned = getPinnedPanelState();
    if (pinned.signalAtMs >= maxTs) maxTs = pinned.signalAtMs + 1;
    const hookUserMs = Number(store.getMeta("last_active_user_at_ms", 0) || 0);
    if (hookUserMs >= maxTs) maxTs = hookUserMs + 1;
    let newestView = null;
    for (const item of recentMain) {
      if (item.lastUserInputAtMs >= maxTs) maxTs = item.lastUserInputAtMs + 1;
      if (item.lastUserViewAtMs >= maxTs) maxTs = item.lastUserViewAtMs + 1;
      if (item.lastUserViewAtMs > 0) {
        const tiePrefOther =
          newestView &&
          item.lastUserViewAtMs === newestView.lastUserViewAtMs &&
          newestView.conversationId === cleanId &&
          item.conversationId !== cleanId;
        if (!newestView || item.lastUserViewAtMs > newestView.lastUserViewAtMs || tiePrefOther) {
          newestView = item;
        }
      }
    }
    // Only treat newestView as the active same-tab heartbeat origin when it differs from the chosen
    // conversation and was actually viewed recently (prevents stale parent view locking a fresh fork).
    const baseViewConv =
      newestView &&
      newestView.conversationId !== cleanId &&
      nowMs - newestView.lastUserViewAtMs <= MANUAL_BASE_VIEW_MAX_STALE_MS
        ? newestView.conversationId
        : "";
    setManualSelectionState(cleanId, maxTs, baseViewConv);
    return cleanId;
  }

  return {
    getPinnedPanelState,
    getManualSelectionState,
    resolveTargetConversation,
    selectConversation
  };
}
