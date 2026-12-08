import { computeInputTokensCostUsd, resolveModelPricing } from "../../src/core/pricing.mjs";

/**
 * Estimates API USD saved specifically BECAUSE agy-pulse is installed vs. running without it:
 * - Direct first-turn input avoided: estSavedTokens * inputPrice
 * - Compounding context-carry avoidance: for bloat/compaction guardrails, counts how many
 *   subsequent turns occurred in the same compaction window after the event and prices
 *   avoided re-reads at cacheReadPrice (idle_wakeup_blocked avoids 1 cold prefill only).
 * Does NOT claim baseline cloud KV-Cache discounts that Antigravity gets natively.
 */
export function computePluginSavedUsd(
  savingEvents,
  mainTimeline,
  fallbackModel,
  cfg,
  { mainConvId = "", childTimelines = {}, dataDir = null, env = process.env } = {}
) {
  let directUsd = 0;
  let reuseUsd = 0;
  let hasFallback = false;
  let remotePending = false;
  const defaultTl = Array.isArray(mainTimeline) ? mainTimeline : [];
  const pricingMemo = new Map();

  for (const ev of savingEvents) {
    const tok = Number(ev?.estSavedTokens || 0);
    if (tok <= 0) continue;
    const modelKey = ev.model || fallbackModel || "";
    let resolved = pricingMemo.get(modelKey);
    if (!resolved) {
      resolved = resolveModelPricing(modelKey, {
        config: cfg,
        dataDir,
        env,
        allowRemoteFetch: true
      });
      pricingMemo.set(modelKey, resolved);
    }
    if (!resolved.known) hasFallback = true;
    if (resolved.remoteFetchPending) remotePending = true;

    directUsd += computeInputTokensCostUsd(tok, resolved.pricing);
    const evSid = String(ev?.sessionId || "");
    const tl =
      evSid && evSid !== mainConvId && Object.prototype.hasOwnProperty.call(childTimelines, evSid)
        ? childTimelines[evSid]
        : evSid && evSid !== mainConvId
          ? []
          : defaultTl;
    if (ev.kind !== "idle_wakeup_blocked" && ev.tsMs > 0 && Array.isArray(tl) && tl.length > 0) {
      // Binary search for the first timeline entry strictly after ev.tsMs
      let lo = 0;
      let hi = tl.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tl[mid].tsMs <= ev.tsMs) lo = mid + 1;
        else hi = mid;
      }
      let tailTurns = 0;
      for (let i = lo; i < tl.length; i++) {
        if (tl[i].type === "CP") break;
        tailTurns += 1;
      }
      if (tailTurns > 0) {
        const crPrice = Number(resolved.pricing?.cacheRead || 0);
        reuseUsd += (tok * tailTurns * crPrice) / 1e6;
      }
    }
  }

  const d = Number(directUsd.toFixed(4));
  const r = Number(reuseUsd.toFixed(4));
  return {
    directSavedUsd: d,
    reuseSavedUsd: r,
    savedTotalUsd: Number((d + r).toFixed(4)),
    hasFallback,
    remotePending
  };
}
