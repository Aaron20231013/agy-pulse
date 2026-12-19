import path from "node:path";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { normalizeUserPath } from "../core/security.mjs";
import { StateStore } from "../core/state-db.mjs";
import { readHookStdin, resolveHookContext, writeHookOutput } from "./runtime.mjs";

function extractEditedPaths(toolInput, cwd) {
  const paths = new Set();
  if (!toolInput || typeof toolInput !== "object") return [];
  for (const key of ["Path", "path", "TargetFile", "targetFile", "AbsolutePath", "file_path"]) {
    if (typeof toolInput[key] === "string" && toolInput[key].trim()) {
      const norm = normalizeUserPath(toolInput[key], cwd);
      if (norm) paths.add(norm);
    }
  }
  const rawEdits = Array.isArray(toolInput.edits)
    ? toolInput.edits
    : typeof toolInput.edits === "string"
      ? (() => { try { return JSON.parse(toolInput.edits); } catch { return []; } })()
      : [];
  if (Array.isArray(rawEdits) && rawEdits.length > 0) {
    const base = typeof toolInput.cwd === "string" && toolInput.cwd.trim() ? toolInput.cwd : cwd;
    for (const item of rawEdits) {
      if (item && typeof item.path === "string" && item.path.trim()) {
        const norm = normalizeUserPath(item.path, base);
        if (norm) paths.add(norm);
      }
    }
  }
  return [...paths];
}

function stripVerifySection(text) {
  const s = String(text || "");
  const m = /(?:\\r\\n|\\n|\r?\n){2}--- Verify ---/.exec(s);
  return m ? s.slice(0, m.index) : s;
}

function extractResponseText(toolResponse) {
  if (typeof toolResponse === "string") return toolResponse;
  if (!toolResponse || typeof toolResponse !== "object") return "";
  if (Array.isArray(toolResponse.content)) {
    const joined = toolResponse.content
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
    if (joined) return joined;
  }
  if (typeof toolResponse.text === "string") return toolResponse.text;
  return JSON.stringify(toolResponse);
}

function isVerifyOnlyFailure(toolResponse) {
  const full = extractResponseText(toolResponse);
  const m = /(?:\\r\\n|\\n|\r?\n){2}--- Verify ---/.exec(full);
  if (!m) return false;
  const editBody = full.slice(0, m.index).trim();
  if (!editBody) return false;
  if (/(?:aborted atomic|target not found|no match|could not find|mismatch|hunk\[\d+\].*failed|\bfailed to\b|\bskipped\s*\(\d+\):)/i.test(editBody)) {
    return false;
  }
  return /^(?:edit|create|overwrite)\s+/im.test(editBody);
}

function isCancelledResponse(toolResponse, raw) {
  if (raw?.cancelled === true || raw?.canceled === true) return true;
  if (typeof raw?.error === "string" && /(?:user cancelled|cancelled by user|canceled by user|operation cancelled|aborted by user)/i.test(raw.error)) {
    return true;
  }
  if (toolResponse && typeof toolResponse === "object") {
    if (toolResponse.cancelled === true || toolResponse.canceled === true) return true;
    if (toolResponse.ok === true || toolResponse.isError === false) return false;
  }
  const text = stripVerifySection(
    typeof toolResponse === "string" ? toolResponse : toolResponse ? JSON.stringify(toolResponse) : ""
  );
  return /(?:user cancelled operation|cancelled by user|canceled by user|operation cancelled|aborted by user)/i.test(text);
}

function isFailedResponse(toolResponse, raw) {
  if (isVerifyOnlyFailure(toolResponse)) return false;
  if (raw?.is_error || raw?.isError || raw?.error || String(raw?.status || "").toUpperCase() === "ERROR") return true;
  if (!toolResponse) return false;
  if (typeof toolResponse === "object") {
    if (
      toolResponse.isError ||
      toolResponse.error ||
      toolResponse.ok === false ||
      String(toolResponse.status || "").toUpperCase() === "ERROR"
    ) {
      return true;
    }
    if (toolResponse.isError === false || toolResponse.ok === true) return false;
    const text = stripVerifySection(JSON.stringify(toolResponse));
    return /(?:target not found|no match|aborted atomic|could not find|mismatch|hunk\[\d+\].*failed|\bfailed to\b)/i.test(text);
  }
  if (typeof toolResponse === "string") {
    const text = stripVerifySection(toolResponse);
    return /(?:target not found|no match|aborted atomic|could not find|mismatch|error:|hunk\[\d+\].*failed|\bfailed to\b)/i.test(text);
  }
  return false;
}

async function main() {
  const payload = await readHookStdin();
  const ctx = resolveHookContext(payload);
  const cfg = getEffectiveConfig();

  if (ctx.toolInput?.dryRun === true || isCancelledResponse(ctx.toolResponse, payload)) {
    if (isCancelledResponse(ctx.toolResponse, payload)) {
      logDiag("hook", "post_tool_cancelled", { tool: ctx.toolName, sessionId: ctx.sessionId }, { config: cfg });
    }
    writeHookOutput({});
    return;
  }

  const paths = extractEditedPaths(ctx.toolInput, ctx.cwd);
  if (paths.length === 0) {
    writeHookOutput({});
    return;
  }

  let store;
  try {
    store = new StateStore({ hookMode: true });
    const failed = isFailedResponse(ctx.toolResponse, payload);
    for (const absPath of paths) {
      if (failed) {
        store.unlockFileReadForFailedEdit(ctx.sessionId, absPath);
      } else {
        store.invalidateFileRead(ctx.sessionId, absPath);
      }
    }
    logDiag(
      "hook",
      "post_tool_cache_sync",
      {
        tool: ctx.toolName,
        sessionId: ctx.sessionId,
        action: failed ? "unlock" : "invalidate",
        fileCount: paths.length,
        firstFile: path.basename(paths[0])
      },
      { config: cfg }
    );
    writeHookOutput({});
  } catch (err) {
    logDiagError("hook", "post_tool_use_error", err, { tool: ctx.toolName }, { config: cfg });
    writeHookOutput({});
  } finally {
    if (store) store.close();
  }
}

main();
