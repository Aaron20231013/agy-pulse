(function () {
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

  function fmtSec(sec, expiredLabel) {
    const s = Math.max(0, Math.round(Number(sec || 0)));
    if (s <= 0) return expiredLabel || "Expired";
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
    if (!el) return;
    el.classList.remove("jade", "amber", "warn", "critical", "muted");
    if (tone) el.classList.add(tone);
  }

  window.__AGY_PULSE_FMT = {
    fmtTok,
    fmtUsd,
    fmtSec,
    pad2,
    fmtTurnTime,
    fmtFullDateTime,
    setTone
  };
})();
