import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { StateStore } from "../core/state-db.mjs";
import { handleRunCommand } from "./guards/command-guard.mjs";
import { handleReadFile } from "./guards/read-guard.mjs";
import { readHookStdin, resolveHookContext, writeHookOutput } from "./runtime.mjs";

function formatPreToolVerdict(verdict, ctx) {
  const v = verdict && typeof verdict === "object" ? verdict : { decision: "allow" };
  if (ctx.isBridge) {
    if (v.decision === "deny") {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: v.reason || "Blocked by agy-pulse"
        }
      };
    }
    if (v.overwrite) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { ...ctx.toolInput, ...v.overwrite },
          ...(v.additionalContext ? { additionalContext: v.additionalContext } : {})
        }
      };
    }
    return {};
  }
  // Antigravity native PreToolUse contract: always include explicit decision
  if (v.decision === "deny") {
    return { decision: "deny", reason: v.reason || "Blocked by agy-pulse" };
  }
  if (v.overwrite) {
    return { decision: "allow", overwrite: v.overwrite };
  }
  return { decision: "allow" };
}

function deny(reason) {
  return { decision: "deny", reason };
}

function allowWithUpdate(overwrite, additionalContext = "") {
  return { decision: "allow", overwrite, additionalContext };
}

async function main() {
  const payload = await readHookStdin();
  const ctx = resolveHookContext(payload);
  const cfg = getEffectiveConfig();

  const isCommand = ctx.toolName === "run_command";
  const isRead = ctx.toolName === "read_file" || ctx.toolName === "view_file";
  if (!isCommand && !isRead) {
    if (!ctx.toolName) {
      logDiag("hook", "pre_tool_empty_name", { sessionId: ctx.sessionId }, { level: "warn", config: cfg });
    }
    writeHookOutput(formatPreToolVerdict({ decision: "allow" }, ctx));
    return;
  }

  let store;
  try {
    store = new StateStore({ hookMode: true });
    const helpers = { deny, allowWithUpdate };
    const verdict = isCommand
      ? handleRunCommand(ctx, cfg, store, helpers)
      : handleReadFile(ctx, cfg, store, helpers);
    writeHookOutput(formatPreToolVerdict(verdict, ctx));
  } catch (err) {
    logDiagError("hook", "pre_tool_use_error", err, { tool: ctx.toolName }, { config: cfg });
    writeHookOutput(formatPreToolVerdict({ decision: "allow" }, ctx));
  } finally {
    if (store) store.close();
  }
}

main();
