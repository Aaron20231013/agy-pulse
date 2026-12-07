import { logDiagError } from "../core/diag-log.mjs";
import { normalizeUserPath } from "../core/security.mjs";
import { StateStore } from "../core/state-db.mjs";
import { readHookStdin, resolveHookContext, writeHookOutput } from "./runtime.mjs";

function extractEditedPaths(toolInput, cwd) {
  const paths = new Set();
  if (!toolInput || typeof toolInput !== "object") return [];
  for (const key of ["Path", "path", "TargetFile", "targetFile", "AbsolutePath"]) {
    if (typeof toolInput[key] === "string" && toolInput[key].trim()) {
      const norm = normalizeUserPath(toolInput[key], cwd);
      if (norm) paths.add(norm);
    }
  }
  if (Array.isArray(toolInput.edits)) {
    const base = typeof toolInput.cwd === "string" && toolInput.cwd.trim() ? toolInput.cwd : cwd;
    for (const item of toolInput.edits) {
      if (item && typeof item.path === "string" && item.path.trim()) {
        const norm = normalizeUserPath(item.path, base);
        if (norm) paths.add(norm);
      }
    }
  }
  return [...paths];
}

function isFailedResponse(toolResponse, raw) {
  if (raw?.is_error || raw?.isError || raw?.error) return true;
  if (!toolResponse) return false;
  if (typeof toolResponse === "object") {
    if (toolResponse.isError || toolResponse.error || toolResponse.ok === false) return true;
    const text = JSON.stringify(toolResponse);
    return /(?:target not found|no match|failed|aborted atomic|could not find|mismatch)/i.test(text);
  }
  if (typeof toolResponse === "string") {
    return /(?:target not found|no match|failed|aborted atomic|could not find|mismatch|error:)/i.test(toolResponse);
  }
  return false;
}

async function main() {
  const payload = await readHookStdin();
  const ctx = resolveHookContext(payload);

  if (ctx.toolInput?.dryRun === true || payload?.cancelled === true) {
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
    writeHookOutput({});
  } catch (err) {
    logDiagError("hook", "post_tool_use_error", err, { tool: ctx.toolName });
    writeHookOutput({});
  } finally {
    if (store) store.close();
  }
}

main();
