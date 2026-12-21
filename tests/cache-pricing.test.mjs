import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import {
  analyzeTranscriptCache,
  computeDisplayHitTone,
  computeDotTone,
  computeTranscriptCost,
  createEmptyAnalysis,
  inspectTranscriptReadState,
  resolveModelProfile,
  summarizeConversationBrief
} from "../src/core/cache-analyzer.mjs";
import { computeContextUsage } from "../src/core/transcript-io.mjs";
import { buildStatsReport } from "../src/cli/report.mjs";
import { getDatabaseSync } from "../src/core/state-db.mjs";
import { listRecentMainConversations } from "../src/core/summary-meta.mjs";
import { computeTurnCostUsd, refreshRemotePricingCache, resolveModelPricing } from "../src/core/pricing.mjs";
import { makeSandbox, seedSummariesDb, writeFakeTranscript } from "./helpers.mjs";

test("cache-analyzer computes hit rate, unified hitTone/dotTone, bust causes, auto TTL, compaction slice, and top deltas", () => {
  const sb = makeSandbox("agy-cache-basic-");
  try {
    const empty = createEmptyAnalysis({ cacheTtlSec: 600 });
    assert.equal(empty.cacheTtlSec, 600);
    assert.equal(empty.ttlSource, "config");
    assert.equal(empty.hitTone, "muted");
    assert.equal(empty.dotTone, "muted");

    assert.equal(computeDisplayHitTone({ hasCacheSample: true, weightedHitRate: 0.65, weightedPrefixReuseRate: 0.98, turnCount: 2 }), "jade");
    assert.equal(computeDisplayHitTone({ hasCacheSample: true, weightedHitRate: 0.72, weightedPrefixReuseRate: 0.72, turnCount: 2 }), "amber");
    assert.equal(computeDotTone({ watermark: "critical", turnCount: 2, ttlStatus: "warm" }), "critical");
    assert.equal(computeDotTone({ watermark: "normal", turnCount: 2, ttlStatus: "expiring" }), "warn");

    const base = Date.now() - 120_000;
    const tPath = writeFakeTranscript(sb.agyDir, "conv-cache", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "check repo" },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 2000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 300,
        tool_calls: [{ name: "read_file", args: { Path: "/repo/src/big.mjs" } }]
      },
      { step_index: 3, source: "MODEL", type: "GENERIC", created_at: new Date(base + 3000).toISOString(), content: "x".repeat(4000) },
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 20000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 12000,
        cache_read_tokens: 20000,
        output_tokens: 200,
        tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }]
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 40000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 2000,
        cache_read_tokens: 32000,
        output_tokens: 150
      }
    ]);

    const res = analyzeTranscriptCache(tPath, { conversationId: "conv-cache", dataDir: sb.dataDir, env: sb.env });
    assert.equal(res.modelProfile.windowTokens, 512000);
    assert.equal(res.currentContextTokens, 34000);
    assert.equal(res.turnCount, 3);
    assert.ok(res.weightedHitRate > 0.75);
    assert.ok(res.weightedPrefixReuseRate >= 0.99);
    assert.equal(res.hitTone, "jade");
    assert.equal(res.topContextDeltas[0].label, "read_file(src/big.mjs)");
    assert.equal(res.topContextDeltas[0].deltaTokens, 12000);
    assert.equal(res.ttlSource, "auto");
    assert.equal(res.recentTurns.length, 3);

    // Preserve model & windowTokens immediately after /compact CHECKPOINT
    const compactPath = writeFakeTranscript(sb.agyDir, "conv-compact", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 15000,
        cache_read_tokens: 180000,
        output_tokens: 400
      },
      {
        step_index: 2,
        source: "SYSTEM",
        type: "CHECKPOINT",
        created_at: new Date(base + 5000).toISOString()
      }
    ]);
    const postCompact = analyzeTranscriptCache(compactPath, { conversationId: "conv-compact", dataDir: sb.dataDir, env: sb.env });
    assert.equal(postCompact.model, "gemini-4-neon-xhigh");
    assert.equal(postCompact.modelProfile.windowTokens, 512000);
    assert.equal(postCompact.compactionCount, 1);
  } finally {
    sb.cleanup();
  }
});

test("cache-analyzer: post-compact continuity, full-prefix large-delta non-bust, Anthropic usage, and chunked UTF-8 cache", () => {
  const sb = makeSandbox("agy-cache-edge-");
  try {
    const base = Date.now() - 120_000;

    // 1. Post-compact spectrum continuity & hasCacheSample gating
    const entries = [
      { step_index: 10, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 100000, cache_read_tokens: 0, output_tokens: 400 },
      { step_index: 11, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 10_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 5000, cache_read_tokens: 100000, output_tokens: 400 },
      { step_index: 12, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 20_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 4000, cache_read_tokens: 105000, output_tokens: 400 },
      { step_index: 13, source: "SYSTEM", type: "CHECKPOINT", created_at: new Date(base + 30_000).toISOString() },
      { step_index: 14, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 40_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 40000, cache_read_tokens: 0, output_tokens: 500 }
    ];
    const tPath = writeFakeTranscript(sb.agyDir, "conv-post-compact-ui", entries);
    const firstPost = analyzeTranscriptCache(tPath, { conversationId: "conv-post-compact-ui", dataDir: sb.dataDir, env: sb.env });
    assert.equal(firstPost.turnCount, 1);
    assert.equal(firstPost.hasCacheSample, false);
    assert.equal(firstPost.bustCount, 0);
    assert.equal(firstPost.recentTurns.length, 4);
    assert.equal(firstPost.recentTurns[3].afterCompaction, true);
    assert.equal(firstPost.recentTurns[3].isColdStart, true);
    assert.equal(firstPost.recentTurns[3].isBust, false);

    entries.push({
      step_index: 15,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: new Date(base + 50_000).toISOString(),
      model: "gemini-4-neon-xhigh",
      input_tokens: 2500,
      cache_read_tokens: 40000,
      output_tokens: 400
    });
    writeFakeTranscript(sb.agyDir, "conv-post-compact-ui", entries);
    const secondPost = analyzeTranscriptCache(tPath, { conversationId: "conv-post-compact-ui", dataDir: sb.dataDir, env: sb.env });
    assert.equal(secondPost.turnCount, 2);
    assert.equal(secondPost.hasCacheSample, true);
    assert.ok(secondPost.weightedHitRate > 0.9);
    assert.equal(secondPost.recentTurns.length, 5);

    // 2. Post-compaction first turn prefixReuseRate uses own hitRate
    const compactReusePath = writeFakeTranscript(sb.agyDir, "conv-compact-reuse", [
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base).toISOString(), model: "gemini-4-neon", input_tokens: 180000, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 2, source: "SYSTEM", type: "CHECKPOINT", created_at: new Date(base + 5000).toISOString(), content: "compacted" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 10000).toISOString(), model: "gemini-4-neon", input_tokens: 5000, cache_read_tokens: 20000, output_tokens: 200 }
    ]);
    const cr = analyzeTranscriptCache(compactReusePath, { conversationId: "conv-compact-reuse", dataDir: sb.dataDir, env: sb.env });
    const postTurn = cr.recentTurns.find((t) => t.stepIndex === 3);
    assert.equal(postTurn.afterCompaction, true);
    assert.equal(postTurn.hitRate, 0.8);
    assert.equal(postTurn.prefixReuseRate, 0.8);

    // 3. Full prefix reuse + large delta (<70% hitRate) is NOT a bust; genuine prefix loss IS a bust
    const reusePath = writeFakeTranscript(sb.agyDir, "conv-prefix-reuse", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "start" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 1_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 31344, cache_read_tokens: 0, output_tokens: 800 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 12_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 14297, cache_read_tokens: 31345, output_tokens: 600 },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 22_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 35000, cache_read_tokens: 15000, output_tokens: 400 }
    ]);
    const analyzed = analyzeTranscriptCache(reusePath, { conversationId: "conv-prefix-reuse", dataDir: sb.dataDir, env: sb.env });
    assert.equal(analyzed.recentTurns[1].prefixReuseRate, 1);
    assert.equal(analyzed.recentTurns[1].isBust, false);
    assert.equal(analyzed.recentTurns[2].isBust, true);
    assert.equal(analyzed.recentTurns[2].bustCause, "prefix_change");
    assert.equal(analyzed.bustCount, 1);

    // 3b. Upstream replica drift attribution: only reclassify when replica-rollback evidence proves pre-bust prefix stayed intact
    const driftPath = writeFakeTranscript(sb.agyDir, "conv-upstream-drift", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "go" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 1_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 186410, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 133_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 189500, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 150_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 17869, cache_read_tokens: 189500, output_tokens: 500 },
      { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 284_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 23435, cache_read_tokens: 186408, output_tokens: 500 }
    ]);
    const drift = analyzeTranscriptCache(driftPath, { conversationId: "conv-upstream-drift", dataDir: sb.dataDir, env: sb.env });
    assert.equal(drift.recentTurns[1].isBust, true);
    assert.equal(drift.recentTurns[1].bustCause, "upstream_miss");
    assert.equal(drift.bustsByCause.upstream_miss, 1);
    assert.equal(drift.bustsByCause.prefix_change, 0);

    // Unproven cr===0 without rollback evidence MUST stay prefix_change (never mask genuine head prefix corruption)
    const headChangePath = writeFakeTranscript(sb.agyDir, "conv-head-change", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "go" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 1_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 186410, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 20_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 189500, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 40_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 5500, cache_read_tokens: 189500, output_tokens: 500 }
    ]);
    const headChange = analyzeTranscriptCache(headChangePath, { conversationId: "conv-head-change", dataDir: sb.dataDir, env: sb.env });
    assert.equal(headChange.recentTurns[1].isBust, true);
    assert.equal(headChange.recentTurns[1].bustCause, "prefix_change");
    assert.equal(headChange.bustsByCause.upstream_miss, 0);

    // Direct stale-replica bust (turn itself hits an earlier turn's exact totalInput) also classifies as upstream_miss
    const staleHitPath = writeFakeTranscript(sb.agyDir, "conv-stale-replica-bust", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "go" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 1_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 50000, cache_read_tokens: 0, output_tokens: 400 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 15_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 70000, cache_read_tokens: 50000, output_tokens: 400 },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 30_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 80000, cache_read_tokens: 50000, output_tokens: 400 }
    ]);
    const staleHit = analyzeTranscriptCache(staleHitPath, { conversationId: "conv-stale-replica-bust", dataDir: sb.dataDir, env: sb.env });
    assert.equal(staleHit.recentTurns[2].isBust, true);
    assert.equal(staleHit.recentTurns[2].bustCause, "upstream_miss");

    // Partial-hit bust followed by rollback to an even shallower turn (pre.totalInput <= t.cachedTokens) must NOT reclassify as upstream_miss
    const shallowRollbackPath = writeFakeTranscript(sb.agyDir, "conv-shallow-rollback", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "go" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 1_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 50000, cache_read_tokens: 0, output_tokens: 400 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 15_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 50000, cache_read_tokens: 50000, output_tokens: 400 },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 30_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 60000, cache_read_tokens: 60000, output_tokens: 400 },
      { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 45_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 80000, cache_read_tokens: 50000, output_tokens: 400 }
    ]);
    const shallowRollback = analyzeTranscriptCache(shallowRollbackPath, { conversationId: "conv-shallow-rollback", dataDir: sb.dataDir, env: sb.env });
    assert.equal(shallowRollback.recentTurns[2].isBust, true);
    assert.equal(shallowRollback.recentTurns[2].bustCause, "prefix_change");

    // 4. Anthropic token normalization + ERROR failed-edit detection
    const editTarget = path.join(sb.workDir, "target.mjs");
    fs.writeFileSync(editTarget, "export const a = 1;\n", "utf8");
    const tAnth = writeFakeTranscript(sb.agyDir, "conv-anth", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 5000).toISOString(),
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 1000, cache_read_input_tokens: 9000, cache_creation_input_tokens: 500, output_tokens: 200 },
        tool_calls: [{ name: "edit_file", args: { Path: JSON.stringify(editTarget) } }]
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        error: "replace failed",
        created_at: new Date(base + 6000).toISOString(),
        content: ""
      }
    ]);
    const anth = analyzeTranscriptCache(tAnth, { conversationId: "conv-anth", dataDir: sb.dataDir, env: sb.env });
    assert.equal(anth.currentContextTokens, 10500);
    assert.equal(anth.lastTurnCachedTokens, 9000);
    const anthState = inspectTranscriptReadState(tAnth);
    assert.equal(anthState.failedEdits.length, 1);
    assert.equal(anthState.failedEdits[0].path, editTarget);

    // 5. Chunked >256KB UTF-8 cost scan + incremental mtime cache invalidation
    const padText = "中文边界测试内容".repeat(400);
    const bigEntries = [];
    for (let i = 0; i < 40; i++) {
      bigEntries.push({
        step_index: i * 2 + 1,
        source: "MODEL",
        type: "GENERIC",
        created_at: new Date(base + i * 500).toISOString(),
        content: padText
      });
    }
    bigEntries.push({
      step_index: 90,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: new Date(base + 25_000).toISOString(),
      model: "gemini-4-neon-xhigh",
      input_tokens: 10000,
      cache_read_tokens: 40000,
      output_tokens: 1000
    });
    const bigPath = writeFakeTranscript(sb.agyDir, "conv-chunk-cache", bigEntries);
    assert.ok(fs.statSync(bigPath).size > 260 * 1024);

    const costRes = computeTranscriptCost(bigPath, { dataDir: sb.dataDir, env: sb.env, allowRemoteFetch: false });
    assert.equal(costRes.turnCount, 1);
    assert.equal(costRes.latestContextTokens, 50000);
    assert.ok(costRes.spentUsd > 0);

    const a1 = analyzeTranscriptCache(bigPath, { conversationId: "conv-chunk-cache", dataDir: sb.dataDir, env: sb.env });
    const a2 = analyzeTranscriptCache(bigPath, { conversationId: "conv-chunk-cache", dataDir: sb.dataDir, env: sb.env });
    assert.equal(a1.recentTurns, a2.recentTurns);
    assert.equal(summarizeConversationBrief({ conversationId: "conv-chunk-cache", transcriptPath: bigPath }, { env: sb.env }).currentContextTokens, 50000);

    // 6. Overnight idle TTL expiration (>3600s) must NOT drag auto TTL into multi-hour values
    const overnightBase = Date.now() - 32_000_000;
    const overnightPath = writeFakeTranscript(sb.agyDir, "conv-overnight-ttl", [
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(overnightBase).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 40000, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(overnightBase + 850_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 2000, cache_read_tokens: 40000, output_tokens: 500 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(overnightBase + 850_000 + 27_842_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 45000, cache_read_tokens: 0, output_tokens: 500 }
    ]);
    const overnight = analyzeTranscriptCache(overnightPath, { conversationId: "conv-overnight-ttl", dataDir: sb.dataDir, env: sb.env });
    assert.equal(overnight.bustsByCause.ttl_expired, 1);
    assert.ok(overnight.cacheTtlSec <= 3600, `overnight auto TTL must be capped <=3600s, got ${overnight.cacheTtlSec}`);
    assert.equal(overnight.cacheTtlSec, 900);

    // 6b. Implicit early eviction (<900s, >=240s, cr===0, gap > maxWarmGap) reclassifies to ttl_expired and tightens auto TTL
    const earlyBase = Date.now() - 1_200_000;
    const earlyEvictPath = writeFakeTranscript(sb.agyDir, "conv-early-implicit-ttl", [
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(earlyBase).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 180000, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(earlyBase + 40_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 5000, cache_read_tokens: 180000, output_tokens: 500 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(earlyBase + 40_000 + 271_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 198000, cache_read_tokens: 0, output_tokens: 500 }
    ]);
    const earlyEvict = analyzeTranscriptCache(earlyEvictPath, { conversationId: "conv-early-implicit-ttl", dataDir: sb.dataDir, env: sb.env });
    assert.equal(earlyEvict.bustsByCause.ttl_expired, 1);
    assert.equal(earlyEvict.bustsByCause.prefix_change, 0);
    assert.ok(earlyEvict.cacheTtlSec < 271 && earlyEvict.cacheTtlSec >= 120, `expected auto TTL tightened below 271s, got ${earlyEvict.cacheTtlSec}`);

    // When a later turn proves cache stays warm longer than the wipe gap, keep prefix_change instead of falsely blaming TTL
    const warmLongerPath = writeFakeTranscript(sb.agyDir, "conv-warm-longer-than-wipe", [
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(earlyBase).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 180000, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(earlyBase + 271_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 185000, cache_read_tokens: 0, output_tokens: 500 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(earlyBase + 271_000 + 360_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 4000, cache_read_tokens: 185000, output_tokens: 500 }
    ]);
    const warmLonger = analyzeTranscriptCache(warmLongerPath, { conversationId: "conv-warm-longer-than-wipe", dataDir: sb.dataDir, env: sb.env });
    assert.equal(warmLonger.bustsByCause.prefix_change, 1);
    assert.equal(warmLonger.bustsByCause.ttl_expired, 0);

    // Explicit config.cacheTtlSec overrides auto tightening
    const earlyFixed = analyzeTranscriptCache(earlyEvictPath, { conversationId: "conv-early-implicit-ttl", config: { cacheTtlSec: 900 }, dataDir: sb.dataDir, env: sb.env });
    assert.equal(earlyFixed.bustsByCause.prefix_change, 1);
    assert.equal(earlyFixed.cacheTtlSec, 900);

    bigEntries.push({
      step_index: 92,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: new Date(base + 30_000).toISOString(),
      model: "gemini-4-neon-xhigh",
      input_tokens: 3000,
      cache_read_tokens: 50000,
      output_tokens: 500
    });
    writeFakeTranscript(sb.agyDir, "conv-chunk-cache", bigEntries);
    const a3 = analyzeTranscriptCache(bigPath, { conversationId: "conv-chunk-cache", dataDir: sb.dataDir, env: sb.env });
    assert.equal(a3.currentContextTokens, 53000);
    assert.equal(a3.turnCount, 2);
    assert.equal(summarizeConversationBrief({ conversationId: "conv-chunk-cache", transcriptPath: bigPath }, { env: sb.env }).currentContextTokens, 53000);
  } finally {
    sb.cleanup();
  }
});

test("hybrid pricing: builtin zero-network, remote cache, SSRF IPv4/IPv6 guard, null safety, cooldown, and multi-model + subagent costs", async () => {
  const sb = makeSandbox("agy-pricing-");
  let remoteHits = 0;
  const mockServer = http.createServer((_req, res) => {
    remoteHits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        "gemini/gemini-9-future": {
          input_cost_per_token: 6e-6,
          output_cost_per_token: 30e-6,
          cache_read_input_token_cost: 0.3e-6
        },
        "gemini-9-null-test": {
          input_cost_per_token: 0.000004,
          output_cost_per_token: 0.00002,
          cache_read_input_token_cost: null,
          input_cost_per_token_above_200k_tokens: null,
          cache_read_input_token_cost_above_200k_tokens: null
        },
        "gemini-99-null-in": {
          input_cost_per_token: null,
          output_cost_per_token: 0.00001
        }
      })
    );
  });
  await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
  const mockUrl = `http://127.0.0.1:${mockServer.address().port}/prices.json`;
  const netEnv = { ...sb.env, AGY_PULSE_NO_NETWORK: "0" };

  try {
    // Built-in resolves without network
    const builtinRes = resolveModelPricing("gemini-4-neon-xhigh", {
      config: { pricingAutoFetch: true, pricingUrl: mockUrl },
      dataDir: sb.dataDir,
      env: netEnv,
      allowRemoteFetch: true
    });
    assert.equal(builtinRes.source, "builtin");
    assert.equal(builtinRes.pricing.in, 3);
    assert.equal(remoteHits, 0);

    // Config override beats builtin
    const cfgRes = resolveModelPricing("gemini-4-neon-xhigh", {
      config: { modelPricing: { "gemini-4-neon": { in: 9, out: 45, cacheRead: 0.9 } } },
      dataDir: sb.dataDir,
      env: netEnv
    });
    assert.equal(cfgRes.source, "config");
    assert.equal(cfgRes.pricing.in, 9);

    // Tiered >200k pricing on gemini-3.1-pro
    const g31 = resolveModelPricing("gemini-3.1-pro-preview", { dataDir: sb.dataDir, env: sb.env });
    const cOver200k = computeTurnCostUsd(
      { totalInput: 250000, uncachedTokens: 50000, cachedTokens: 200000, outputTokens: 10000 },
      g31.pricing
    );
    assert.ok(Math.abs(cOver200k.spentUsd - 0.46) < 0.001);

    // Remote fetch caches valid entries, skips null input_cost, and preserves 10% fallback for null cacheRead
    const fetchResult = await refreshRemotePricingCache({ dataDir: sb.dataDir, env: netEnv, pricingUrl: mockUrl });
    assert.equal(fetchResult.ok, true);
    assert.equal(fetchResult.count, 2);
    assert.equal(remoteHits, 1);

    const futureRes = resolveModelPricing("gemini-9-future-xhigh", {
      config: { pricingAutoFetch: true, pricingUrl: mockUrl },
      dataDir: sb.dataDir,
      env: netEnv,
      allowRemoteFetch: true
    });
    assert.equal(futureRes.source, "remote_cache");
    assert.equal(futureRes.pricing.in, 6);
    assert.equal(futureRes.pricing.out, 30);
    assert.equal(futureRes.pricing.cacheRead, 0.3);

    const nullCacheRes = resolveModelPricing("gemini-9-null-test", { dataDir: sb.dataDir, env: netEnv });
    assert.equal(nullCacheRes.pricing.cacheRead, 0.4);
    assert.equal(nullCacheRes.pricing.in200k, undefined);

    const skippedNullIn = resolveModelPricing("gemini-99-null-in", { dataDir: sb.dataDir, env: sb.env, allowRemoteFetch: false });
    assert.equal(skippedNullIn.source, "fallback");

    // SSRF guards: IPv4 private/link-local/benchmark + IPv6 ::/96 & expanded forms + fail cooldown
    for (const badUrl of [
      "https://169.254.169.254/latest",
      "https://127.0.0.1/secret",
      "https://198.18.0.1/bench",
      "https://[::127.0.0.1]/prices.json",
      "https://[0:0:0:0:0:0:0:1]/prices.json",
      "https://[0:0:0:0:0:ffff:127.0.0.1]/prices.json"
    ]) {
      const r = await refreshRemotePricingCache({ dataDir: sb.dataDir, env: netEnv, pricingUrl: badUrl });
      assert.equal(r.ok, false, `expected SSRF block for ${badUrl}`);
    }
    const cooled = resolveModelPricing("unknown-brand-new-model-v9", {
      dataDir: sb.dataDir,
      env: netEnv,
      allowRemoteFetch: true,
      config: { pricingUrl: "https://[::127.0.0.1]/prices.json" }
    });
    assert.equal(cooled.remoteFetchPending, false, "rejected pricingUrl must enter fail cooldown");

    // Multi-model switch + compaction checkpoint + 25 turns + subagent cost aggregation
    const base = Date.now() - 300_000;
    const lines = [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "start" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 1000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 100000, cache_read_tokens: 0, output_tokens: 10000 },
      { step_index: 3, source: "SYSTEM", type: "CHECKPOINT", created_at: new Date(base + 2000).toISOString(), content: "compact" }
    ];
    for (let i = 0; i < 24; i++) {
      lines.push({
        step_index: 4 + i,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 5000 + i * 2000).toISOString(),
        model: "claude-sonnet-5-5-high",
        input_tokens: 10000,
        cache_read_tokens: 90000,
        output_tokens: 1000
      });
    }
    const mainPath = writeFakeTranscript(sb.agyDir, "conv-multi-model", lines);
    writeFakeTranscript(sb.agyDir, "conv-sub-1", [
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 10000).toISOString(), model: "gemini-4-hydrogen-high", input_tokens: 100000, cache_read_tokens: 0, output_tokens: 10000 }
    ]);
    seedSummariesDb(sb.agyDir, [
      { id: "conv-multi-model", title: "Main Multi", workspaceUris: '["file:///tmp/demo"]' },
      { id: "conv-sub-1", title: "Sub Research", workspaceUris: '["file:///tmp/demo"]', parentId: "conv-multi-model", nestingDepth: 1 }
    ]);

    const analysis = analyzeTranscriptCache(mainPath, {
      conversationId: "conv-multi-model",
      dataDir: sb.dataDir,
      env: sb.env
    });
    assert.equal(analysis.recentTurns.length, 20);
    assert.ok(Math.abs(analysis.cost.mainSpentUsd - 1.386) < 0.002, `mainSpentUsd=${analysis.cost.mainSpentUsd}`);
    assert.ok(Math.abs(analysis.cost.subagentSpentUsd - 0.225) < 0.002, `subSpentUsd=${analysis.cost.subagentSpentUsd}`);
    assert.ok(Math.abs(analysis.cost.spentUsd - 1.611) < 0.002, `spentUsd=${analysis.cost.spentUsd}`);
    assert.equal(analysis.cost.modelsUsedCount, 3);
    assert.ok(Math.abs(computeTranscriptCost(mainPath, { dataDir: sb.dataDir, env: sb.env }).spentUsd - 1.386) < 0.002);

    // CHECKPOINT spend accounting + manual /compact deduplication + -1m suffix matching
    const cpPath = writeFakeTranscript(sb.agyDir, "conv-cp-cost", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "/compact" },
      { step_index: 2, source: "SYSTEM", type: "CHECKPOINT", created_at: new Date(base + 1000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 10000, cache_read_tokens: 400000, output_tokens: 10000 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(base + 2000).toISOString(), model: "claude-sonnet-4-6-1m", input_tokens: 10000, cache_read_tokens: 0, output_tokens: 1000 }
    ]);
    const cpAnalyzed = analyzeTranscriptCache(cpPath, { conversationId: "conv-cp-cost", dataDir: sb.dataDir, env: sb.env });
    assert.equal(cpAnalyzed.compactionCount, 1, "manual /compact + CHECKPOINT should count as 1 compaction");
    // CHECKPOINT: (10k*3 + 400k*0.15 + 10k*15)/1e6 = 0.24; Turn: (10k*3 + 1k*15)/1e6 = 0.045 => total 0.285
    assert.ok(Math.abs(cpAnalyzed.cost.mainSpentUsd - 0.285) < 0.002, `mainSpentUsd=${cpAnalyzed.cost.mainSpentUsd}`);
    assert.equal(cpAnalyzed.cost.hasFallbackPricing, false, "-1m suffix must hit builtin pricing");

    // Fork boundary cost separation + [fork] bloat prefix + update_focus exclusion + UUID brain path stripping
    const encodeVarint = (n) => {
      const out = [];
      let v = BigInt(n);
      while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
      }
      out.push(Number(v));
      return Buffer.from(out);
    };
    const encodeLenField = (fieldNum, payload) =>
      Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload]);
    const forkAtMs = base + 50_000;
    const forkSec = Math.floor(forkAtMs / 1000);
    const tsBuf = Buffer.concat([encodeVarint((1 << 3) | 0), encodeVarint(forkSec)]);
    const parentId = "db090174-e510-4374-96a7-5abb620a9b92";
    const forkRawSummary = Buffer.concat([encodeLenField(7, tsBuf), encodeLenField(24, Buffer.from(parentId, "utf8"))]);
    const forkPath = writeFakeTranscript(sb.agyDir, "conv-forked-v13", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(base).toISOString(), content: "v1.2 start" },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 10_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 100000,
        cache_read_tokens: 0,
        output_tokens: 10000,
        tool_calls: [
          { name: "update_focus", args: { focus: "Writing v1.2 plan" } },
          { name: "write_file", args: { Path: "/Users/me/.gemini/antigravity/brain/975a87d9-1dca-47bd-9012-89b53b627187/v12_plan.md", Content: "x".repeat(5000) } }
        ]
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 20_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 24000,
        cache_read_tokens: 100000,
        output_tokens: 1000
      },
      { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(forkAtMs + 5_000).toISOString(), content: "v1.3 post-fork" },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(forkAtMs + 10_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 10000,
        cache_read_tokens: 124000,
        output_tokens: 2000,
        tool_calls: [
          { name: "update_focus", args: { focus: "Building v1.3 script" } },
          { name: "write_file", args: { Path: "/repo/scripts/build_v13.py", Content: "y".repeat(4000) } }
        ]
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(forkAtMs + 20_000).toISOString(),
        model: "gemini-4-neon-xhigh",
        input_tokens: 18000,
        cache_read_tokens: 134000,
        output_tokens: 1000
      }
    ]);
    seedSummariesDb(sb.agyDir, [
      {
        id: "conv-forked-v13",
        title: "乐乐剧本V1.3",
        workspaceUris: '["file:///tmp/drama-studio"]',
        lastUserInputTime: new Date(forkAtMs + 5_000).toISOString(),
        lastModifiedTime: new Date(forkAtMs + 20_000).toISOString(),
        rawSummary: forkRawSummary
      }
    ]);
    const forkAnalysis = analyzeTranscriptCache(forkPath, {
      conversationId: "conv-forked-v13",
      dataDir: sb.dataDir,
      env: sb.env
    });
    assert.equal(forkAnalysis.forkedFromConversationId, parentId);
    assert.equal(forkAnalysis.forkCreatedAtMs, forkSec * 1000);
    assert.equal(forkAnalysis.sessionStartMs, forkSec * 1000);
    assert.equal(forkAnalysis.currentContextTokens, 152000, "context window reflects full active window");
    assert.equal(forkAnalysis.turnCount, 2, "turnCount scoped to post-fork turns");
    assert.equal(forkAnalysis.recentTurns.length, 2, "spectrum scoped to post-fork turns");
    // Pre-fork: step2 (0.45) + step3 (0.102) = 0.552; Post-fork: step5 (0.0786) + step6 (0.0891) = 0.1677
    assert.ok(Math.abs(forkAnalysis.cost.inheritedSpentUsd - 0.552) < 0.001, `inheritedSpentUsd=${forkAnalysis.cost.inheritedSpentUsd}`);
    assert.ok(Math.abs(forkAnalysis.cost.mainSpentUsd - 0.1677) < 0.001, `mainSpentUsd=${forkAnalysis.cost.mainSpentUsd}`);
    // Top deltas skip update_focus, strip brain UUID parent dir, and tag pre-fork delta with [fork]
    assert.equal(forkAnalysis.topContextDeltas[0].label, "[fork] write_file(v12_plan.md)");
    assert.equal(forkAnalysis.topContextDeltas[0].inherited, true);
    assert.equal(forkAnalysis.topContextDeltas[1].label, "write_file(scripts/build_v13.py)");
    assert.equal(forkAnalysis.topContextDeltas[1].inherited, false);

    // listRecentMainConversations & summarizeConversationBrief expose fork identity
    const recentMainForks = listRecentMainConversations({ limit: 5, env: sb.env, dataDir: sb.dataDir });
    const forkListEntry = recentMainForks.find((item) => item.conversationId === "conv-forked-v13");
    assert.equal(forkListEntry?.isFork, true);
    assert.equal(forkListEntry?.forkedFromConversationId, parentId);
    const forkBrief = summarizeConversationBrief(forkListEntry, { env: sb.env });
    assert.equal(forkBrief.isFork, true);
    assert.equal(forkBrief.forkedFromConversationId, parentId);

    // Fork cold-start first post-fork turn must NOT be flagged as prefix_change bust or drag down weightedHitRate
    const coldForkPath = writeFakeTranscript(sb.agyDir, "conv-fork-cold", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(forkAtMs - 120_000).toISOString(), content: "parent" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs - 110_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 100000, cache_read_tokens: 0, output_tokens: 1000 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs - 60_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 20000, cache_read_tokens: 100000, output_tokens: 1000 },
      { step_index: 4, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(forkAtMs + 5_000).toISOString(), content: "cold post-fork turn 1" },
      { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs + 10_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 120000, cache_read_tokens: 10000, output_tokens: 1000 }
    ]);
    seedSummariesDb(sb.agyDir, [
      {
        id: "conv-fork-cold",
        title: "乐乐剧本V1.3",
        workspaceUris: '["file:///tmp/drama-studio"]',
        lastUserInputTime: new Date(forkAtMs + 5_000).toISOString(),
        lastModifiedTime: new Date(forkAtMs + 10_000).toISOString(),
        rawSummary: forkRawSummary
      }
    ]);
    const coldFork1 = analyzeTranscriptCache(coldForkPath, { conversationId: "conv-fork-cold", dataDir: sb.dataDir, env: sb.env });
    assert.equal(coldFork1.turnCount, 1);
    assert.equal(coldFork1.bustCount, 0, "cold first post-fork turn must not count as prefix_change bust");
    assert.equal(coldFork1.recentTurns[0].isColdStart, true);
    assert.equal(coldFork1.hasCacheSample, false, "single cold post-fork turn should render -- rather than low hit rate");
    assert.equal(coldFork1.weightedHitRate, 0);

    // Adding a warm 2nd post-fork turn excludes the cold 1st turn from weightedHitRate
    const coldFork2Path = writeFakeTranscript(sb.agyDir, "conv-fork-cold-2", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(forkAtMs - 120_000).toISOString(), content: "parent" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs - 60_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 20000, cache_read_tokens: 100000, output_tokens: 1000 },
      { step_index: 3, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(forkAtMs + 5_000).toISOString(), content: "cold post-fork 1" },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs + 10_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 130000, cache_read_tokens: 0, output_tokens: 1000 },
      { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs + 20_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 8000, cache_read_tokens: 130000, output_tokens: 1000 }
    ]);
    seedSummariesDb(sb.agyDir, [
      {
        id: "conv-fork-cold-2",
        title: "乐乐剧本V1.3",
        workspaceUris: '["file:///tmp/drama-studio"]',
        lastUserInputTime: new Date(forkAtMs + 5_000).toISOString(),
        lastModifiedTime: new Date(forkAtMs + 20_000).toISOString(),
        rawSummary: forkRawSummary
      }
    ]);
    const coldFork2 = analyzeTranscriptCache(coldFork2Path, { conversationId: "conv-fork-cold-2", dataDir: sb.dataDir, env: sb.env });
    assert.equal(coldFork2.bustCount, 0);
    assert.equal(coldFork2.hasCacheSample, true);
    assert.ok(coldFork2.weightedHitRate > 0.93, `cold turn 1 must not drag down hit rate, got ${coldFork2.weightedHitRate}`);

    // Fresh 0-turn fork keeps inherited context window & cost.inheritedSpentUsd, but reports 0 turns/busts/spectrum and is skipped in stats
    const statsBeforeZeroFork = buildStatsReport({ dataDir: sb.dataDir, env: sb.env, recent: 20 });
    const zeroForkPath = writeFakeTranscript(sb.agyDir, "conv-fork-zero", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(forkAtMs - 120_000).toISOString(), content: "parent" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs - 60_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 20000, cache_read_tokens: 100000, output_tokens: 1000 }
    ]);
    seedSummariesDb(sb.agyDir, [
      {
        id: "conv-fork-zero",
        title: "Fresh Fork",
        workspaceUris: '["file:///tmp/drama-studio"]',
        lastUserInputTime: new Date(forkAtMs - 120_000).toISOString(),
        lastModifiedTime: new Date(forkAtMs).toISOString(),
        rawSummary: forkRawSummary
      }
    ]);
    const zeroFork = analyzeTranscriptCache(zeroForkPath, { conversationId: "conv-fork-zero", dataDir: sb.dataDir, env: sb.env });
    assert.equal(zeroFork.turnCount, 0);
    assert.equal(zeroFork.recentTurns.length, 0);
    assert.equal(zeroFork.bustCount, 0);
    assert.equal(zeroFork.hasCacheSample, false);
    assert.equal(zeroFork.ttlStatus, "cold");
    assert.equal(zeroFork.currentContextTokens, 120000);
    assert.equal(zeroFork.cost.spentUsd, 0);
    assert.ok(zeroFork.cost.inheritedSpentUsd > 0);
    const statsWithZeroFork = buildStatsReport({ dataDir: sb.dataDir, env: sb.env, recent: 20 });
    assert.equal(statsWithZeroFork.cache.sessionsAnalyzed, statsBeforeZeroFork.cache.sessionsAnalyzed, "0-turn fork must not be double-counted in stats report");
    assert.equal(statsWithZeroFork.cache.totalTurns, statsBeforeZeroFork.cache.totalTurns, "0-turn fork must not add inherited turns to stats report");

    // Non-fork main session right after /compact (0 post-compact turns, compactionCount > 0, spentUsd > 0) MUST still be counted in stats spend & peak
    const postCompactPath = writeFakeTranscript(sb.agyDir, "conv-post-compact-zero", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(forkAtMs - 90_000).toISOString(), content: "inspect" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs - 60_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 260000, cache_read_tokens: 0, output_tokens: 2000 },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs - 30_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 12000, cache_read_tokens: 260000, output_tokens: 1500 },
      { step_index: 4, source: "SYSTEM", type: "CHECKPOINT", created_at: new Date(forkAtMs - 10_000).toISOString(), input_tokens: 3000, cache_read_tokens: 270000, output_tokens: 2000, content: "# Resuming from a compaction" }
    ]);
    assert.ok(fs.existsSync(postCompactPath));
    const statsAfterPostCompact = buildStatsReport({ dataDir: sb.dataDir, env: sb.env, recent: 20 });
    assert.equal(statsAfterPostCompact.cache.sessionsAnalyzed, statsWithZeroFork.cache.sessionsAnalyzed + 1, "post-compact 0-turn main session should be included in stats");
    assert.ok(statsAfterPostCompact.cache.totalSpentUsd > statsWithZeroFork.cache.totalSpentUsd, "post-compact 0-turn main session spend must be included");
    assert.ok(statsAfterPostCompact.cache.peakContextTokens >= 272000, "post-compact 0-turn main session pre-compact peak should be preserved");
    assert.equal(statsAfterPostCompact.cache.avgWeightedHitRate, statsWithZeroFork.cache.avgWeightedHitRate, "post-compact 0-turn session must not dilute avgWeightedHitRate");

    // analysisCache must NOT store dirty result when summaries DB was transiently locked (hadDbError: true)
    const lockForkPath = writeFakeTranscript(sb.agyDir, "conv-fork-lock", [
      { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(forkAtMs - 120_000).toISOString(), content: "parent" },
      { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs - 60_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 20000, cache_read_tokens: 100000, output_tokens: 1000 },
      { step_index: 3, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: new Date(forkAtMs + 5_000).toISOString(), content: "post" },
      { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", created_at: new Date(forkAtMs + 10_000).toISOString(), model: "gemini-4-neon-xhigh", input_tokens: 10000, cache_read_tokens: 120000, output_tokens: 500 }
    ]);
    seedSummariesDb(sb.agyDir, [
      {
        id: "conv-fork-lock",
        title: "Lock Fork",
        workspaceUris: '["file:///tmp/drama-studio"]',
        lastUserInputTime: new Date(forkAtMs + 5_000).toISOString(),
        lastModifiedTime: new Date(forkAtMs + 10_000).toISOString(),
        rawSummary: forkRawSummary
      }
    ]);
    const DatabaseSync = getDatabaseSync();
    const locker = new DatabaseSync(path.join(sb.agyDir, "conversation_summaries.db"));
    locker.exec("BEGIN EXCLUSIVE");
    try {
      const duringLock = analyzeTranscriptCache(lockForkPath, { conversationId: "conv-fork-lock", dataDir: sb.dataDir, env: sb.env });
      assert.equal(duringLock.forkCreatedAtMs, 0);
      assert.equal(duringLock.turnCount, 2);
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }
    // Wait for per-stamp backoff (or touch summaries DB mtime won't happen here; clear backoff by bumping mtime? No, test same stamp after backoff!)
    // Actually summary-meta backs off for 3s on same stamp; wait 3.1s so summariesStamp stays identical!
    await new Promise((r) => setTimeout(r, 3150));
    const afterLock = analyzeTranscriptCache(lockForkPath, { conversationId: "conv-fork-lock", dataDir: sb.dataDir, env: sb.env });
    assert.equal(afterLock.forkCreatedAtMs, forkSec * 1000, "analysisCache must not serve un-split result cached during DB lock");
    assert.equal(afterLock.turnCount, 1);
  } finally {
    await new Promise((r) => mockServer.close(() => r()));
    sb.cleanup();
  }
});

test("resolveModelProfile defaults unknown/legacy models to 512k, supports helium & modelWindows overrides, and exposes overflow without clamping", () => {
  const sb = makeSandbox("agy-model-win-");
  try {
    // Empty analysis default matches 512k
    const empty = createEmptyAnalysis();
    assert.equal(empty.modelProfile.windowTokens, 512000);
    assert.equal(empty.windowEstimated, true);
    assert.equal(empty.windowExceeded, false);

    // Built-in Gemini Helium window & pricing
    const helium = resolveModelProfile("gemini-helium-xhigh", { config: {} });
    assert.equal(helium.windowTokens, 512000);
    assert.equal(helium.source, "builtin");
    assert.equal(helium.estimated, false);
    const heliumPrice = resolveModelPricing("gemini-helium-xhigh", { dataDir: sb.dataDir, env: sb.env });
    assert.equal(heliumPrice.source, "builtin");
    assert.equal(heliumPrice.pricing.in, 1.5);
    assert.equal(heliumPrice.pricing.out, 7.5);
    assert.equal(heliumPrice.pricing.cacheRead, 0.075);

    // Claude retains 200k / 1m rules
    const claude = resolveModelProfile("claude-sonnet-5-5-high", { config: {} });
    assert.equal(claude.windowTokens, 200000);
    assert.equal(claude.source, "builtin");
    assert.equal(claude.estimated, false);
    const claude1m = resolveModelProfile("claude-opus-5-5-1m", { config: {} });
    assert.equal(claude1m.windowTokens, 1000000);

    // Future codenames & removed legacy branches fall back to estimated 512k
    for (const model of ["gemini-lithium-high", "gemini-2.5-pro", "gemini-3.8-flash", "gpt-5", "mystery-model", ""]) {
      const p = resolveModelProfile(model, { config: {} });
      assert.equal(p.windowTokens, 512000, `expected 512k fallback for ${model || "<empty>"}`);
      assert.equal(p.source, "fallback", `expected fallback source for ${model || "<empty>"}`);
      assert.equal(p.estimated, true, `expected estimated=true for ${model || "<empty>"}`);
    }

    // Config override accepts numeric shorthand & detailed object via candidate normalization
    const numOverride = resolveModelProfile("gemini-helium-xhigh", {
      config: { modelWindows: { "gemini-helium": 1000000 } }
    });
    assert.equal(numOverride.windowTokens, 1000000);
    assert.equal(numOverride.warnTokens, 600000);
    assert.equal(numOverride.criticalTokens, 800000);
    assert.equal(numOverride.source, "config");
    assert.equal(numOverride.estimated, false);

    const objOverride = resolveModelProfile("gemini-lithium-xhigh", {
      config: {
        modelWindows: {
          "gemini-lithium": { windowTokens: 256000, warnTokens: 150000, criticalTokens: 200000, defaultTtlSec: 600 }
        }
      }
    });
    assert.equal(objOverride.windowTokens, 256000);
    assert.equal(objOverride.warnTokens, 150000);
    assert.equal(objOverride.criticalTokens, 200000);
    assert.equal(objOverride.defaultTtlSec, 600);
    assert.equal(objOverride.source, "config");

    // Overflow on estimated fallback must NOT clamp usagePct to 100
    const overflowUsage = computeContextUsage(600000, resolveModelProfile("gemini-lithium-high", { config: {} }));
    assert.equal(overflowUsage.windowExceeded, true);
    assert.equal(overflowUsage.windowEstimated, true);
    assert.equal(overflowUsage.usagePct, 117.2);

    // analyzeTranscriptCache & summarizeConversationBrief honor config.modelWindows & invalidate cache
    const base = Date.now() - 30_000;
    const tPath = writeFakeTranscript(sb.agyDir, "conv-helium", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base).toISOString(),
        model: "gemini-lithium-xhigh",
        input_tokens: 600000,
        cache_read_tokens: 0,
        output_tokens: 500
      }
    ]);
    const fallbackAnalysis = analyzeTranscriptCache(tPath, { conversationId: "conv-helium", dataDir: sb.dataDir, env: sb.env });
    assert.equal(fallbackAnalysis.modelProfile.windowTokens, 512000);
    assert.equal(fallbackAnalysis.windowExceeded, true);
    assert.equal(fallbackAnalysis.windowEstimated, true);
    assert.equal(fallbackAnalysis.usagePct, 117.2);

    const overrideCfg = { modelWindows: { "gemini-lithium": 1000000 } };
    const overrideAnalysis = analyzeTranscriptCache(tPath, {
      conversationId: "conv-helium",
      dataDir: sb.dataDir,
      env: sb.env,
      config: overrideCfg
    });
    assert.equal(overrideAnalysis.modelProfile.windowTokens, 1000000);
    assert.equal(overrideAnalysis.windowExceeded, false);
    assert.equal(overrideAnalysis.windowEstimated, false);
    assert.equal(overrideAnalysis.usagePct, 60);

    const briefFallback = summarizeConversationBrief(
      { conversationId: "conv-helium", transcriptPath: tPath },
      { env: sb.env, config: {} }
    );
    assert.equal(briefFallback.usagePct, 117.2);
    assert.equal(briefFallback.windowExceeded, true);
    assert.equal(briefFallback.windowEstimated, true);
    const briefOverride = summarizeConversationBrief(
      { conversationId: "conv-helium", transcriptPath: tPath },
      { env: sb.env, config: overrideCfg }
    );
    assert.equal(briefOverride.usagePct, 60);
    assert.equal(briefOverride.windowExceeded, false);
    assert.equal(briefOverride.windowEstimated, false);
  } finally {
    sb.cleanup();
  }
});

test("formatToolCallLabel handles quoted/truncated commands cleanly without path-splitting while preserving path shortening", () => {
  const sb = makeSandbox("agy-tool-label-");
  try {
    const base = Date.now() - 120_000;
    const tPath = writeFakeTranscript(sb.agyDir, "conv-labels", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base).toISOString(),
        model: "gemini-helium-xhigh",
        input_tokens: 20000,
        cache_read_tokens: 0,
        output_tokens: 100,
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: "\"python3 -c \\\"\\nimport json\\nopen('/repo/a/b')\\n<truncated 120 bytes>",
              toolSummary: JSON.stringify("Benchmark thinking levels")
            }
          }
        ]
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 5000).toISOString(),
        model: "gemini-helium-xhigh",
        input_tokens: 2000,
        cache_read_tokens: 20000,
        output_tokens: 100,
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: "\"python3 -c \\\"\\nimport json, os\\nopen('/repo/a/b')\n<truncated 90 bytes>"
            }
          }
        ]
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 10000).toISOString(),
        model: "gemini-helium-xhigh",
        input_tokens: 2000,
        cache_read_tokens: 22000,
        output_tokens: 100,
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: "\"%h %an <%ae> %s%n%b---/\""
            }
          }
        ]
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 15000).toISOString(),
        model: "gemini-helium-xhigh",
        input_tokens: 2000,
        cache_read_tokens: 24000,
        output_tokens: 100,
        tool_calls: [
          {
            name: "read_file",
            args: {
              Path: "\"C:\\\\work\\\\newdir\\\\file.js\n<truncated 10 bytes>"
            }
          }
        ]
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 20000).toISOString(),
        model: "gemini-helium-xhigh",
        input_tokens: 2000,
        cache_read_tokens: 26000,
        output_tokens: 100,
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: "\"echo \\\"hello\\\"\n<truncated 40 bytes>"
            }
          }
        ]
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 25000).toISOString(),
        model: "gemini-helium-xhigh",
        input_tokens: 2000,
        cache_read_tokens: 28000,
        output_tokens: 100,
        tool_calls: [
          {
            name: "run_command",
            args: {
              toolSummary: "\"\"",
              CommandLine: "\"a \\u0026\\u0026 b \\u003e c \\\n<truncated 15 bytes>"
            }
          }
        ]
      },
      {
        step_index: 7,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 30000).toISOString(),
        model: "gemini-helium-xhigh",
        input_tokens: 2000,
        cache_read_tokens: 30000,
        output_tokens: 100,
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: "\"raw \\\\u0026 cut \\u00\n<truncated 10 bytes>"
            }
          }
        ]
      },
      {
        step_index: 8,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(base + 35000).toISOString(),
        model: "gemini-helium-xhigh",
        input_tokens: 2000,
        cache_read_tokens: 32000,
        output_tokens: 100,
        tool_calls: [
          {
            name: "read_file",
            args: {
              Path: "\"\"",
              AbsolutePath: "\"/repo/src/foo.js\""
            }
          }
        ]
      }
    ]);
    const res = analyzeTranscriptCache(tPath, { conversationId: "conv-labels", dataDir: sb.dataDir, env: sb.env });
    assert.equal(res.recentTurns[0].toolSummary, "run_command(Benchmark thinking levels)");
    assert.equal(res.recentTurns[1].toolSummary, "run_command(python3 -c \" import json, o…)");
    assert.equal(res.recentTurns[2].toolSummary, "run_command(%h %an <%ae> %s%n%b---/)");
    assert.equal(res.recentTurns[3].toolSummary, "read_file(newdir/file.js)");
    assert.equal(res.recentTurns[4].toolSummary, "run_command(echo \"hello\")");
    assert.equal(res.recentTurns[5].toolSummary, "run_command(a && b > c)");
    assert.equal(res.recentTurns[6].toolSummary, "run_command(raw \\u0026 cut)");
    assert.equal(res.recentTurns[7].toolSummary, "read_file(src/foo.js)");
  } finally {
    sb.cleanup();
  }
});
