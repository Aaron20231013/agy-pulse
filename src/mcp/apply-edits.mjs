import fs from "node:fs";
import path from "node:path";
import { getEffectiveConfig } from "../core/config.mjs";
import { logDiag, logDiagError } from "../core/diag-log.mjs";
import { detectSensitiveFile, normalizeUserPath } from "../core/security.mjs";
import { executeRunChecks } from "./run-checks.mjs";

function isMajorityCrlf(text) {
  let crlf = 0;
  let lfOnly = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      if (i > 0 && text[i - 1] === "\r") crlf += 1;
      else lfOnly += 1;
    }
  }
  return crlf > 0 && crlf >= lfOnly;
}

function applyHunksToContent(original, hunks = []) {
  const isCrlf = isMajorityCrlf(original);
  let content = isCrlf ? original.replace(/\r\n/g, "\n") : original;
  let totalReplacements = 0;

  for (let i = 0; i < hunks.length; i++) {
    const h = hunks[i];
    const target = typeof h?.target === "string" ? (isCrlf ? h.target.replace(/\r\n/g, "\n") : h.target) : "";
    const replacement = typeof h?.replacement === "string" ? (isCrlf ? h.replacement.replace(/\r\n/g, "\n") : h.replacement) : "";
    if (!target) {
      return { ok: false, error: `hunk[${i}] target is empty` };
    }

    if (h.replaceAll) {
      const parts = content.split(target);
      if (parts.length <= 1) {
        return { ok: false, error: `hunk[${i}] target not found` };
      }
      totalReplacements += parts.length - 1;
      content = parts.join(replacement);
      continue;
    }

    const first = content.indexOf(target);
    if (first === -1) {
      return { ok: false, error: `hunk[${i}] target not found` };
    }
    const second = content.indexOf(target, first + target.length);
    if (second !== -1) {
      return { ok: false, error: `hunk[${i}] target matched multiple locations; add surrounding context or set replaceAll:true` };
    }
    content = content.slice(0, first) + replacement + content.slice(first + target.length);
    totalReplacements += 1;
  }

  return { ok: true, content: isCrlf ? content.replace(/\n/g, "\r\n") : content, totalReplacements };
}

export async function executeApplyEdits(args = {}, { store = null, sessionId = "" } = {}) {
  const cwd = path.resolve(args.cwd || process.cwd());
  const edits = Array.isArray(args.edits) ? args.edits : [];
  if (edits.length === 0) {
    return { text: "Error: edits must be a non-empty array.", isError: true };
  }

  const dryRun = Boolean(args.dryRun);
  const bestEffort = Boolean(args.bestEffort);
  const cfg = getEffectiveConfig();

  const stagedMap = new Map();
  const errors = [];

  for (const edit of edits) {
    if (!edit || typeof edit.path !== "string" || !edit.path.trim()) {
      errors.push("Invalid edit entry: missing path");
      continue;
    }
    const abs = normalizeUserPath(edit.path, cwd);
    const sens = detectSensitiveFile(edit.path, cwd);
    if (sens.sensitive && cfg.sensitiveFileGuard === "deny") {
      errors.push(`${edit.path}: blocked by sensitiveFileGuard (${sens.reason})`);
      continue;
    }

    const prevStaged = stagedMap.get(abs);
    const existsOnDisk = fs.existsSync(abs);
    const exists = Boolean(prevStaged) || existsOnDisk;
    let fileMode = prevStaged?.fileMode ?? null;

    if (existsOnDisk && !prevStaged) {
      const st = fs.statSync(abs);
      if (!st.isFile()) {
        errors.push(`${edit.path}: target is not a regular file`);
        continue;
      }
      fileMode = st.mode & 0o777;
    }

    if (typeof edit.create === "string") {
      if (exists && !edit.overwrite) {
        errors.push(`${edit.path}: already exists (set overwrite:true to replace)`);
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
      continue;
    }
    const hunks = Array.isArray(edit.hunks) ? edit.hunks : [];
    if (hunks.length === 0) {
      errors.push(`${edit.path}: hunks must be non-empty when not creating a file`);
      continue;
    }
    const orig = prevStaged ? prevStaged.content : fs.readFileSync(abs, "utf8");
    const res = applyHunksToContent(orig, hunks);
    if (!res.ok) {
      errors.push(`${edit.path}: ${res.error}`);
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
    return {
      text: `Aborted atomic apply_edits (0 files modified):\n- ${errors.join("\n- ")}`,
      isError: true
    };
  }

  const summary = [];
  const writtenBackups = [];
  try {
    for (const item of staged) {
      if (!dryRun) {
        const existedBefore = fs.existsSync(item.abs);
        const origBuf = existedBefore ? fs.readFileSync(item.abs) : null;
        fs.mkdirSync(path.dirname(item.abs), { recursive: true });
        const suffix = Math.random().toString(36).slice(2, 8);
        const tmp = `${item.abs}.agy-tmp-${process.pid}-${Date.now()}-${suffix}`;
        const backupRecord = { abs: item.abs, existedBefore, origBuf, fileMode: item.fileMode };
        let recorded = false;
        try {
          fs.writeFileSync(tmp, item.content, "utf8");
          if (item.fileMode !== null && process.platform !== "win32") {
            try {
              fs.chmodSync(tmp, item.fileMode);
            } catch {}
          }
          fs.renameSync(tmp, item.abs);
          writtenBackups.push(backupRecord);
          recorded = true;
        } catch {
          try {
            if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
          } catch {}
          // Record before direct write so partial/truncated writes are rolled back cleanly
          if (!recorded) {
            writtenBackups.push(backupRecord);
            recorded = true;
          }
          fs.writeFileSync(item.abs, item.content, "utf8");
        }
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
    logDiagError("mcp", "apply_edits_rollback", writeErr, {
      rolledBackCount: writtenBackups.length,
      sessionId: sessionId || ""
    });
    return {
      text: `Aborted atomic apply_edits during write (rolled back ${writtenBackups.length} file(s)): ${writeErr?.message || String(writeErr)}`,
      isError: true
    };
  }

  if (!dryRun && store && writtenBackups.length > 0) {
    const targetSid = sessionId || String(store.getMeta("last_active_conv", "") || "");
    if (targetSid) {
      for (const bk of writtenBackups) {
        try {
          store.invalidateFileRead(targetSid, bk.abs);
        } catch {}
      }
      logDiag("mcp", "apply_edits_cache_invalidated", {
        sessionId: targetSid,
        fileCount: writtenBackups.length
      });
    }
  }

  if (errors.length > 0) {
    summary.push(`Skipped (${errors.length}): ${errors.join("; ")}`);
  }

  let verifyText = "";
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
      const timeoutSec = Math.min(170, Math.max(1, Number(rawTimeout)));
      const checkRes = await executeRunChecks({
        cwd: verifyCwd,
        commands: [{ name: "verify", command: verifyCmd, timeoutSec }],
        maxChars: maxVerifyChars,
        outputMode: "compact"
      });
      verifyText = `\n\n--- Verify ---\n${checkRes.text}`;
    }
  }

  return {
    text: `${summary.join("\n")}${verifyText}`,
    isError: false
  };
}
