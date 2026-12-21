import { clipUtf8 } from "../core/security.mjs";

export const DEFAULT_BATCH_MAX_CHARS = 8800;
// maxChars is the legacy wire name. Budgets apply to UTF-8 bytes, including headers.
export const AUTO_BATCH_MAX_BYTES = 10000;
export const HARD_BATCH_MAX_CHARS = 16000;
export const PER_EXTRA_ITEM_CHARS = 1600;
export const READ_SLICES_DEFAULT_SINGLE = 9800;
export const READ_SLICES_PER_EXTRA = 2400;
export const MAX_FILE_SAVINGS_BASELINE = 46080;
export const MAX_CMD_SAVINGS_BASELINE = 65536;

export function resolveBatchMaxChars(
  requested,
  itemCount = 1,
  {
    defaultSingle = DEFAULT_BATCH_MAX_CHARS,
    perExtra = PER_EXTRA_ITEM_CHARS,
    hardMax = HARD_BATCH_MAX_CHARS,
    minChars = 512
  } = {}
) {
  const n = Math.max(1, Math.floor(Number(itemCount) || 1));
  const autoDefault = Math.min(AUTO_BATCH_MAX_BYTES, hardMax, defaultSingle + Math.max(0, n - 1) * perExtra);
  const hasReq = requested !== undefined && requested !== null && requested !== "";
  const parsed = hasReq ? Number(requested) : NaN;
  const eff = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : autoDefault;
  return Math.min(hardMax, Math.max(minChars, eff));
}

/**
 * Water-filling fair budget allocator for multi-section MCP outputs.
 * Short sections take only what they need; unused bytes redistribute to larger
 * sections so no leading item can starve trailing items in the same batch.
 */
export function allocateSectionBudgets(sections, totalMaxBytes, { separatorBytes = 2, reserveBytes = 0 } = {}) {
  const count = Array.isArray(sections) ? sections.length : 0;
  if (count === 0) return [];
  const sepTotal = Math.max(0, count - 1) * Math.max(0, separatorBytes);
  const headerTotal = sections.reduce((sum, s) => sum + Math.max(0, Number(s?.headerBytes || 0)), 0);
  let remaining = Math.max(0, Math.floor(Number(totalMaxBytes || 0)) - sepTotal - headerTotal - Math.max(0, reserveBytes));

  const budgets = new Array(count).fill(0);
  let active = sections
    .map((s, idx) => ({ idx, need: Math.max(0, Number(s?.bodyBytes || 0)) }))
    .filter((item) => item.need > 0);

  while (active.length > 0 && remaining > 0) {
    const fair = Math.floor(remaining / active.length);
    if (fair <= 0) {
      for (let i = 0; i < active.length && remaining > 0; i++) {
        if (active[i].need > budgets[active[i].idx]) {
          budgets[active[i].idx] += 1;
          remaining -= 1;
        }
      }
      break;
    }
    const nextActive = [];
    let settledAny = false;
    for (const item of active) {
      if (item.need <= fair) {
        budgets[item.idx] = item.need;
        remaining -= item.need;
        settledAny = true;
      } else {
        nextActive.push(item);
      }
    }
    if (!settledAny) {
      const base = Math.floor(remaining / nextActive.length);
      let rem = remaining - base * nextActive.length;
      for (const item of nextActive) {
        const grant = base + (rem > 0 ? 1 : 0);
        if (rem > 0) rem -= 1;
        budgets[item.idx] = Math.min(item.need, grant);
      }
      break;
    }
    active = nextActive;
  }

  return budgets;
}

export function clipSectionText(body, budget, suffix = "\n...[truncated by agy-pulse]") {
  const text = String(body || "");
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= budget) return { text, truncated: false };
  if (budget <= 0) return { text: "", truncated: bytes > 0 };
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (budget <= suffixBytes) {
    return { text: clipUtf8(text, budget, ""), truncated: true };
  }
  return { text: clipUtf8(text, budget, suffix), truncated: true };
}
