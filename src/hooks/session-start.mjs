import fs from "node:fs";
import path from "node:path";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { StateStore } from "../core/state-db.mjs";
import { getSummariesDbStampForEnv, resolveAntigravityRoot } from "../core/summary-meta.mjs";
import {
  maybePruneDaily,
  readHookStdin,
  resolveConversationRole,
  resolveHookContext,
  resolveHookTranscriptPath,
  writeHookOutput
} from "./runtime.mjs";

const SKIP_ENTRIES = new Set([".git", "node_modules", ".DS_Store", ".idea", ".vscode", ".agy-pulse"]);

function buildStableWorkspaceSnapshot(cwd) {
  const lines = [];
  if (!cwd || !fs.existsSync(cwd)) return "";
  try {
    const entries = fs
      .readdirSync(cwd, { withFileTypes: true })
      .filter((e) => !SKIP_ENTRIES.has(e.name))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    const names = entries.slice(0, 32).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    if (names.length > 0) {
      lines.push(`[agy-pulse workspace] ${path.basename(cwd)}: ${names.join(", ")}${entries.length > 32 ? ` (+${entries.length - 32} more)` : ""}`);
    }
    const pkgPath = path.join(cwd, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? Object.keys(pkg.scripts).sort() : [];
        if (scripts.length > 0) {
          lines.push(`[agy-pulse scripts] ${scripts.slice(0, 12).join(", ")}`);
        }
      } catch {}
    }
  } catch {}
  return lines.join("\n");
}

async function main() {
  const payload = await readHookStdin();
  const ctx = resolveHookContext(payload);
  const cfg = getEffectiveConfig();

  if (ctx.isSubagent) {
    writeHookOutput({});
    return;
  }

  let store;
  try {
    store = new StateStore({ hookMode: true });
    maybePruneDaily(store);

    let role = { isSubagent: false, parentConversationId: "", source: "none", verified: false };
    let transcriptPath = "";
    if (ctx.conversationId) {
      transcriptPath = resolveHookTranscriptPath(ctx);
      role = resolveConversationRole(ctx.conversationId, store, {
        transcriptPath,
        isSubagentHint: ctx.isSubagent,
        parentHint: ctx.parentConversationId
      });
    }

    if (role.isSubagent) {
      writeHookOutput({});
      return;
    }

    // In a live Antigravity host (summaries DB exists) or when a 0-byte transcript stub was
    // just created, an unverified SessionStart is typically a freshly spawned subagent whose
    // parent metadata has not flushed yet. Skip injecting workspace snapshots to avoid
    // polluting subagent prompts.
    let isZeroByteTranscript = false;
    if (transcriptPath) {
      try {
        isZeroByteTranscript = fs.statSync(transcriptPath).size === 0;
      } catch {}
    }
    if (ctx.conversationId && !role.verified && (isZeroByteTranscript || Boolean(getSummariesDbStampForEnv()))) {
      logDiag(
        "hook",
        "session_start",
        {
          sessionId: ctx.conversationId || ctx.sessionId,
          injected: false,
          reason: "unverified_role",
          roleSource: role.source
        },
        { config: cfg }
      );
      writeHookOutput({});
      return;
    }

    // Never overwrite last_active_conv/last_active_user_at_ms or unverified workspace/model
    // entries during SessionStart: Antigravity may fire SessionStart for subagents before
    // transcript/parent metadata is flushed. pre-invocation.mjs records them once verified.
    if (ctx.conversationId && ctx.cwd && role.verified) {
      store.rememberSessionWorkspace(ctx.conversationId, ctx.cwd);
    }
    if (ctx.conversationId && role.verified && ctx.modelName && ctx.modelName.toLowerCase() !== "auto") {
      store.setSessionModel(ctx.conversationId, ctx.modelName);
    }

    if (cfg.sessionStartSnapshot === false) {
      writeHookOutput({});
      return;
    }

    const snapshot = buildStableWorkspaceSnapshot(ctx.cwd);
    if (!snapshot) {
      writeHookOutput({});
      return;
    }

    logDiag(
      "hook",
      "session_start",
      {
        sessionId: ctx.conversationId || ctx.sessionId,
        injected: true,
        snapshotBytes: Buffer.byteLength(snapshot, "utf8"),
        roleSource: role.source,
        antigravityRoot: resolveAntigravityRoot()
      },
      { config: cfg }
    );
    // Antigravity SessionStartHookResult protojson contract: injectSteps[].systemMessage.systemMessage
    writeHookOutput({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: snapshot
          }
        }
      ]
    });
  } catch (err) {
    logDiagError("hook", "session_start_error", err, {}, { config: cfg });
    writeHookOutput({});
  } finally {
    if (store) store.close();
  }
}

main();
