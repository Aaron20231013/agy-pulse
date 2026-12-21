import fs from "node:fs";
import path from "node:path";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { writeFileAtomicSync } from "../core/fs-utils.mjs";
import { detectSensitiveFile, normalizeUserPath } from "../core/security.mjs";
import { executeRunChecks } from "./run-checks.mjs";

function applyHunksToContent(original, hunks = []) {
  let content = original;
  let totalReplacements = 0;

  for (let i = 0; i < hunks.length; i++) {
    const h = hunks[i];
    if (typeof h?.target !== "string" || !h.target) {
      return { ok: false, error: `hunk[${i}] target is empty` };
    }
    if (typeof h.replacement !== "string" || (h.replaceAll !== undefined && typeof h.replaceAll !== "boolean")) {
      return { ok: false, error: `hunk[${i}] expected string replacement and optional boolean replaceAll` };
    }
    const target = h.target.replace(/\r\n/g, "\n");
    const replacement = h.replacement.replace(/\r\n/g, "\n");
    const normalized = content.replace(/\r\n/g, "\n");
    let match = normalized.indexOf(target);
    if (match === -1) return { ok: false, error: `hunk[${i}] target not found` };
    if (!h.replaceAll && normalized.indexOf(target, match + 1) !== -1) {
      return { ok: false, error: `hunk[${i}] target matched multiple locations; add surrounding context or set replaceAll:true` };
    }

    // Translate monotonically increasing LF offsets back to original string offsets.
    // Never normalize newlines outside the matching spans.
    let extra = 0;
    let cr = content.indexOf("\r\n");
    function rawOffset(index) {
      while (cr !== -1 && cr < index + extra) {
        extra++;
        cr = content.indexOf("\r\n", cr + 2);
      }
      return index + extra;
    }
    let cursor = 0;
    const parts = [];
    // The first LF at or after the match is inside the target or ends its
    // current line. On an unterminated last line, inherit the preceding EOL.
    let nextLf = content.indexOf("\n");
    const lastLf = content.lastIndexOf("\n");
    do {
      const start = rawOffset(match);
      const end = rawOffset(match + target.length);
      if (nextLf !== -1 && nextLf < start) nextLf = content.indexOf("\n", start);
      const lf = nextLf !== -1 ? nextLf : lastLf;
      const eol = lf > 0 && content[lf - 1] === "\r" ? "\r\n" : "\n";
      parts.push(content.slice(cursor, start), replacement.replace(/\n/g, eol));
      cursor = end;
      totalReplacements++;
      match = h.replaceAll ? normalized.indexOf(target, match + target.length) : -1;
    } while (match !== -1);
    parts.push(content.slice(cursor));
    content = parts.join("");
  }
  return { ok: true, content, totalReplacements };
}

function unlockFailedPaths(store, sessionId, failedAbsPaths) {
  if (!store || failedAbsPaths.size === 0) return;
  const targetSid = sessionId || String(store.getMeta("last_active_conv", "") || "");
  if (!targetSid) return;
  for (const abs of failedAbsPaths) {
    try {
      store.unlockFileReadForFailedEdit(targetSid, abs);
    } catch {}
  }
}

export async function executeApplyEdits(args = {}, { store = null, sessionId = "", env = process.env, dataDir = "" } = {}) {
  const cwd = path.resolve(args.cwd || process.cwd());
  const edits = Array.isArray(args.edits) ? args.edits : [];
  if (edits.length === 0) {
    return { text: "Error: edits must be a non-empty array.", isError: true, failureStage: "validation", writtenCount: 0 };
  }

  if (["dryRun", "bestEffort"].some((key) => args[key] !== undefined && typeof args[key] !== "boolean")) {
    return { text: "Error: expected boolean dryRun and bestEffort.", isError: true, failureStage: "validation", writtenCount: 0 };
  }
  const dryRun = Boolean(args.dryRun);
  const bestEffort = Boolean(args.bestEffort);
  const cfg = getEffectiveConfig(env);

  const stagedMap = new Map();
  const errors = [];
  const failedAbsPaths = new Set();

  for (const edit of edits) {
    if (!edit || typeof edit.path !== "string" || !edit.path.trim()) {
      errors.push("Invalid edit entry: missing path");
      continue;
    }
    if ((edit.overwrite !== undefined && typeof edit.overwrite !== "boolean") ||
        (edit.create !== undefined && typeof edit.create !== "string") ||
        (edit.create !== undefined && edit.hunks?.length)) {
      errors.push(`${edit.path}: invalid overwrite/create or conflicting create and hunks`);
      continue;
    }
    const abs = normalizeUserPath(edit.path, cwd, env);
    const sens = detectSensitiveFile(edit.path, cwd, env);
    if (sens.sensitive && cfg.sensitiveFileGuard === "deny") {
      errors.push(`${edit.path}: blocked by sensitiveFileGuard (${sens.reason})`);
      continue;
    }

    const prevStaged = stagedMap.get(abs);
    let existsOnDisk = false;
    let fileMode = prevStaged?.fileMode ?? null;

    if (!prevStaged) {
      try {
        const st = fs.statSync(abs);
        existsOnDisk = true;
        if (!st.isFile()) {
          errors.push(`${edit.path}: target is not a regular file`);
          continue;
        }
        fileMode = st.mode & 0o777;
      } catch (statErr) {
        if (statErr?.code !== "ENOENT") {
          errors.push(`${edit.path}: unable to stat file (${statErr?.message || "stat error"})`);
          if (abs) failedAbsPaths.add(abs);
          continue;
        }
      }
    } else {
      existsOnDisk = fs.existsSync(abs);
    }
    const exists = Boolean(prevStaged) || existsOnDisk;

    if (typeof edit.create === "string") {
      if (exists && !edit.overwrite) {
        errors.push(`${edit.path}: already exists (set overwrite:true to replace)`);
        if (abs) failedAbsPaths.add(abs);
        continue;
      }
      stagedMap.set(abs, {
        abs,
        rel: path.relative(cwd, abs) || edit.path,
        content: edit.create,
        mode: exists ? "overwrite" : "create",
        count: (prevStaged?.count || 0) + 1,
        fileMode
      });
      continue;
    }

    if (!exists) {
      errors.push(`${edit.path}: file not found`);
      if (abs) failedAbsPaths.add(abs);
      continue;
    }
    const hunks = Array.isArray(edit.hunks) ? edit.hunks : [];
    if (hunks.length === 0) {
      errors.push(`${edit.path}: hunks must be non-empty when not creating a file`);
      if (abs) failedAbsPaths.add(abs);
      continue;
    }
    let orig;
    try {
      orig = prevStaged ? prevStaged.content : fs.readFileSync(abs, "utf8");
    } catch (readErr) {
      errors.push(`${edit.path}: unable to read file (${readErr?.message || "read error"})`);
      if (abs) failedAbsPaths.add(abs);
      continue;
    }
    const res = applyHunksToContent(orig, hunks);
    if (!res.ok) {
      errors.push(`${edit.path}: ${res.error}`);
      if (abs) failedAbsPaths.add(abs);
      continue;
    }
    stagedMap.set(abs, {
      abs,
      rel: path.relative(cwd, abs) || edit.path,
      content: res.content,
      mode: prevStaged?.mode || "edit",
      count: (prevStaged?.count || 0) + res.totalReplacements,
      fileMode
    });
  }

  const staged = [...stagedMap.values()];

  if (errors.length > 0 && !bestEffort) {
    if (!dryRun) unlockFailedPaths(store, sessionId, failedAbsPaths);
    return {
      text: `Aborted atomic apply_edits (0 files modified):\n- ${errors.join("\n- ")}`,
      isError: true, failureStage: "validation", writtenCount: 0
    };
  }

  const summary = [];
  const writtenBackups = [];
  try {
    for (const item of staged) {
      if (!dryRun) {
        const existedBefore = fs.existsSync(item.abs);
        const origBuf = existedBefore ? fs.readFileSync(item.abs) : null;
        const backupRecord = { abs: item.abs, existedBefore, origBuf, fileMode: item.fileMode };
        writtenBackups.push(backupRecord);
        writeFileAtomicSync(item.abs, item.content, { mode: item.fileMode });
      }
      summary.push(`${dryRun ? "[dryRun] " : ""}${item.mode} ${item.rel} (${item.count} change${item.count === 1 ? "" : "s"})`);
    }
  } catch (writeErr) {
    // Roll back previously committed files so multi-file apply_edits stays atomic
    for (let i = writtenBackups.length - 1; i >= 0; i--) {
      const bk = writtenBackups[i];
      try {
        if (bk.existedBefore && bk.origBuf !== null) {
          fs.writeFileSync(bk.abs, bk.origBuf);
          if (bk.fileMode !== null && process.platform !== "win32") fs.chmodSync(bk.abs, bk.fileMode);
        } else {
          fs.rmSync(bk.abs, { force: true });
        }
      } catch {}
    }
    logDiagError(
      "mcp",
      "apply_edits_rollback",
      writeErr,
      {
        rolledBackCount: writtenBackups.length,
        sessionId: sessionId || ""
      },
      { config: cfg, env, dataDir }
    );
    return {
      text: `Aborted atomic apply_edits during write (rolled back ${writtenBackups.length} file(s)): ${writeErr?.message || String(writeErr)}`,
      isError: true, failureStage: "write", writtenCount: 0
    };
  }

  if (!dryRun && store) {
    const targetSid = sessionId || String(store.getMeta("last_active_conv", "") || "");
    if (targetSid) {
      if (writtenBackups.length > 0) {
        for (const bk of writtenBackups) {
          try {
            store.invalidateFileRead(targetSid, bk.abs);
          } catch {}
        }
        logDiag(
          "mcp",
          "apply_edits_cache_invalidated",
          {
            sessionId: targetSid,
            fileCount: writtenBackups.length
          },
          { config: cfg, env, dataDir }
        );
      }
      if (failedAbsPaths.size > 0) {
        unlockFailedPaths(store, targetSid, failedAbsPaths);
      }
    }
  }

  if (errors.length > 0) {
    summary.push(`Skipped (${errors.length}): ${errors.join("; ")}`);
  }

  let verifyText = "";
  let verifyFailed = false;
  let verifyMetrics = {};
  if (!dryRun && args.verify && staged.length > 0) {
    const verifyCmd = typeof args.verify === "string" ? args.verify : args.verify.command;
    const rawVerifyCwd =
      (typeof args.verify === "object" && args.verify?.cwd) ||
      (typeof args.verifyCwd === "string" && args.verifyCwd.trim()) ||
      "";
    const verifyCwd = rawVerifyCwd ? path.resolve(cwd, rawVerifyCwd) : cwd;
    if (verifyCmd) {
      const maxVerifyChars = Math.min(7500, Math.max(512, Number(args.maxVerifyChars || 4000)));
      const rawTimeout = (typeof args.verify === "object" && args.verify?.timeoutSec) || args.verifyTimeoutSec || 45;
      const timeoutSec = Math.min(170, Math.max(2, Number(rawTimeout)));
      const checkRes = await executeRunChecks(
        {
          cwd: verifyCwd,
          commands: [{ name: "verify", command: verifyCmd, timeoutSec }],
          maxChars: maxVerifyChars,
          outputMode: "compact"
        },
        { env }
      );
      verifyFailed = Boolean(checkRes.failedCount > 0);
      verifyMetrics = {
        rawBytes: checkRes.rawBytes,
        savingsRawBytes: checkRes.savingsRawBytes,
        returnedBytes: checkRes.returnedBytes,
        truncated: checkRes.truncated,
        failedCount: checkRes.failedCount,
        timeoutCount: checkRes.timeoutCount,
        budgetBytes: checkRes.budgetBytes
      };
      verifyText = `\n\n--- Verify ---\n${checkRes.text}`;
      if (verifyFailed) summary.unshift(`Verification failed after writing ${writtenBackups.length} file(s). Changes remain on disk.`);
    }
  }

  const allEditsFailed = staged.length === 0 && errors.length > 0;
  return {
    text: `${summary.join("\n")}${verifyText}`,
    isError: allEditsFailed || verifyFailed,
    failureStage: verifyFailed ? "verify" : allEditsFailed ? "validation" : errors.length ? "partial" : "",
    writtenCount: writtenBackups.length,
    verifyFailed,
    ...verifyMetrics
  };
}
