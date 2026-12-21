import fs from "node:fs";
import path from "node:path";
import { analyzeTranscriptCache } from "../core/cache-analyzer.mjs";
import { getConfigPath, getDataDir, getEffectiveConfig } from "../core/config.mjs";
import { getDiagLogPath } from "../core/diag-log.mjs";
import { isPathInsideDir } from "../core/fs-utils.mjs";
import { isSafeConversationId } from "../core/security.mjs";
import { StateStore } from "../core/state-db.mjs";
import { readConversationMeta, resolveAntigravityRoots } from "../core/summary-meta.mjs";
import { APP_VERSION, APP_VERSION_LABEL } from "../core/version.mjs";

const LEVEL_RANK = Object.freeze({ info: 0, warn: 1, error: 2 });

export function readDiagEntries({ dataDir = null, env = process.env, tail = 40, level = "", comp = "" } = {}) {
  const logPath = getDiagLogPath(dataDir, env);
  const res = {
    logPath,
    exists: false,
    sizeBytes: 0,
    totalLines: 0,
    levelCounts: { info: 0, warn: 0, error: 0 },
    eventCounts: {},
    guardrailCounts: {},
    mcpTruncated: {},
    recentIssues: [],
    entries: []
  };
  if (!fs.existsSync(logPath)) return res;

  try {
    const st = fs.statSync(logPath);
    res.exists = true;
    res.sizeBytes = st.size;
    const raw = fs.readFileSync(logPath, "utf8");
    const lines = raw.split(/\r?\n/).filter(Boolean);
    res.totalLines = lines.length;

    const minLevel = String(level || "").trim().toLowerCase();
    const minRank = Object.prototype.hasOwnProperty.call(LEVEL_RANK, minLevel) ? LEVEL_RANK[minLevel] : -1;
    const compFilter = String(comp || "").trim().toLowerCase();
    const matched = [];

    for (const line of lines) {
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (!rec || typeof rec !== "object") continue;
      const lv = String(rec.level || "info").toLowerCase();
      if (Object.prototype.hasOwnProperty.call(res.levelCounts, lv)) {
        res.levelCounts[lv] += 1;
      } else {
        res.levelCounts[lv] = (res.levelCounts[lv] || 0) + 1;
      }
      const evKey = `${rec.comp || "pulse"}/${rec.event || "event"}`;
      res.eventCounts[evKey] = (res.eventCounts[evKey] || 0) + 1;
      if (rec.comp === "hook") {
        if (rec.event === "pre_tool_action" && typeof rec.kind === "string" && rec.kind.trim()) {
          const gk = rec.kind.trim();
          res.guardrailCounts[gk] = (res.guardrailCounts[gk] || 0) + 1;
        } else if (rec.event === "idle_wakeup_guard" && typeof rec.decision === "string" && rec.decision.trim()) {
          const gk = `idle_wakeup_${rec.decision.trim()}`;
          res.guardrailCounts[gk] = (res.guardrailCounts[gk] || 0) + 1;
        }
      } else if (rec.comp === "mcp" && rec.event === "tool_call" && typeof rec.tool === "string" && rec.tool.trim()) {
        const tk = rec.tool.trim();
        if (!res.mcpTruncated[tk]) res.mcpTruncated[tk] = { total: 0, truncated: 0 };
        res.mcpTruncated[tk].total += 1;
        if (rec.truncated === true) res.mcpTruncated[tk].truncated += 1;
      }
      if (lv === "warn" || lv === "error") {
        res.recentIssues.push(rec);
        if (res.recentIssues.length > 8) res.recentIssues.shift();
      }
      if (minRank >= 0) {
        const recRank = Object.prototype.hasOwnProperty.call(LEVEL_RANK, lv) ? LEVEL_RANK[lv] : 0;
        if (recRank < minRank) continue;
      }
      if (compFilter && String(rec.comp || "").toLowerCase() !== compFilter) continue;
      matched.push(rec);
    }

    const limit = Number.isFinite(Number(tail)) && Number(tail) > 0 ? Math.floor(Number(tail)) : 40;
    res.entries = matched.slice(-limit);
  } catch {}
  return res;
}

export function buildStatsReport({
  env = process.env,
  dataDir = null,
  pluginDir = "",
  recent = 30,
  days = 0
} = {}) {
  const effDataDir = dataDir ? path.resolve(dataDir) : getDataDir(env);
  const cfg = getEffectiveConfig(env);
  const cfgPath = getConfigPath(env);
  const agyRoots = resolveAntigravityRoots(env);
  const agyRoot = agyRoots[0];
  const brainDirs = agyRoots.map((r) => path.join(r, "brain")).filter((d) => fs.existsSync(d));
  const brainExists = brainDirs.length > 0;
  const summariesDbExists = agyRoots.some((r) => fs.existsSync(path.join(r, "conversation_summaries.db")));
  const sidecarInstalled = pluginDir ? fs.existsSync(path.join(pluginDir, "sidecars", "dashboard", "sidecar.json")) : false;

  let savings = {
    rawBytes: 0,
    returnedBytes: 0,
    savedBytes: 0,
    estSavedTokens: 0,
    reductionPct: 0,
    eventCount: 0,
    byKind: {},
    byModel: {}
  };
  let dbStats = { exists: false, sizeBytes: 0, fileReads: 0, outlineCache: 0 };

  const dbPath = path.join(effDataDir, "pulse.db");
  if (fs.existsSync(dbPath)) {
    let store = null;
    try {
      dbStats.exists = true;
      dbStats.sizeBytes = fs.statSync(dbPath).size;
      store = new StateStore({ dbPath, hookMode: true });
      store.open();
      savings = store.getSavingsSummary(null).lifetime;
      dbStats.fileReads = Number(store.db.prepare("SELECT COUNT(*) AS n FROM file_reads").get()?.n || 0);
      dbStats.outlineCache = Number(store.db.prepare("SELECT COUNT(*) AS n FROM outline_cache").get()?.n || 0);
    } catch {} finally {
      if (store) {
        try {
          store.close();
        } catch {}
      }
    }
  }

  const cacheSummary = {
    sessionsAnalyzed: 0,
    totalTurns: 0,
    avgWeightedHitRate: 0,
    peakContextTokens: 0,
    totalBusts: 0,
    bustsByCause: { ttl_expired: 0, model_switch: 0, prefix_change: 0, upstream_miss: 0, context_reset: 0 },
    totalSpentUsd: 0
  };

  if (brainExists) {
    const cutoffMs = Number(days) > 0 ? Date.now() - Number(days) * 86400000 : 0;
    const byId = new Map();
    for (const brainDir of brainDirs) {
      try {
        for (const ent of fs.readdirSync(brainDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || !isSafeConversationId(ent.name)) continue;
          const tPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
          if (!isPathInsideDir(brainDir, tPath)) continue;
          try {
            const st = fs.statSync(tPath);
            if (st.size <= 0) continue;
            if (cutoffMs > 0 && st.mtimeMs < cutoffMs) continue;
            const prev = byId.get(ent.name);
            if (!prev || st.mtimeMs > prev.mtimeMs) {
              byId.set(ent.name, { id: ent.name, transcriptPath: tPath, mtimeMs: st.mtimeMs });
            }
          } catch {}
        }
      } catch {}
    }
    const candidates = [...byId.values()];

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const maxSessions = Number.isFinite(Number(recent)) && Number(recent) > 0 ? Math.floor(Number(recent)) : 30;

    let hitRateSum = 0;
    let hitRateCount = 0;
    for (const item of candidates) {
      if (cacheSummary.sessionsAnalyzed >= maxSessions) break;
      try {
        const meta = readConversationMeta(item.id, { env, dataDir: effDataDir, transcriptPath: item.transcriptPath });
        if (meta?.isSubagent) continue;
        const an = analyzeTranscriptCache(item.transcriptPath, {
          config: cfg,
          conversationId: item.id,
          dataDir: effDataDir,
          env,
          includeSubagents: true,
          allowRemoteFetch: false
        });
        const isPostCompactZeroTurn =
          Boolean(an) &&
          an.turnCount <= 0 &&
          !an.forkedFromConversationId &&
          Number(an.compactionCount || 0) > 0 &&
          Number(an.cost?.spentUsd || 0) > 0;
        if (!an || (an.turnCount <= 0 && !isPostCompactZeroTurn)) continue;
        cacheSummary.sessionsAnalyzed += 1;
        cacheSummary.totalTurns += Number(an.turnCount || 0);
        if (an.hasCacheSample) {
          hitRateSum += Number(an.weightedHitRate || 0);
          hitRateCount += 1;
        }
        let sessionPeak = Number(an.peakContextTokens || 0);
        if (sessionPeak <= 0 && isPostCompactZeroTurn && Array.isArray(an.recentTurns)) {
          for (const rt of an.recentTurns) {
            if (Number(rt?.totalInput || 0) > sessionPeak) sessionPeak = Number(rt.totalInput);
          }
        }
        if (sessionPeak > cacheSummary.peakContextTokens) {
          cacheSummary.peakContextTokens = sessionPeak;
        }
        cacheSummary.totalBusts += Number(an.bustCount || 0);
        for (const k of ["ttl_expired", "model_switch", "prefix_change", "upstream_miss", "context_reset"]) {
          cacheSummary.bustsByCause[k] += Number(an.bustsByCause?.[k] || 0);
        }
        cacheSummary.totalSpentUsd += Number(an.cost?.spentUsd || 0);
      } catch {}
    }
    if (hitRateCount > 0) {
      cacheSummary.avgWeightedHitRate = Number(((hitRateSum / hitRateCount) * 100).toFixed(1));
    }
    cacheSummary.totalSpentUsd = Number(cacheSummary.totalSpentUsd.toFixed(4));
  }

  const diag = readDiagEntries({ dataDir: effDataDir, env, tail: 10 });
  const topEvents = Object.entries(diag.eventCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, count]) => ({ name, count }));
  const guardrailActions = Object.entries(diag.guardrailCounts || {})
    .sort((a, b) => b[1] - a[1])
    .map(([kind, count]) => ({ kind, count }));
  const mcpTruncated = Object.entries(diag.mcpTruncated || {})
    .filter(([, v]) => v.truncated > 0)
    .sort((a, b) => b[1].truncated - a[1].truncated)
    .map(([tool, v]) => ({ tool, truncated: v.truncated, total: v.total }));

  return {
    version: APP_VERSION,
    versionLabel: APP_VERSION_LABEL,
    platform: process.platform,
    arch: process.arch,
    antigravityRoot: agyRoot,
    antigravityRoots: agyRoots,
    brainExists,
    summariesDbExists,
    pluginDir,
    sidecarInstalled,
    dataDir: effDataDir,
    configPath: cfgPath,
    flags: {
      diagLog: cfg.diagLog,
      readGuard: cfg.readGuard,
      readDedup: cfg.readDedup,
      diffRead: cfg.diffRead,
      cliFilter: cfg.cliFilter,
      sensitiveFileGuard: cfg.sensitiveFileGuard,
      idleWakeupGuard: cfg.idleWakeupGuard,
      islandAutoLaunch: cfg.islandAutoLaunch
    },
    db: dbStats,
    savings,
    cache: cacheSummary,
    diagnostics: {
      logPath: diag.logPath,
      exists: diag.exists,
      sizeBytes: diag.sizeBytes,
      totalLines: diag.totalLines,
      levelCounts: diag.levelCounts,
      topEvents,
      guardrailActions,
      mcpTruncated,
      recentIssues: diag.recentIssues
    }
  };
}

function fmtBytes(n) {
  const b = Number(n || 0);
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b} B`;
}

export function formatStatsReport(rep) {
  const lines = [];
  lines.push(`agy-pulse ${rep.versionLabel} (${rep.version}) stats [${rep.platform} ${rep.arch}]`);
  lines.push(`  antigravity_root : ${rep.antigravityRoot} (brain=${rep.brainExists ? "yes" : "no"}, summaries=${rep.summariesDbExists ? "yes" : "no"})`);
  lines.push(`  sidecar          : ${rep.sidecarInstalled ? "installed" : "not installed (headless)"} | islandAutoLaunch=${rep.flags.islandAutoLaunch}`);
  lines.push(
    `  guards           : readGuard=${rep.flags.readGuard}, readDedup=${rep.flags.readDedup}, diffRead=${rep.flags.diffRead}, cliFilter=${rep.flags.cliFilter}, sensitive=${rep.flags.sensitiveFileGuard}, idleWakeup=${rep.flags.idleWakeupGuard}`
  );
  lines.push("");
  lines.push("Plugin Guardrails & MCP Savings (pulse.db lifetime):");
  if (!rep.db.exists) {
    lines.push("  (no pulse.db yet — plugin has not recorded events)");
  } else {
    lines.push(
      `  events=${rep.savings.eventCount}, saved=${fmtBytes(rep.savings.savedBytes)} (~${rep.savings.estSavedTokens.toLocaleString()} tok, ${rep.savings.reductionPct}% of ${fmtBytes(rep.savings.rawBytes)}) | file_reads=${rep.db.fileReads}, outlines=${rep.db.outlineCache}`
    );
    const kinds = Object.entries(rep.savings.byKind || {}).sort((a, b) => b[1].savedBytes - a[1].savedBytes);
    if (kinds.length > 0) {
      for (const [k, v] of kinds) {
        lines.push(`    - ${k}: ${v.count}x, saved ${fmtBytes(v.savedBytes)} (~${v.estSavedTokens.toLocaleString()} tok)`);
      }
    } else {
      lines.push("    (0 saving events recorded so far)");
    }
  }
  lines.push("");
  lines.push(`Recent Main Sessions Cache Health (analyzed=${rep.cache.sessionsAnalyzed}):`);
  lines.push(
    `  turns=${rep.cache.totalTurns}, avg_hit_rate=${rep.cache.avgWeightedHitRate}%, peak_ctx=${rep.cache.peakContextTokens.toLocaleString()} tok, est_spend=$${rep.cache.totalSpentUsd.toFixed(2)}`
  );
  const b = rep.cache.bustsByCause;
  lines.push(
    `  busts=${rep.cache.totalBusts} (ttl_expired=${b.ttl_expired}, model_switch=${b.model_switch}, prefix_change=${b.prefix_change}, upstream_miss=${b.upstream_miss || 0}, context_reset=${b.context_reset})`
  );
  lines.push("");
  lines.push(`Diagnostics Log (${rep.diagnostics.logPath}):`);
  if (!rep.diagnostics.exists) {
    lines.push("  (no runtime.jsonl yet)");
  } else {
    const lc = rep.diagnostics.levelCounts;
    lines.push(`  size=${fmtBytes(rep.diagnostics.sizeBytes)}, lines=${rep.diagnostics.totalLines} (info=${lc.info || 0}, warn=${lc.warn || 0}, error=${lc.error || 0})`);
    if (rep.diagnostics.topEvents.length > 0) {
      lines.push(`  top events: ${rep.diagnostics.topEvents.map((e) => `${e.name}=${e.count}`).join(", ")}`);
    }
    if (Array.isArray(rep.diagnostics.guardrailActions) && rep.diagnostics.guardrailActions.length > 0) {
      lines.push(`  guardrails (log): ${rep.diagnostics.guardrailActions.map((g) => `${g.kind}=${g.count}`).join(", ")}`);
    }
    if (Array.isArray(rep.diagnostics.mcpTruncated) && rep.diagnostics.mcpTruncated.length > 0) {
      lines.push(`  mcp truncated: ${rep.diagnostics.mcpTruncated.map((m) => `${m.tool}=${m.truncated}/${m.total}`).join(", ")}`);
    }
    if (rep.diagnostics.recentIssues.length > 0) {
      lines.push("  recent warnings/errors:");
      for (const rec of rep.diagnostics.recentIssues.slice(-5)) {
        lines.push(`    ${formatLogLine(rec)}`);
      }
    }
  }
  return lines.join("\n");
}

export function formatLogLine(rec) {
  const ts = String(rec.ts || "").replace("T", " ").replace(/\.\d+Z$/, "Z");
  const lv = String(rec.level || "info").toUpperCase().padEnd(5);
  const tag = `${rec.comp || "pulse"}/${rec.event || "event"}`;
  const skip = new Set(["ts", "ver", "level", "comp", "event", "pid"]);
  const extras = [];
  for (const [k, v] of Object.entries(rec)) {
    if (skip.has(k)) continue;
    const val = typeof v === "object" ? JSON.stringify(v) : String(v);
    extras.push(`${k}=${val}`);
  }
  return `[${ts}] [${lv}] ${tag}${extras.length ? ` ${extras.join(" ")}` : ""}`;
}

export function formatLogLines(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return "(no matching log entries)";
  return entries.map(formatLogLine).join("\n");
}
