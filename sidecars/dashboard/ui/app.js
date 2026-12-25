(function () {
  const I18N = window.__AGY_PULSE_I18N;
  const { fmtTok, fmtUsd, fmtSec, setTone } = window.__AGY_PULSE_FMT;
  const { createSpectrumRenderer } = window.__AGY_PULSE_SPECTRUM;

  const $id = (id) => document.getElementById(id);
  const dom = {
    shell: $id("pulse-shell"),
    toolbar: $id("pop-toolbar"),
    tbGroupSession: $id("tb-group-session"),
    tbGroupPrefs: $id("tb-group-prefs"),
    tbGroupLang: $id("tb-group-lang"),
    secMetrics: $id("sec-metrics"),
    secCost: $id("sec-cost"),
    secInspector: $id("sec-inspector"),
    spectrum: $id("spectrum"),
    specAxis: $id("spec-axis"),
    inspStep: $id("insp-step"),
    inspRate: $id("insp-rate"),
    inspCause: $id("insp-cause"),
    inspSummary: $id("insp-summary"),
    secDetails: $id("sec-details"),
    lblCtx: $id("lbl-ctx"),
    lblHit: $id("lbl-hit"),
    lblCostSpent: $id("lbl-cost-spent"),
    lblCostSaved: $id("lbl-cost-saved"),
    lblSpectrum: $id("lbl-spectrum"),
    tabBloatLabel: $id("tab-bloat-label"),
    tabSavingsLabel: $id("tab-savings-label"),
    lblSubagents: $id("lbl-subagents"),
    lblSavSession: $id("lbl-sav-session"),
    lblSavLifetime: $id("lbl-sav-lifetime"),
    btnIsland: $id("btn-island"),
    btnTheme: $id("btn-theme"),
    btnLangEn: $id("btn-lang-en"),
    btnLangZh: $id("btn-lang-zh"),
    dot: $id("pop-dot"),
    version: $id("pop-version"),
    model: $id("pop-model"),
    conv: $id("pop-conv"),
    ctx: $id("pop-ctx"),
    ctxBar: $id("pop-ctx-bar"),
    ctxSub: $id("pop-ctx-sub"),
    hit: $id("pop-hit"),
    ttlBar: $id("pop-ttl-bar"),
    ttl: $id("pop-ttl"),
    costSpent: $id("pop-cost-spent"),
    costSpentSub: $id("pop-cost-spent-sub"),
    costSaved: $id("pop-cost-saved"),
    costSavedSub: $id("pop-cost-saved-sub"),
    compStrip: $id("comp-strip"),
    compLegend: $id("comp-legend"),
    bloatList: $id("bloat-list"),
    subagentWrap: $id("subagent-wrap"),
    subagentList: $id("subagent-list"),
    panelBloat: $id("panel-bloat"),
    panelSavings: $id("panel-savings"),
    savSessionUsd: $id("sav-session-usd"),
    savSessionSub: $id("sav-session-sub"),
    savLifetimeTok: $id("sav-lifetime-tok"),
    savLifetimeSub: $id("sav-lifetime-sub"),
    savingsList: $id("savings-list"),
    footMeta: $id("foot-meta"),
    footIslandStatus: $id("foot-island-status"),
    updPopover: $id("update-popover"),
    updTitle: $id("upd-title"),
    btnUpdClose: $id("btn-upd-close"),
    updMeta: $id("upd-meta"),
    updStatus: $id("upd-status"),
    updNotes: $id("upd-notes"),
    btnUpdCheck: $id("btn-upd-check"),
    btnUpdApply: $id("btn-upd-apply"),
    updReleaseLink: $id("upd-release-link"),
    btnUpdCopy: $id("btn-upd-copy")
  };

  let latestStatus = null;
  let updateBusy = "";
  let updateMessage = "";
  let updateMessageTone = "";
  let copyFeedbackTimer = null;
  let activeTab = "bloat";
  let currentLocale = /^zh/i.test(navigator.language || "") ? "zh" : "en";
  let appliedLocale = "";
  let appliedThemeKey = "";
  let lastCompKey = "";
  let lastBloatKey = "";
  let lastSubagentKey = "";
  let lastSavingsKey = "";
  let lastTabTitle = "";

  function isPanelLayoutVisible() {
    if (document.visibilityState !== "visible") return false;
    const root = document.documentElement;
    if (!root) return true;
    const rect = root.getBoundingClientRect ? root.getBoundingClientRect() : null;
    if (rect && (rect.width <= 0 || rect.height <= 0)) return false;
    if (typeof getComputedStyle === "function") {
      const style = getComputedStyle(root);
      if (style && (style.visibility === "hidden" || style.display === "none")) return false;
    }
    return true;
  }

  let wasPanelLayoutVisible = isPanelLayoutVisible();
  let panelSignalAtMs = wasPanelLayoutVisible ? Date.now() : 0;

  function markPanelActive() {
    if (isPanelLayoutVisible()) {
      panelSignalAtMs = Date.now();
    }
  }

  function t() {
    return I18N[currentLocale] || I18N.en;
  }

  const spectrum = createSpectrumRenderer({
    container: dom.spectrum,
    axis: dom.specAxis,
    stepEl: dom.inspStep,
    rateEl: dom.inspRate,
    causeEl: dom.inspCause,
    getDict: t,
    getLocale: () => currentLocale
  });

  const API_TIMEOUT_MS = 8000;
  const POLL_VISIBLE_MS = 2000;
  const POLL_HIDDEN_PROBE_MS = 1000;

  function apiFetch(url, options = {}) {
    let controller = null;
    let timeoutId = null;
    const reqOptions = { ...options };
    const timeoutMs = Number(reqOptions.timeoutMs || API_TIMEOUT_MS);
    delete reqOptions.timeoutMs;
    if (!reqOptions.signal && typeof AbortController === "function") {
      controller = new AbortController();
      reqOptions.signal = controller.signal;
      timeoutId = setTimeout(() => {
        try {
          controller.abort();
        } catch {}
      }, timeoutMs);
    }
    const clear = () => {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    };
    const promise =
      window.sidecar && typeof window.sidecar.fetch === "function"
        ? window.sidecar.fetch(url, reqOptions)
        : fetch(url, {
            ...reqOptions,
            headers: { "Content-Type": "application/json", ...(reqOptions.headers || {}) }
          });
    return Promise.resolve(promise).finally(clear);
  }

  function applyLocaleStatic(loc) {
    const next = loc === "zh" ? "zh" : "en";
    currentLocale = next;
    if (next === appliedLocale) return;
    appliedLocale = next;
    const dict = t();
    document.documentElement.lang = dict.htmlLang;

    dom.shell.setAttribute("aria-label", dict.shellAria);
    dom.toolbar.setAttribute("aria-label", dict.toolbarAria);
    dom.tbGroupSession.setAttribute("aria-label", dict.groupSessionAria);
    dom.tbGroupPrefs.setAttribute("aria-label", dict.groupPrefsAria);
    dom.tbGroupLang.setAttribute("aria-label", dict.groupLangAria);
    dom.secMetrics.setAttribute("aria-label", dict.metricsAria);
    dom.secCost.setAttribute("aria-label", dict.costAria);
    dom.secInspector.setAttribute("aria-label", dict.inspectorAria);
    dom.spectrum.setAttribute("aria-label", dict.spectrumAria);
    dom.secDetails.setAttribute("aria-label", dict.detailsAria);

    dom.lblCtx.textContent = dict.ctxLabel;
    dom.lblHit.textContent = dict.hitLabel;
    dom.lblCostSpent.textContent = dict.costSpentLabel;
    dom.lblCostSaved.textContent = dict.costSavedLabel;
    dom.lblSpectrum.textContent = dict.spectrumTitle;
    dom.tabBloatLabel.textContent = dict.tabBloat;
    dom.lblSubagents.textContent = dict.subagents;
    dom.lblSavSession.textContent = dict.savSessionLabel;
    dom.lblSavLifetime.textContent = dict.savLifetimeLabel;
    dom.btnTheme.title = dict.themeTitle;
    if (dom.updTitle) dom.updTitle.textContent = dict.updTitle;
    if (dom.btnUpdClose) dom.btnUpdClose.setAttribute("aria-label", dict.updCloseAria);
    if (dom.updReleaseLink) dom.updReleaseLink.textContent = dict.updReleaseNotes;
    if (dom.btnUpdCopy && !copyFeedbackTimer) dom.btnUpdCopy.textContent = dict.updCopyCli;

    dom.btnLangEn.setAttribute("aria-pressed", currentLocale === "en" ? "true" : "false");
    dom.btnLangZh.setAttribute("aria-pressed", currentLocale === "zh" ? "true" : "false");
  }

  function applyTheme(mode) {
    const resolved =
      mode === "auto"
        ? window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches
          ? "light"
          : "dark"
        : mode === "light"
          ? "light"
          : "dark";
    const key = `${resolved}|${currentLocale}`;
    if (key === appliedThemeKey) return;
    appliedThemeKey = key;
    document.documentElement.setAttribute("data-theme", resolved);
    if (dom.btnTheme) {
      dom.btnTheme.textContent = resolved === "light" ? t().themeLight : t().themeDark;
      dom.btnTheme.setAttribute("aria-pressed", resolved === "light" ? "true" : "false");
    }
  }

  function renderComposition(comp) {
    const key = `${currentLocale}|${comp?.file || 0}|${comp?.terminal || 0}|${comp?.search || 0}|${comp?.dialogue || 0}|${comp?.other || 0}`;
    if (key === lastCompKey) return;
    lastCompKey = key;
    const dict = t();
    dom.compStrip.textContent = "";
    dom.compLegend.textContent = "";
    const items = [
      { key: "file", label: dict.comp.file, color: "var(--sky)" },
      { key: "terminal", label: dict.comp.terminal, color: "var(--amber)" },
      { key: "search", label: dict.comp.search, color: "var(--jade)" },
      { key: "dialogue", label: dict.comp.dialogue, color: "var(--violet)" },
      { key: "other", label: dict.comp.other, color: "var(--slate)" }
    ];
    for (const it of items) {
      const pct = Number(comp?.[it.key] || 0);
      if (pct > 0) {
        const seg = document.createElement("div");
        seg.style.width = `${pct}%`;
        seg.style.background = it.color;
        dom.compStrip.appendChild(seg);
      }
      const sp = document.createElement("span");
      const dot = document.createElement("i");
      dot.className = "comp-dot";
      dot.style.background = it.color;
      sp.appendChild(dot);
      sp.appendChild(document.createTextNode(`${it.label} ${pct}%`));
      dom.compLegend.appendChild(sp);
    }
  }

  function renderRowList(el, rows, emptyText) {
    el.textContent = "";
    if (!rows || rows.length === 0) {
      const r = document.createElement("div");
      r.className = "tbl-row";
      const s = document.createElement("span");
      s.className = "tbl-label";
      s.textContent = emptyText;
      r.appendChild(s);
      el.appendChild(r);
      return;
    }
    for (const item of rows) {
      const r = document.createElement("div");
      r.className = "tbl-row";
      const l = document.createElement("span");
      l.className = "tbl-label mono";
      l.textContent = item.label;
      l.title = item.label;
      const v = document.createElement("span");
      v.className = `tbl-val mono ${item.tone || ""}`;
      v.textContent = item.value;
      r.appendChild(l);
      r.appendChild(v);
      el.appendChild(r);
    }
  }

  function rowsSignature(rows, emptyText) {
    if (!rows || rows.length === 0) return `empty|${emptyText}`;
    return rows.map((r) => `${r.label}\t${r.value}\t${r.tone || ""}`).join("\n");
  }

  function resolveFallbackHitTone(st) {
    if (!st.turnCount) return "";
    const hasSample = st.hasCacheSample !== undefined ? Boolean(st.hasCacheSample) : st.turnCount > 0;
    if (!hasSample) return "muted";
    const eff = Math.max(Number(st.weightedHitRate || 0), Number(st.weightedPrefixReuseRate || 0));
    return eff >= 0.85 ? "jade" : eff >= 0.7 ? "amber" : "muted";
  }

  function resolveFallbackDotTone(st, isCold) {
    if (st.watermark === "critical") return "critical";
    if (st.watermark === "warn") return "warn";
    if (isCold) return "muted";
    return st.ttlStatus === "expiring" ? "warn" : "";
  }

  function renderStatus(st) {
    if (!st) return;
    latestStatus = st;
    applyLocaleStatic(st.locale === "en" || st.locale === "zh" ? st.locale : currentLocale);
    const dict = t();
    applyTheme(st.themeMode || "dark");

    const isCold = st.turnCount <= 0 || st.ttlStatus === "expired" || st.ttlStatus === "cold";
    const dotTone = typeof st.dotTone === "string" ? st.dotTone : resolveFallbackDotTone(st, isCold);
    setTone(dom.dot, dotTone);

    if (dom.version && st.versionLabel) {
      dom.version.textContent = st.versionLabel;
      const upd = st.update || {};
      dom.version.classList.toggle("has-update", Boolean(upd.hasUpdate && !upd.pendingRestart));
      dom.version.classList.toggle("pending-restart", Boolean(upd.pendingRestart));
      dom.version.title = upd.pendingRestart
        ? dict.updBtnRestartTitle(upd.installedLabel || upd.latestLabel || st.versionLabel)
        : upd.hasUpdate
          ? dict.updBtnAvailTitle(st.versionLabel, upd.latestLabel || upd.latestVersion)
          : dict.updBtnTitle(st.version ? `${st.versionLabel} (${st.version})` : st.versionLabel);
    }
    renderUpdatePopover(st);

    const modelText = st.model && st.model !== "waiting" && st.model !== "unknown" ? st.model : dict.waitingModel;
    dom.model.textContent = modelText;
    const isFork = Boolean(st.forkedFromConversationId);
    const taggedTitle = st.title ? (isFork ? `[fork] ${st.title}` : st.title) : "";
    const convTitle =
      st.workspaceName && taggedTitle
        ? `${st.workspaceName} · ${taggedTitle}`
        : taggedTitle || (isFork && st.workspaceName ? `${st.workspaceName} · [fork]` : st.workspaceName) || dict.waitingSession;
    dom.conv.textContent = convTitle;
    dom.conv.title = convTitle;

    dom.btnIsland.textContent = dict.islandLabel;
    dom.btnIsland.setAttribute("aria-pressed", st.island?.running ? "true" : "false");
    const supported = Boolean(st.island?.supported);
    dom.btnIsland.setAttribute("aria-disabled", supported ? "false" : "true");
    dom.btnIsland.title = supported ? dict.islandTitle : dict.islandUnsupportedTitle;

    // Context cell
    dom.ctx.textContent = fmtTok(st.currentContextTokens);
    dom.ctxBar.style.width = `${Math.min(100, Math.max(0, Number(st.usagePct || 0)))}%`;
    setTone(dom.ctxBar, st.watermark === "critical" ? "critical" : st.watermark === "warn" ? "warn" : "");
    const wmLabel =
      st.watermark === "critical" ? dict.wmCritical : st.watermark === "warn" ? dict.wmWarn : dict.wmNormal;
    const winLabel = fmtTok(st.modelProfile?.windowTokens || 512000);
    const estMark = st.windowEstimated ? "~" : "";
    const pctVal = Math.round(Number(st.usagePct || 0));
    const winExceeded = Boolean(st.windowExceeded || Number(st.usagePct || 0) > 100);
    const pctMark = winExceeded && st.windowEstimated ? "~" : "";
    const ctxStatus = winExceeded && st.windowEstimated ? dict.wmUncalibrated : wmLabel;
    dom.ctxSub.textContent = `${pctMark}${pctVal}% / ${estMark}${winLabel} ${ctxStatus}`;

    // Cache hit + TTL cell
    const showHit = st.turnCount > 0 && st.hasCacheSample !== false;
    const hitPct = showHit ? `${(Number(st.weightedHitRate || 0) * 100).toFixed(1)}%` : "--";
    dom.hit.textContent = hitPct;
    const hitTone = !showHit ? "" : typeof st.hitTone === "string" && st.hitTone ? st.hitTone : resolveFallbackHitTone(st);
    setTone(dom.hit, hitTone);

    const ttlPct = st.cacheTtlSec > 0 ? Math.min(100, Math.round((Number(st.ttlRemainingSec || 0) / st.cacheTtlSec) * 100)) : 0;
    dom.ttlBar.style.width = `${ttlPct}%`;
    setTone(dom.ttlBar, isCold ? "muted" : st.ttlStatus === "expiring" ? "warn" : "");

    const ttlPrefix =
      st.ttlStatus === "warm"
        ? dict.ttlWarm
        : st.ttlStatus === "expiring"
          ? dict.ttlExpiring
          : st.ttlStatus === "expired"
            ? dict.ttlExpired
            : dict.ttlIdle;
    const ttlSrc = st.ttlSource === "config" ? dict.ttlCfg : dict.ttlAuto;
    dom.ttl.textContent =
      st.turnCount <= 0
        ? dict.ttlIdleFmt(ttlSrc)
        : st.ttlStatus === "expired" && Number(st.ttlRemainingSec || 0) <= 0
          ? `${dict.ttlExpired} · ${ttlSrc}`
          : `${ttlPrefix} ${fmtSec(st.ttlRemainingSec, dict.expired)} · ${ttlSrc}`;

    // Cost strip
    const cost = st.cost || {};
    const spentUsd = Number(cost.spentUsd || 0);
    const subSpentUsd = Number(cost.subagentSpentUsd || 0);
    const inheritedSpentUsd = Number(cost.inheritedSpentUsd || 0);
    const savedTotalUsd = Number(cost.savedTotalUsd || 0);
    const directSavedUsd = Number(cost.directSavedUsd || 0);
    const reuseSavedUsd = Number(cost.reuseSavedUsd || 0);
    const sessTok = Number(st.savings?.session?.estSavedTokens || 0);
    const lifeTok = Number(st.savings?.lifetime?.estSavedTokens || 0);

    dom.costSpent.textContent = `≈ ${fmtUsd(spentUsd)}`;
    dom.costSpentSub.textContent = cost.remoteFetchPending
      ? dict.costSubFetching
      : inheritedSpentUsd > 0 && subSpentUsd > 0
        ? dict.costSubForkWithSub(fmtUsd(subSpentUsd), fmtUsd(inheritedSpentUsd))
        : inheritedSpentUsd > 0
          ? dict.costSubFork(fmtUsd(inheritedSpentUsd))
          : subSpentUsd > 0
            ? dict.costSubWithSub(fmtUsd(subSpentUsd))
            : dict.costSubSession;

    dom.costSaved.textContent = `≈ ${fmtUsd(savedTotalUsd)}`;
    dom.costSavedSub.textContent =
      sessTok > 0 ? dict.costSavedTok(fmtTok(sessTok), reuseSavedUsd > 0) : dict.costSavedEmpty;

    // Spectrum
    dom.inspSummary.textContent = dict.bustSummary(st.bustCount || 0);
    spectrum.render(st.recentTurns || [], st.conversationId || "");

    // Composition & Top 3 Bloat
    renderComposition(st.contextComposition);
    const bloatRows = (st.topContextDeltas || []).map((d) => ({
      label: d.label,
      value: `+${fmtTok(d.deltaTokens)}`,
      tone: d.deltaTokens >= 15000 ? "amber" : ""
    }));
    const bloatKey = rowsSignature(bloatRows, dict.emptyBloat);
    if (bloatKey !== lastBloatKey) {
      lastBloatKey = bloatKey;
      renderRowList(dom.bloatList, bloatRows, dict.emptyBloat);
    }

    // Subagents
    const subs = Array.isArray(st.subagentBreakdown) ? st.subagentBreakdown : [];
    const subRows = subs.map((s) => ({
      label: s.title,
      value: Number(s.spentUsd || 0) > 0 ? `${fmtTok(s.latestContextTokens)} · ${fmtUsd(s.spentUsd)}` : fmtTok(s.latestContextTokens),
      tone: ""
    }));
    const subKey = subs.length > 0 ? rowsSignature(subRows, "") : "none";
    if (subKey !== lastSubagentKey) {
      lastSubagentKey = subKey;
      if (subs.length > 0) {
        dom.subagentWrap.classList.remove("hidden");
        renderRowList(dom.subagentList, subRows, "");
      } else {
        dom.subagentWrap.classList.add("hidden");
      }
    }

    // Savings
    dom.tabSavingsLabel.textContent =
      savedTotalUsd > 0 ? dict.tabSavingsUsd(fmtUsd(savedTotalUsd)) : dict.tabSavingsTok(fmtTok(sessTok));
    dom.savSessionUsd.textContent = `≈ ${fmtUsd(savedTotalUsd)}`;
    dom.savSessionSub.textContent = dict.savSessionSplit(fmtUsd(directSavedUsd), fmtUsd(reuseSavedUsd));
    dom.savLifetimeTok.textContent = `${fmtTok(lifeTok)} tok`;
    dom.savLifetimeSub.textContent = dict.savLifetimeSub(fmtTok(sessTok));

    const byKind = st.savings?.session?.byKind || {};
    const savRows = Object.entries(byKind)
      .sort((a, b) => (b[1]?.savedBytes || 0) - (a[1]?.savedBytes || 0))
      .map(([k, v]) => ({
        label: `${dict.kinds[k] || k} ×${v.count || 0}`,
        value: `-${fmtTok(v.estSavedTokens || 0)}`,
        tone: "jade"
      }));
    const savKey = rowsSignature(savRows, dict.emptySavings);
    if (savKey !== lastSavingsKey) {
      lastSavingsKey = savKey;
      renderRowList(dom.savingsList, savRows, dict.emptySavings);
    }

    // Footer & Host Tab Title
    dom.footMeta.textContent = dict.footMeta(st.turnCount || 0, st.compactionCount || 0);
    dom.footIslandStatus.textContent = st.island?.running
      ? dict.islandRunning
      : st.island?.supported
        ? dict.islandStopped
        : dict.islandUnsupported;

    if (window.sidecar?.ui?.setTabTitle && !st.empty) {
      const pctMark = st.windowExceeded && st.windowEstimated ? "~" : "";
      const nextTitle = `Pulse ${pctMark}${Math.round(st.usagePct || 0)}%`;
      if (nextTitle !== lastTabTitle) {
        lastTabTitle = nextTitle;
        window.sidecar.ui.setTabTitle(nextTitle);
      }
    }
  }

  function renderUpdatePopover(st) {
    if (!dom.updPopover) return;
    const dict = t();
    const upd = st?.update || {};
    const curLabel = upd.currentLabel || st?.versionLabel || "";
    const latestLabel = upd.latestLabel || "";
    if (dom.updMeta) {
      dom.updMeta.textContent = dict.updMetaPair(curLabel, latestLabel);
    }
    if (dom.updReleaseLink && upd.releaseUrl) {
      dom.updReleaseLink.setAttribute("href", upd.releaseUrl);
    }
    if (dom.updNotes) {
      const notes = String(upd.notes || "").trim();
      dom.updNotes.textContent = notes;
      dom.updNotes.classList.toggle("hidden", !notes);
    }
    const busy = updateBusy || (upd.updating ? "apply" : upd.checking ? "check" : "");
    if (dom.btnUpdCheck) {
      dom.btnUpdCheck.textContent = busy === "check" ? dict.updChecking : dict.updCheck;
      dom.btnUpdCheck.setAttribute("aria-disabled", busy ? "true" : "false");
    }
    if (dom.btnUpdApply) {
      const canApply = Boolean(upd.hasUpdate && !upd.pendingRestart);
      dom.btnUpdApply.classList.toggle("hidden", !canApply);
      dom.btnUpdApply.textContent = busy === "apply" ? dict.updApplying : dict.updApply(latestLabel || upd.latestVersion || "");
      dom.btnUpdApply.setAttribute("aria-disabled", busy || !canApply ? "true" : "false");
    }
    if (dom.updStatus) {
      let msg = updateMessage;
      let tone = updateMessageTone;
      if (!msg) {
        if (upd.pendingRestart) {
          msg = dict.updRestart(upd.installedLabel || latestLabel);
          tone = "amber";
        } else if (upd.hasUpdate) {
          msg = dict.updAvailable(latestLabel || upd.latestVersion);
          tone = "jade";
        } else if (upd.lastError) {
          msg = dict.updFailed(upd.lastError);
          tone = "amber";
        } else if (upd.checkedAtMs > 0) {
          msg = dict.updUpToDate;
          tone = "";
        } else {
          msg = dict.updIdle;
          tone = "";
        }
      }
      dom.updStatus.textContent = msg;
      setTone(dom.updStatus, tone);
    }
  }

  async function postUpdate(action) {
    if (updateBusy) return;
    updateBusy = action;
    updateMessage = "";
    updateMessageTone = "";
    if (latestStatus) renderUpdatePopover(latestStatus);
    try {
      const res = await apiFetch("/api/update", {
        method: "POST",
        timeoutMs: action === "apply" ? 40000 : 12000,
        body: JSON.stringify({
          action,
          conversationId: window.sidecar?.conversationId || "",
          focused: document.hasFocus(),
          visible: isPanelLayoutVisible(),
          signalAtMs: panelSignalAtMs,
          includeRecent: false
        })
      });
      const data = res.ok ? await res.json() : { ok: false, error: `http_${res.status}` };
      if (!data.ok) {
        updateMessage = t().updFailed(data.error || "request_failed");
        updateMessageTone = "amber";
      } else if (data.updated) {
        updateMessage = t().updRestart(data.toVersionLabel || data.toVersion || "");
        updateMessageTone = "amber";
      }
      if (data?.status) renderStatus(data.status);
    } catch (err) {
      updateMessage = t().updFailed(err?.message || "request_failed");
      updateMessageTone = "amber";
    } finally {
      updateBusy = "";
      if (latestStatus) renderUpdatePopover(latestStatus);
    }
  }

  async function postIsland(payload) {
    try {
      const visible = isPanelLayoutVisible();
      if (visible) markPanelActive();
      const res = await apiFetch("/api/island", {
        method: "POST",
        body: JSON.stringify({
          conversationId: window.sidecar?.conversationId || "",
          focused: document.hasFocus(),
          visible,
          signalAtMs: panelSignalAtMs,
          includeRecent: false,
          ...payload
        })
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.status) renderStatus(data.status);
      }
    } catch {}
  }

  let polling = false;
  let pollTimer = null;
  let hiddenProbeTimer = null;

  function stopPollTimer() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function stopHiddenProbe() {
    if (hiddenProbeTimer) {
      clearInterval(hiddenProbeTimer);
      hiddenProbeTimer = null;
    }
  }

  function startHiddenProbe() {
    if (hiddenProbeTimer) return;
    hiddenProbeTimer = setInterval(handleLayoutVisibilityChange, POLL_HIDDEN_PROBE_MS);
  }

  function scheduleNextPoll() {
    stopPollTimer();
    const visible = isPanelLayoutVisible();
    wasPanelLayoutVisible = visible;
    if (!visible) {
      startHiddenProbe();
      return;
    }
    stopHiddenProbe();
    pollTimer = setTimeout(poll, POLL_VISIBLE_MS);
  }

  async function poll() {
    if (polling) return;
    stopPollTimer();
    const visible = isPanelLayoutVisible();
    wasPanelLayoutVisible = visible;
    if (!visible) {
      startHiddenProbe();
      return;
    }
    stopHiddenProbe();
    polling = true;
    try {
      const res = await apiFetch("/api/status", {
        method: "POST",
        body: JSON.stringify({
          conversationId: window.sidecar?.conversationId || "",
          focused: document.hasFocus(),
          visible,
          signalAtMs: panelSignalAtMs,
          includeRecent: false
        })
      });
      if (res.ok) {
        renderStatus(await res.json());
      }
    } catch {
    } finally {
      polling = false;
      scheduleNextPoll();
    }
  }

  // Roving tabindex fallback for role="toolbar" when native focusgroup is unsupported
  (function initToolbarKeyboard() {
    const bar = dom.toolbar;
    if (!bar || "focusGroup" in HTMLElement.prototype) return;
    const items = Array.from(bar.querySelectorAll("button"));
    if (items.length === 0) return;
    items.forEach((b, i) => {
      b.tabIndex = i === 0 ? 0 : -1;
    });
    bar.addEventListener("focusin", ({ target }) => {
      if (items.includes(target)) {
        items.forEach((b) => {
          b.tabIndex = b === target ? 0 : -1;
        });
      }
    });
    bar.addEventListener("keydown", (e) => {
      const idx = items.indexOf(document.activeElement);
      if (idx < 0) return;
      const rtl = getComputedStyle(bar).direction === "rtl";
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (idx + (rtl ? -1 : 1) + items.length) % items.length;
      else if (e.key === "ArrowLeft") nextIdx = (idx + (rtl ? 1 : -1) + items.length) % items.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = items.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        items[nextIdx].focus();
      }
    });
  })();

  // Lightweight fallback when native Popover API is unavailable + focus restoration on close
  (function initUpdatePopover() {
    if (!dom.updPopover || !dom.version) return;
    const hasNativePopover = typeof HTMLElement === "function" && Object.hasOwn(HTMLElement.prototype, "popover");
    if (!hasNativePopover) {
      const closeFallback = (restoreFocus) => {
        if (!dom.updPopover.classList.contains("is-open")) return;
        dom.updPopover.classList.remove("is-open");
        if (restoreFocus) dom.version.focus();
      };
      dom.version.addEventListener("click", (e) => {
        e.stopPropagation();
        dom.updPopover.classList.toggle("is-open");
      });
      dom.btnUpdClose?.addEventListener("click", () => closeFallback(true));
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") closeFallback(true);
      });
      document.addEventListener("click", (e) => {
        if (!dom.updPopover.classList.contains("is-open")) return;
        if (e.target !== dom.updPopover && !dom.updPopover.contains?.(e.target) && e.target !== dom.version) {
          closeFallback(false);
        }
      });
    } else {
      dom.btnUpdClose?.addEventListener("click", () => {
        setTimeout(() => dom.version.focus(), 0);
      });
    }

    dom.btnUpdCheck?.addEventListener("click", () => {
      if (dom.btnUpdCheck.getAttribute("aria-disabled") === "true") return;
      postUpdate("check");
    });
    dom.btnUpdApply?.addEventListener("click", () => {
      if (dom.btnUpdApply.getAttribute("aria-disabled") === "true") return;
      postUpdate("apply");
    });
    dom.btnUpdCopy?.addEventListener("click", async () => {
      const cmd = latestStatus?.update?.updateCommand || "git pull && npm run install:plugin";
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(cmd);
          if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
          dom.btnUpdCopy.textContent = t().updCopied;
          copyFeedbackTimer = setTimeout(() => {
            copyFeedbackTimer = null;
            if (dom.btnUpdCopy) dom.btnUpdCopy.textContent = t().updCopyCli;
          }, 1600);
        }
      } catch {}
    });
  })();

  // Bind Controls
  dom.btnIsland.addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") return;
    if (!latestStatus) return;
    postIsland({ action: latestStatus.island?.running ? "dismiss" : "launch" });
  });

  dom.btnTheme.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "dark";
    const next = cur === "dark" ? "light" : "dark";
    applyTheme(next);
    postIsland({ action: "setTheme", value: next });
  });

  document.querySelectorAll(".lang-opt").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.lang === "zh" ? "zh" : "en";
      if (latestStatus) {
        renderStatus({ ...latestStatus, locale: next, localeMode: next });
      } else {
        applyLocaleStatic(next);
      }
      postIsland({ action: "setLocale", value: next });
    });
  });

  const segTabs = Array.from(document.querySelectorAll(".seg-tab"));
  segTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      activeTab = tab.dataset.panel || "bloat";
      segTabs.forEach((el) => {
        const active = el.dataset.panel === activeTab;
        el.classList.toggle("active", active);
        el.setAttribute("aria-selected", active ? "true" : "false");
      });
      dom.panelBloat.classList.toggle("hidden", activeTab !== "bloat");
      dom.panelSavings.classList.toggle("hidden", activeTab !== "savings");
    });
  });

  function handleLayoutVisibilityChange() {
    const nowVisible = isPanelLayoutVisible();
    if (nowVisible) {
      stopHiddenProbe();
      if (!wasPanelLayoutVisible) {
        wasPanelLayoutVisible = true;
        markPanelActive();
        poll();
      } else if (!pollTimer && !polling) {
        poll();
      }
    } else {
      wasPanelLayoutVisible = false;
      stopPollTimer();
      startHiddenProbe();
    }
  }

  function handleUserActivity() {
    if (!isPanelLayoutVisible()) return;
    markPanelActive();
    if (!wasPanelLayoutVisible) {
      wasPanelLayoutVisible = true;
      stopHiddenProbe();
      poll();
    } else if (!pollTimer && !polling) {
      poll();
    }
  }

  window.addEventListener("focus", () => {
    if (isPanelLayoutVisible()) {
      stopHiddenProbe();
      if (!wasPanelLayoutVisible) {
        wasPanelLayoutVisible = true;
        markPanelActive();
      }
      poll();
    }
  });
  window.addEventListener("pageshow", handleLayoutVisibilityChange);
  window.addEventListener("pagehide", () => {
    stopPollTimer();
    stopHiddenProbe();
  });
  window.addEventListener("pointerdown", handleUserActivity, { passive: true });
  window.addEventListener("keydown", handleUserActivity, { passive: true });
  document.addEventListener("visibilitychange", handleLayoutVisibilityChange);
  if (typeof ResizeObserver === "function" && document.documentElement) {
    const ro = new ResizeObserver(handleLayoutVisibilityChange);
    ro.observe(document.documentElement);
  }
  if (typeof IntersectionObserver === "function" && document.documentElement) {
    const io = new IntersectionObserver(handleLayoutVisibilityChange, { threshold: [0, 0.01] });
    io.observe(document.documentElement);
  }

  applyLocaleStatic(currentLocale);
  poll();
})();
