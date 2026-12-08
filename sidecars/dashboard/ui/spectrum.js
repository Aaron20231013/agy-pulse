(function () {
  const SLOTS = 20;

  function appendAxisTick(axis, text, colStart, alignClass, colSpan = 1) {
    const cell = document.createElement("span");
    cell.className = `spec-tick ${alignClass}`;
    cell.style.gridColumn = colSpan > 1 ? `${colStart} / span ${colSpan}` : String(colStart);
    const label = document.createElement("span");
    label.textContent = text;
    cell.appendChild(label);
    axis.appendChild(cell);
  }

  function createEmptySlotButton() {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "spec-col empty";
    btn.disabled = true;
    btn.setAttribute("aria-hidden", "true");
    btn.tabIndex = -1;
    const bar = document.createElement("span");
    bar.className = "spec-bar placeholder";
    btn.appendChild(bar);
    return btn;
  }

  function createSpectrumRenderer({ container, axis, stepEl, rateEl, causeEl, getDict, getLocale }) {
    const { fmtTok, fmtTurnTime, fmtFullDateTime, setTone } = window.__AGY_PULSE_FMT;
    let selectedStepIndex = null;
    let lastRenderedConvId = "";
    let lastRenderedLatestStep = null;
    let lastSpectrumKey = "";

    function renderTurnReadout(turn, idx, total) {
      const dict = getDict();
      if (!turn) {
        stepEl.textContent = dict.noTurns;
        stepEl.title = "";
        rateEl.textContent = "--";
        setTone(rateEl, "");
        causeEl.textContent = dict.noTurnsHint;
        return;
      }
      const isLatest = idx === total - 1;
      const timeText = fmtTurnTime(turn.tsMs);
      stepEl.textContent = timeText ? `${dict.stepLabel(turn.stepIndex, isLatest)} · ${timeText}` : dict.stepLabel(turn.stepIndex, isLatest);
      stepEl.title = fmtFullDateTime(turn.tsMs);
      const pct = Math.round((turn.hitRate || 0) * 100);
      rateEl.textContent = dict.hitFmt(pct);
      const isColdStart = Boolean(turn.isColdStart);
      const reusePct = Math.round(((turn.prefixReuseRate ?? turn.hitRate) || 0) * 100);
      setTone(rateEl, isColdStart || turn.isBust ? "muted" : reusePct < 85 && pct < 75 ? "amber" : "jade");

      const parts = [];
      if (turn.gapSec > 0) parts.push(dict.gapFmt(turn.gapSec));
      if (isColdStart) {
        parts.push(turn.afterCompaction ? dict.compactColdStart : dict.coldStart);
      } else if (turn.isBust) {
        parts.push(dict.causes[turn.bustCause] || dict.cacheMiss);
      } else {
        parts.push(dict.warmReuse);
      }
      parts.push(dict.hitNewFmt(fmtTok(turn.cachedTokens), fmtTok(turn.uncachedTokens)));
      if (turn.model) parts.push(turn.model);
      if (turn.toolSummary) parts.push(turn.toolSummary);
      causeEl.textContent = parts.join(" · ");
    }

    function render(turns, convId = lastRenderedConvId) {
      const dict = getDict();
      const loc = getLocale();
      const list = Array.isArray(turns) ? turns.slice(-SLOTS) : [];

      if (list.length === 0) {
        const emptyKey = `empty|${loc}|${convId || ""}`;
        if (emptyKey === lastSpectrumKey) return;
        lastSpectrumKey = emptyKey;
        container.textContent = "";
        selectedStepIndex = null;
        lastRenderedConvId = convId || "";
        lastRenderedLatestStep = null;
        for (let i = 0; i < SLOTS; i++) {
          container.appendChild(createEmptySlotButton());
        }
        axis.textContent = "";
        appendAxisTick(axis, dict.axisOlder, 1, "tick-left");
        appendAxisTick(axis, dict.axisMid, 10, "tick-center", 2);
        appendAxisTick(axis, dict.axisLatest, SLOTS, "tick-right");
        renderTurnReadout(null, 0, 0);
        return;
      }

      const newestStep = list[list.length - 1].stepIndex;
      if ((convId && convId !== lastRenderedConvId) || (lastRenderedLatestStep !== null && newestStep !== lastRenderedLatestStep)) {
        selectedStepIndex = null;
      }
      lastRenderedConvId = convId || "";
      lastRenderedLatestStep = newestStep;

      const effectiveStep =
        selectedStepIndex !== null && list.some((tItem) => tItem.stepIndex === selectedStepIndex)
          ? selectedStepIndex
          : newestStep;

      const specKey =
        `${loc}|${convId || ""}|${effectiveStep}|` +
        list
          .map(
            (x) =>
              `${x.stepIndex}:${x.tsMs || 0}:${Math.round((x.hitRate || 0) * 100)}:${Math.round(((x.prefixReuseRate ?? x.hitRate) || 0) * 100)}:${x.isBust ? 1 : 0}:${x.bustCause || ""}:${x.isColdStart ? 1 : 0}:${x.afterCompaction ? 1 : 0}:${x.cachedTokens || 0}:${x.uncachedTokens || 0}:${x.gapSec || 0}:${x.model || ""}:${x.toolSummary || ""}`
          )
          .join(",");
      if (specKey === lastSpectrumKey) return;
      lastSpectrumKey = specKey;
      container.textContent = "";

      const padCount = Math.max(0, SLOTS - list.length);
      for (let p = 0; p < padCount; p++) {
        container.appendChild(createEmptySlotButton());
      }

      let activeIdx = list.length - 1;
      list.forEach((turn, idx) => {
        const pct = Math.round((turn.hitRate || 0) * 100);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = turn.afterCompaction ? "spec-col after-compact" : "spec-col";
        btn.setAttribute("role", "option");
        const isSelected = turn.stepIndex === effectiveStep;
        btn.setAttribute("aria-selected", isSelected ? "true" : "false");
        if (isSelected) {
          btn.classList.add("selected");
          activeIdx = idx;
        }
        const titleText = dict.barTitle(turn.stepIndex, pct, Boolean(turn.afterCompaction), fmtTurnTime(turn.tsMs));
        btn.title = titleText;
        btn.setAttribute("aria-label", titleText);
        const bar = document.createElement("span");
        bar.className = "spec-bar";
        const reusePct = Math.round(((turn.prefixReuseRate ?? turn.hitRate) || 0) * 100);
        if (turn.isColdStart) bar.classList.add("coldstart");
        else if (turn.isBust) bar.classList.add("cold");
        else if (reusePct < 85 && pct < 75) bar.classList.add("warn");
        bar.style.height = `${Math.max(turn.isColdStart ? 18 : 12, Math.min(100, pct))}%`;
        btn.appendChild(bar);
        btn.addEventListener("click", () => {
          selectedStepIndex = turn.stepIndex === newestStep || selectedStepIndex === turn.stepIndex ? null : turn.stepIndex;
          render(list, lastRenderedConvId);
        });
        container.appendChild(btn);
      });

      axis.textContent = "";
      const firstSlot = padCount;
      const lastSlot = SLOTS - 1;
      const first = list[0];
      const last = list[list.length - 1];
      if (lastSlot - firstSlot >= 5) {
        appendAxisTick(axis, `#${first.stepIndex}`, firstSlot + 1, "tick-left");
      }
      if (list.length >= 10) {
        const midIdx = Math.floor((list.length - 1) / 2);
        const midSlot = padCount + midIdx;
        if (midSlot - firstSlot >= 4 && lastSlot - midSlot >= 4) {
          appendAxisTick(axis, `#${list[midIdx].stepIndex}`, midSlot + 1, "tick-center");
        }
      }
      appendAxisTick(axis, `#${last.stepIndex}`, lastSlot + 1, "tick-right");

      renderTurnReadout(list[activeIdx], activeIdx, list.length);
    }

    return { render };
  }

  window.__AGY_PULSE_SPECTRUM = { createSpectrumRenderer };
})();
