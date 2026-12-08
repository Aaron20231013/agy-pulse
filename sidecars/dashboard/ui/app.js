(function () {
  const I18N = {
    en: {
      htmlLang: "en",
      shellAria: "agy-pulse context and cache monitor",
      toolbarAria: "Monitor controls",
      groupSessionAria: "Overlay control",
      groupPrefsAria: "Appearance and language",
      groupLangAria: "Language",
      metricsAria: "Core metrics",
      costAria: "Estimated API cost and savings",
      inspectorAria: "20-turn cache spectrum",
      spectrumAria: "Recent 20 turns cache hit bars",
      detailsAria: "Breakdown and savings details",
      waitingModel: "waiting",
      waitingSession: "Waiting for Antigravity session…",
      islandLabel: "Island",
      islandTitle: "Toggle desktop frosted-glass Dynamic Island",
      islandUnsupportedTitle: "Native floating island is available on macOS and Windows",
      themeDark: "Dark",
      themeLight: "Light",
      themeTitle: "Switch dark / light frosted glass",
      ctxLabel: "Context Window",
      hitLabel: "Cache Hit Rate",
      costSpentLabel: "API Spent (USD)",
      costSavedLabel: "Plugin Saved (USD)",
      costSubSession: "Session total",
      costSubWithSub: (sub) => `Incl. subagents ${sub}`,
      costSubFetching: "Fetching latest model price…",
      costSavedEmpty: "No guardrails triggered",
      costSavedTok: (tok, hasReuse) => (hasReuse ? `${tok} tok · +reuse` : `${tok} tok trimmed`),
      wmNormal: "Normal",
      wmWarn: "Warn",
      wmCritical: "High",
      ttlWarm: "Warm",
      ttlExpiring: "Expiring",
      ttlExpired: "Cold",
      ttlIdle: "Idle",
      ttlCfg: "Cfg",
      ttlAuto: "Auto",
      ttlIdleFmt: (src) => `Idle · ${src} TTL`,
      expired: "Expired",
      spectrumTitle: "20-Turn Cache Spectrum",
      bustSummary: (n) => (n === 1 ? "1 bust" : `${n} busts`),
      axisOlder: "Older",
      axisMid: "Mid",
      axisLatest: "Latest",
      noTurns: "No turns yet",
      noTurnsHint: "Start a conversation, then click any bar to inspect step index, idle gap, and bust cause.",
      stepLabel: (step, latest) => `Step #${step}${latest ? " (latest)" : ""}`,
      hitFmt: (pct) => `Hit ${pct}%`,
      barTitle: (step, pct, afterCompact, timeStr) =>
        `Step #${step}${afterCompact ? " (/compact)" : ""}${timeStr ? ` · ${timeStr}` : ""} · Hit ${pct}%`,
      gapFmt: (sec) => `Gap ${sec}s`,
      warmReuse: "Warm cache reuse",
      coldStart: "Initial cold start",
      compactColdStart: "Cold start after /compact",
      cacheMiss: "Cache miss",
      hitNewFmt: (c, u) => `Hit ${c} / New ${u}`,
      tabBloat: "Breakdown & Top 3 Bloat",
      tabSavingsUsd: (usd) => `Saved ${usd}`,
      tabSavingsTok: (tok) => `Saved ${tok}`,
      comp: { file: "Files", terminal: "Terminal", search: "Search", dialogue: "Dialogue", other: "Other" },
      emptyBloat: "No major single-turn bloat yet",
      subagents: "Subagent Sessions",
      savSessionLabel: "Plugin Saved (USD)",
      savSessionSplit: (d, r) => `Direct ${d} + Reuse ${r}`,
      savLifetimeLabel: "Lifetime Trimmed",
      savLifetimeSub: (tok) => `Session ${tok} tok`,
      emptySavings: "No guardrails triggered in this session yet",
      footMeta: (turns, comp) => `${turns} ${turns === 1 ? "turn" : "turns"} · ${comp} ${comp === 1 ? "compaction" : "compactions"}`,
      islandRunning: "Island active",
      islandStopped: "Island stopped",
      islandUnsupported: "No native overlay on this OS",
      causes: {
        ttl_expired: "Idle exceeded TTL — cold cache refill",
        prefix_change: "Prefix changed or upstream cache miss",
        model_switch: "Model switched mid-session",
        context_reset: "Context reset or truncated"
      },
      kinds: {
        cli_filter: "CLI output compaction",
        read_dedup: "Duplicate read dedup",
        diff_read: "Compact diff read",
        read_guard_large: "Large file read guard",
        read_guard_noise: "Noise / lockfile guard",
        read_head_cap: "Medium doc head cap",
        shell_dump_guard: "Shell cat dump guard",
        idle_wakeup_blocked: "Cold idle wake-up guard",
        mcp_batch_search: "MCP batch search trim",
        mcp_read_slices: "MCP slice read",
        mcp_run_checks: "MCP check output trim"
      }
    },
    zh: {
      htmlLang: "zh-CN",
      shellAria: "agy-pulse 上下文与缓存监控面板",
      toolbarAria: "面板控制栏",
      groupSessionAria: "浮窗控制",
      groupPrefsAria: "外观与语言",
      groupLangAria: "语言切换",
      metricsAria: "核心读数",
      costAria: "API 费用与节省估算",
      inspectorAria: "近 20 轮缓存检视谱",
      spectrumAria: "近 20 轮缓存命中柱谱",
      detailsAria: "构成与节省明细",
      waitingModel: "等待中",
      waitingSession: "等待 Antigravity 会话…",
      islandLabel: "灵动岛",
      islandTitle: "开启/关闭桌面毛玻璃灵动岛",
      islandUnsupportedTitle: "原生桌面灵动岛仅支持 macOS 与 Windows",
      themeDark: "暗黑",
      themeLight: "浅色",
      themeTitle: "切换暗黑/浅色毛玻璃",
      ctxLabel: "当前上下文",
      hitLabel: "缓存总命中",
      costSpentLabel: "API 已用 (USD)",
      costSavedLabel: "插件已省 (USD)",
      costSubSession: "本次会话累计",
      costSubWithSub: (sub) => `含子代理 ${sub}`,
      costSubFetching: "正在查询最新官方定价…",
      costSavedEmpty: "尚未触发护栏拦截",
      costSavedTok: (tok, hasReuse) => (hasReuse ? `${tok} tok · 含后续减负` : `拦截 ${tok} tok`),
      wmNormal: "正常",
      wmWarn: "注意",
      wmCritical: "偏高",
      ttlWarm: "热缓存",
      ttlExpiring: "即将过期",
      ttlExpired: "已冷",
      ttlIdle: "待机",
      ttlCfg: "配置",
      ttlAuto: "自动",
      ttlIdleFmt: (src) => `待机 · ${src}TTL`,
      expired: "已过期",
      spectrumTitle: "近 20 轮缓存检视谱",
      bustSummary: (n) => `失效 ${n} 次`,
      axisOlder: "较早",
      axisMid: "中间",
      axisLatest: "最新",
      noTurns: "尚无对话轮次",
      noTurnsHint: "开始对话后，可点击任意柱条检视步号、间隔秒数与失效归因。",
      stepLabel: (step, latest) => `步 #${step}${latest ? "（最新）" : ""}`,
      hitFmt: (pct) => `命中 ${pct}%`,
      barTitle: (step, pct, afterCompact, timeStr) =>
        `步 #${step}${afterCompact ? " (/compact)" : ""}${timeStr ? ` · ${timeStr}` : ""} · 命中 ${pct}%`,
      gapFmt: (sec) => `间隔 ${sec}s`,
      warmReuse: "热缓存复用",
      coldStart: "首次冷启动",
      compactColdStart: "压缩后冷启动",
      cacheMiss: "缓存未命中",
      hitNewFmt: (c, u) => `命中 ${c} / 新增 ${u}`,
      tabBloat: "构成与膨胀 Top 3",
      tabSavingsUsd: (usd) => `插件已省 ${usd}`,
      tabSavingsTok: (tok) => `插件已省 ${tok}`,
      comp: { file: "文件", terminal: "终端", search: "搜索", dialogue: "对话", other: "其他" },
      emptyBloat: "暂无明显单步膨胀",
      subagents: "子代理会话",
      savSessionLabel: "本次已省 (USD)",
      savSessionSplit: (d, r) => `直省 ${d} + 减负 ${r}`,
      savLifetimeLabel: "累计裁剪",
      savLifetimeSub: (tok) => `本次 ${tok} tok`,
      emptySavings: "本次会话尚未触发护栏拦截",
      footMeta: (turns, comp) => `${turns} 轮 · 压缩 ${comp} 次`,
      islandRunning: "灵动岛运行中",
      islandStopped: "灵动岛未启动",
      islandUnsupported: "当前系统无原生浮窗",
      causes: {
        ttl_expired: "空闲超过 TTL，缓存冷重填",
        prefix_change: "前缀变动或云端未命中",
        model_switch: "中途切换模型导致缓存失效",
        context_reset: "上下文重置或截断"
      },
      kinds: {
        cli_filter: "终端输出压缩",
        read_dedup: "重复读拦截",
        diff_read: "差异读增量返回",
        read_guard_large: "大文件盲读拦截",
        read_guard_noise: "噪声/锁文件拦截",
        read_head_cap: "中等文档头部限行",
        shell_dump_guard: "终端 cat 整文件拦截",
        idle_wakeup_blocked: "冷态空闲唤醒拦截",
        mcp_batch_search: "MCP 批搜索裁剪",
        mcp_read_slices: "MCP 切片精读",
        mcp_run_checks: "MCP 并发检查压缩"
      }
    }
  };

  let latestStatus = null;
  let selectedStepIndex = null;
  let lastRenderedConvId = "";
  let lastRenderedLatestStep = null;
  let activeTab = "bloat";
  let currentLocale = /^zh/i.test(navigator.language || "") ? "zh" : "en";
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

  let panelSignalAtMs = isPanelLayoutVisible() ? Date.now() : 0;
  let wasPanelLayoutVisible = isPanelLayoutVisible();

  function markPanelActive() {
    panelSignalAtMs = Date.now();
  }

  function t() {
    return I18N[currentLocale] || I18N.en;
  }

  function apiFetch(url, options = {}) {
    if (window.sidecar && typeof window.sidecar.fetch === "function") {
      return window.sidecar.fetch(url, options);
    }
    return fetch(url, {
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) }
    });
  }

  function fmtTok(n) {
    const v = Number(n || 0);
    if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`;
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    return String(Math.round(v));
  }

  function fmtUsd(n) {
    const v = Number(n || 0);
    if (!Number.isFinite(v) || v <= 0) return "$0.00";
    if (v < 0.01) return `$${v.toFixed(3)}`;
    if (v < 100) return `$${v.toFixed(2)}`;
    return `$${v.toFixed(1)}`;
  }

  function fmtSec(sec) {
    const s = Math.max(0, Math.round(Number(sec || 0)));
    if (s <= 0) return t().expired;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m > 0 ? `${m}m${String(r).padStart(2, "0")}s` : `${r}s`;
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function fmtTurnTime(tsMs) {
    const ms = Number(tsMs || 0);
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return "";
    const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    return sameDay ? hms : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
  }

  function fmtFullDateTime(tsMs) {
    const ms = Number(tsMs || 0);
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function setTone(el, tone) {
    el.classList.remove("jade", "amber", "warn", "critical", "muted");
    if (tone) el.classList.add(tone);
  }

  function applyLocaleStatic(loc) {
    currentLocale = loc === "zh" ? "zh" : "en";
    const dict = t();
    document.documentElement.lang = dict.htmlLang;

    document.getElementById("pulse-shell").setAttribute("aria-label", dict.shellAria);
    document.getElementById("pop-toolbar").setAttribute("aria-label", dict.toolbarAria);
    document.getElementById("tb-group-session").setAttribute("aria-label", dict.groupSessionAria);
    document.getElementById("tb-group-prefs").setAttribute("aria-label", dict.groupPrefsAria);
    document.getElementById("tb-group-lang").setAttribute("aria-label", dict.groupLangAria);
    document.getElementById("sec-metrics").setAttribute("aria-label", dict.metricsAria);
    document.getElementById("sec-cost").setAttribute("aria-label", dict.costAria);
    document.getElementById("sec-inspector").setAttribute("aria-label", dict.inspectorAria);
    document.getElementById("spectrum").setAttribute("aria-label", dict.spectrumAria);
    document.getElementById("sec-details").setAttribute("aria-label", dict.detailsAria);

    document.getElementById("lbl-ctx").textContent = dict.ctxLabel;
    document.getElementById("lbl-hit").textContent = dict.hitLabel;
    document.getElementById("lbl-cost-spent").textContent = dict.costSpentLabel;
    document.getElementById("lbl-cost-saved").textContent = dict.costSavedLabel;
    document.getElementById("lbl-spectrum").textContent = dict.spectrumTitle;
    document.getElementById("tab-bloat-label").textContent = dict.tabBloat;
    document.getElementById("lbl-subagents").textContent = dict.subagents;
    document.getElementById("lbl-sav-session").textContent = dict.savSessionLabel;
    document.getElementById("lbl-sav-lifetime").textContent = dict.savLifetimeLabel;

    document.getElementById("btn-theme").title = dict.themeTitle;

    document.getElementById("btn-lang-en").setAttribute("aria-pressed", currentLocale === "en" ? "true" : "false");
    document.getElementById("btn-lang-zh").setAttribute("aria-pressed", currentLocale === "zh" ? "true" : "false");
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
    document.documentElement.setAttribute("data-theme", resolved);
    const btnTheme = document.getElementById("btn-theme");
    if (btnTheme) {
      btnTheme.textContent = resolved === "light" ? t().themeLight : t().themeDark;
      btnTheme.setAttribute("aria-pressed", resolved === "light" ? "true" : "false");
    }
  }

  function renderTurnReadout(turn, idx, total) {
    const dict = t();
    const stepEl = document.getElementById("insp-step");
    const rateEl = document.getElementById("insp-rate");
    const causeEl = document.getElementById("insp-cause");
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

  function appendAxisTick(axis, text, colStart, alignClass, colSpan = 1) {
    const cell = document.createElement("span");
    cell.className = `spec-tick ${alignClass}`;
    cell.style.gridColumn = colSpan > 1 ? `${colStart} / span ${colSpan}` : String(colStart);
    const label = document.createElement("span");
    label.textContent = text;
    cell.appendChild(label);
    axis.appendChild(cell);
  }

  let lastSpectrumKey = "";

  function renderSpectrum(turns, convId = lastRenderedConvId) {
    const dict = t();
    const container = document.getElementById("spectrum");
    const SLOTS = 20;
    const list = Array.isArray(turns) ? turns.slice(-SLOTS) : [];

    if (list.length === 0) {
      const emptyKey = `empty|${currentLocale}|${convId || ""}`;
      if (emptyKey === lastSpectrumKey) return;
      lastSpectrumKey = emptyKey;
      container.textContent = "";
      selectedStepIndex = null;
      lastRenderedConvId = convId || "";
      lastRenderedLatestStep = null;
      for (let i = 0; i < SLOTS; i++) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "spec-col empty";
        btn.disabled = true;
        btn.setAttribute("aria-hidden", "true");
        btn.tabIndex = -1;
        const bar = document.createElement("span");
        bar.className = "spec-bar placeholder";
        btn.appendChild(bar);
        container.appendChild(btn);
      }
      const axis = document.getElementById("spec-axis");
      axis.textContent = "";
      appendAxisTick(axis, dict.axisOlder, 1, "tick-left");
      appendAxisTick(axis, dict.axisMid, 10, "tick-center", 2);
      appendAxisTick(axis, dict.axisLatest, SLOTS, "tick-right");
      renderTurnReadout(null, 0, 0);
      return;
    }

    const newestStep = list[list.length - 1].stepIndex;
    // Automatically move highlight to the newest bar on any new turn or conversation switch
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
      `${currentLocale}|${convId || ""}|${effectiveStep}|` +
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
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "spec-col empty";
      btn.disabled = true;
      btn.setAttribute("aria-hidden", "true");
      btn.tabIndex = -1;
      const bar = document.createElement("span");
      bar.className = "spec-bar placeholder";
      btn.appendChild(bar);
      container.appendChild(btn);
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
        renderSpectrum(list, lastRenderedConvId);
      });
      container.appendChild(btn);
    });

    const axis = document.getElementById("spec-axis");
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

  function renderComposition(comp) {
    const dict = t();
    const strip = document.getElementById("comp-strip");
    const legend = document.getElementById("comp-legend");
    strip.textContent = "";
    legend.textContent = "";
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
        strip.appendChild(seg);
      }
      const sp = document.createElement("span");
      const dot = document.createElement("i");
      dot.className = "comp-dot";
      dot.style.background = it.color;
      sp.appendChild(dot);
      sp.appendChild(document.createTextNode(`${it.label} ${pct}%`));
      legend.appendChild(sp);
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

  function renderStatus(st) {
    if (!st) return;
    latestStatus = st;
    if (st.locale === "en" || st.locale === "zh") {
      applyLocaleStatic(st.locale);
    } else {
      applyLocaleStatic(currentLocale);
    }
    const dict = t();
    applyTheme(st.themeMode || "dark");

    const dot = document.getElementById("pop-dot");
    const isCold = st.turnCount <= 0 || st.ttlStatus === "expired" || st.ttlStatus === "cold";
    const dotTone =
      st.watermark === "critical"
        ? "critical"
        : st.watermark === "warn"
          ? "warn"
          : isCold
            ? "muted"
            : st.ttlStatus === "expiring"
              ? "warn"
              : "";
    setTone(dot, dotTone);

    const verEl = document.getElementById("pop-version");
    if (verEl && st.versionLabel) {
      verEl.textContent = st.versionLabel;
      verEl.title = st.version ? `agy-pulse ${st.versionLabel} (${st.version})` : `agy-pulse ${st.versionLabel}`;
    }

    const modelText = st.model && st.model !== "waiting" && st.model !== "unknown" ? st.model : dict.waitingModel;
    document.getElementById("pop-model").textContent = modelText;
    const convTitle =
      st.workspaceName && st.title
        ? `${st.workspaceName} · ${st.title}`
        : st.title || st.workspaceName || dict.waitingSession;
    const convEl = document.getElementById("pop-conv");
    convEl.textContent = convTitle;
    convEl.title = convTitle;

    const btnIsland = document.getElementById("btn-island");
    btnIsland.textContent = dict.islandLabel;
    btnIsland.setAttribute("aria-pressed", st.island?.running ? "true" : "false");
    const supported = Boolean(st.island?.supported);
    btnIsland.setAttribute("aria-disabled", supported ? "false" : "true");
    btnIsland.title = supported ? dict.islandTitle : dict.islandUnsupportedTitle;

    // Context cell
    document.getElementById("pop-ctx").textContent = fmtTok(st.currentContextTokens);
    const ctxBar = document.getElementById("pop-ctx-bar");
    ctxBar.style.width = `${Math.min(100, Math.max(0, Number(st.usagePct || 0)))}%`;
    setTone(ctxBar, st.watermark === "critical" ? "critical" : st.watermark === "warn" ? "warn" : "");
    const wmLabel =
      st.watermark === "critical" ? dict.wmCritical : st.watermark === "warn" ? dict.wmWarn : dict.wmNormal;
    const winLabel = fmtTok(st.modelProfile?.windowTokens || 200000);
    document.getElementById("pop-ctx-sub").textContent = `${Math.round(st.usagePct || 0)}% / ${winLabel} ${wmLabel}`;

    // Cache hit + TTL cell
    const hasSample = st.hasCacheSample !== undefined ? Boolean(st.hasCacheSample) : st.turnCount > 0;
    const hitPct = st.turnCount > 0 ? `${(Number(st.weightedHitRate || 0) * 100).toFixed(1)}%` : "--";
    const hitEl = document.getElementById("pop-hit");
    hitEl.textContent = hitPct;
    setTone(
      hitEl,
      st.turnCount === 0
        ? ""
        : !hasSample || st.weightedHitRate < 0.7
          ? "muted"
          : st.weightedHitRate < 0.85
            ? "amber"
            : "jade"
    );

    const ttlBar = document.getElementById("pop-ttl-bar");
    const ttlPct = st.cacheTtlSec > 0 ? Math.min(100, Math.round((Number(st.ttlRemainingSec || 0) / st.cacheTtlSec) * 100)) : 0;
    ttlBar.style.width = `${ttlPct}%`;
    setTone(ttlBar, isCold ? "muted" : st.ttlStatus === "expiring" ? "warn" : "");

    const ttlPrefix =
      st.ttlStatus === "warm"
        ? dict.ttlWarm
        : st.ttlStatus === "expiring"
          ? dict.ttlExpiring
          : st.ttlStatus === "expired"
            ? dict.ttlExpired
            : dict.ttlIdle;
    const ttlSrc = st.ttlSource === "config" ? dict.ttlCfg : dict.ttlAuto;
    document.getElementById("pop-ttl").textContent =
      st.turnCount <= 0
        ? dict.ttlIdleFmt(ttlSrc)
        : st.ttlStatus === "expired" && Number(st.ttlRemainingSec || 0) <= 0
          ? `${dict.ttlExpired} · ${ttlSrc}`
          : `${ttlPrefix} ${fmtSec(st.ttlRemainingSec)} · ${ttlSrc}`;

    // Cost strip (total API spend across all models + subagents; plugin-only saved USD vs. no plugin)
    const cost = st.cost || {};
    const spentUsd = Number(cost.spentUsd || 0);
    const subSpentUsd = Number(cost.subagentSpentUsd || 0);
    const savedTotalUsd = Number(cost.savedTotalUsd || 0);
    const directSavedUsd = Number(cost.directSavedUsd || 0);
    const reuseSavedUsd = Number(cost.reuseSavedUsd || 0);
    const sessTok = Number(st.savings?.session?.estSavedTokens || 0);
    const lifeTok = Number(st.savings?.lifetime?.estSavedTokens || 0);

    document.getElementById("pop-cost-spent").textContent = `≈ ${fmtUsd(spentUsd)}`;
    document.getElementById("pop-cost-spent-sub").textContent = cost.remoteFetchPending
      ? dict.costSubFetching
      : subSpentUsd > 0
        ? dict.costSubWithSub(fmtUsd(subSpentUsd))
        : dict.costSubSession;

    document.getElementById("pop-cost-saved").textContent = `≈ ${fmtUsd(savedTotalUsd)}`;
    document.getElementById("pop-cost-saved-sub").textContent =
      sessTok > 0 ? dict.costSavedTok(fmtTok(sessTok), reuseSavedUsd > 0) : dict.costSavedEmpty;

    // Spectrum
    document.getElementById("insp-summary").textContent = dict.bustSummary(st.bustCount || 0);
    renderSpectrum(st.recentTurns || [], st.conversationId || "");

    // Composition & Top 3 Bloat
    renderComposition(st.contextComposition);
    const bloatRows = (st.topContextDeltas || []).map((d) => ({
      label: d.label,
      value: `+${fmtTok(d.deltaTokens)}`,
      tone: d.deltaTokens >= 15000 ? "amber" : ""
    }));
    renderRowList(document.getElementById("bloat-list"), bloatRows, dict.emptyBloat);

    // Subagents
    const subWrap = document.getElementById("subagent-wrap");
    const subs = Array.isArray(st.subagentBreakdown) ? st.subagentBreakdown : [];
    if (subs.length > 0) {
      subWrap.classList.remove("hidden");
      renderRowList(
        document.getElementById("subagent-list"),
        subs.map((s) => ({
          label: s.title,
          value: Number(s.spentUsd || 0) > 0 ? `${fmtTok(s.latestContextTokens)} · ${fmtUsd(s.spentUsd)}` : fmtTok(s.latestContextTokens),
          tone: ""
        })),
        ""
      );
    } else {
      subWrap.classList.add("hidden");
    }

    // Savings
    document.getElementById("tab-savings-label").textContent =
      savedTotalUsd > 0 ? dict.tabSavingsUsd(fmtUsd(savedTotalUsd)) : dict.tabSavingsTok(fmtTok(sessTok));
    document.getElementById("sav-session-usd").textContent = `≈ ${fmtUsd(savedTotalUsd)}`;
    document.getElementById("sav-session-sub").textContent = dict.savSessionSplit(
      fmtUsd(directSavedUsd),
      fmtUsd(reuseSavedUsd)
    );
    document.getElementById("sav-lifetime-tok").textContent = `${fmtTok(lifeTok)} tok`;
    document.getElementById("sav-lifetime-sub").textContent = dict.savLifetimeSub(fmtTok(sessTok));

    const byKind = st.savings?.session?.byKind || {};
    const savRows = Object.entries(byKind)
      .sort((a, b) => (b[1]?.savedBytes || 0) - (a[1]?.savedBytes || 0))
      .map(([k, v]) => ({
        label: `${dict.kinds[k] || k} ×${v.count || 0}`,
        value: `-${fmtTok(v.estSavedTokens || 0)}`,
        tone: "jade"
      }));
    renderRowList(document.getElementById("savings-list"), savRows, dict.emptySavings);

    // Footer & Host Tab Title
    document.getElementById("foot-meta").textContent = dict.footMeta(st.turnCount || 0, st.compactionCount || 0);
    document.getElementById("foot-island-status").textContent = st.island?.running
      ? dict.islandRunning
      : st.island?.supported
        ? dict.islandStopped
        : dict.islandUnsupported;

    if (window.sidecar?.ui?.setTabTitle && !st.empty) {
      window.sidecar.ui.setTabTitle(`Pulse ${Math.round(st.usagePct || 0)}%`);
    }
  }

  async function postIsland(payload) {
    try {
      const visible = isPanelLayoutVisible();
      if (visible && !panelSignalAtMs) markPanelActive();
      const res = await apiFetch("/api/island", {
        method: "POST",
        body: JSON.stringify({
          conversationId: window.sidecar?.conversationId || "",
          focused: document.hasFocus(),
          visible,
          signalAtMs: panelSignalAtMs,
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

  function scheduleNextPoll() {
    if (pollTimer) clearTimeout(pollTimer);
    const delay = isPanelLayoutVisible() ? 2000 : 8000;
    pollTimer = setTimeout(poll, delay);
  }

  async function poll() {
    if (polling) return;
    polling = true;
    try {
      const visible = isPanelLayoutVisible();
      if (visible && !wasPanelLayoutVisible) {
        markPanelActive();
      }
      wasPanelLayoutVisible = visible;
      const res = await apiFetch("/api/status", {
        method: "POST",
        body: JSON.stringify({
          conversationId: window.sidecar?.conversationId || "",
          focused: document.hasFocus(),
          visible,
          signalAtMs: panelSignalAtMs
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
    const bar = document.getElementById("pop-toolbar");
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

  // Bind Controls
  document.getElementById("btn-island").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") return;
    if (!latestStatus) return;
    postIsland({ action: latestStatus.island?.running ? "dismiss" : "launch" });
  });

  document.getElementById("btn-theme").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") || "dark";
    const next = cur === "dark" ? "light" : "dark";
    applyTheme(next);
    postIsland({ action: "setTheme", value: next });
  });

  document.querySelectorAll(".lang-opt").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.lang === "zh" ? "zh" : "en";
      applyLocaleStatic(next);
      if (latestStatus) {
        renderStatus({ ...latestStatus, locale: next, localeMode: next });
      }
      postIsland({ action: "setLocale", value: next });
    });
  });

  document.querySelectorAll(".seg-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      activeTab = tab.dataset.panel || "bloat";
      document.querySelectorAll(".seg-tab").forEach((el) => {
        const active = el.dataset.panel === activeTab;
        el.classList.toggle("active", active);
        el.setAttribute("aria-selected", active ? "true" : "false");
      });
      document.getElementById("panel-bloat").classList.toggle("hidden", activeTab !== "bloat");
      document.getElementById("panel-savings").classList.toggle("hidden", activeTab !== "savings");
    });
  });

  function handleLayoutVisibilityChange() {
    const nowVisible = isPanelLayoutVisible();
    if (nowVisible && !wasPanelLayoutVisible) {
      wasPanelLayoutVisible = true;
      markPanelActive();
      poll();
    } else if (!nowVisible && wasPanelLayoutVisible) {
      wasPanelLayoutVisible = false;
    }
  }

  window.addEventListener("focus", () => {
    markPanelActive();
    poll();
  });
  window.addEventListener("pointerdown", markPanelActive, { passive: true });
  window.addEventListener("keydown", markPanelActive, { passive: true });
  document.addEventListener("visibilitychange", handleLayoutVisibilityChange);
  if (typeof ResizeObserver === "function" && document.documentElement) {
    const ro = new ResizeObserver(handleLayoutVisibilityChange);
    ro.observe(document.documentElement);
  }

  applyLocaleStatic(currentLocale);
  poll();
})();
