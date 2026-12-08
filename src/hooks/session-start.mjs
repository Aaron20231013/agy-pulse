import fs from "node:fs";
import path from "node:path";
import { findTranscriptForConversation } from "../core/transcript-io.mjs";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { StateStore } from "../core/state-db.mjs";
import { readConversationMeta } from "../core/summary-meta.mjs";
import { maybePruneDaily, readHookStdin, resolveHookContext, writeHookOutput } from "./runtime.mjs";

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

    let isSubagent = false;
    let found = null;
    if (ctx.conversationId) {
      found = findTranscriptForConversation(ctx.conversationId, { exactOnly: true });
      const meta = readConversationMeta(ctx.conversationId, { transcriptPath: found?.transcriptPath || "" });
      isSubagent = meta.isSubagent;
    }

    if (isSubagent) {
      writeHookOutput({});
      return;
    }

    // Never overwrite last_active_conv/last_active_user_at_ms during SessionStart:
    // Antigravity may fire SessionStart for subagents before transcript/parent metadata
    // is flushed. pre-invocation.mjs updates active-session state once verified.
    if (ctx.conversationId && ctx.cwd && found) {
      store.rememberSessionWorkspace(ctx.conversationId, ctx.cwd);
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
        injected: Boolean(snapshot)
      },
      { config: cfg }
    );
    writeHookOutput({ systemMessage: snapshot });
  } catch (err) {
    logDiagError("hook", "session_start_error", err, {}, { config: cfg });
    writeHookOutput({});
  } finally {
    if (store) store.close();
  }
}

main();
