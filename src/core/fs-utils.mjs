import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function resolveHomeDir(env = process.env) {
  return process.platform === "win32"
    ? env.USERPROFILE || env.HOME || os.homedir()
    : env.HOME || os.homedir();
}

/**
 * Resolves symlinks via fs.realpathSync.native even when the leaf path does not exist yet,
 * by walking up to the nearest existing ancestor and re-appending remaining segments.
 */
export function resolveRealPathWithAncestors(absPath) {
  const resolved = path.resolve(String(absPath || ""));
  if (!resolved) return "";
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const suffix = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      suffix.unshift(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = fs.realpathSync.native(cur);
        return path.join(realAncestor, ...suffix);
      } catch {}
    }
  }
}

export function normalizePathKey(p) {
  if (!p || typeof p !== "string") return "";
  const real = resolveRealPathWithAncestors(p);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

export function isPathInsideDir(parentDir, targetPath, { allowSame = false } = {}) {
  if (!parentDir || !targetPath) return false;
  const a = normalizePathKey(parentDir);
  const b = normalizePathKey(targetPath);
  if (!a || !b) return false;
  if (a === b) return Boolean(allowSame);
  const rel = path.relative(a, b);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function fileVersionFromStat(st) {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

export function getFileStamp(filePath) {
  if (!filePath) return "";
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}

/**
 * Atomic file write via same-directory temp file + rename.
 * Only falls back to direct write when Windows rename fails with EPERM/EBUSY/EACCES,
 * never when writing the temp file itself fails (e.g. ENOSPC).
 */
export function writeFileAtomicSync(filePath, content, { mode = null, encoding = "utf8" } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const suffix = Math.random().toString(36).slice(2, 8);
  const tmpPath = `${filePath}.agy-tmp-${process.pid}-${Date.now()}-${suffix}`;
  try {
    fs.writeFileSync(tmpPath, content, encoding);
    if (mode !== null && mode !== undefined && process.platform !== "win32") {
      try {
        fs.chmodSync(tmpPath, mode);
      } catch {}
    }
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (renameErr) {
      if (
        process.platform === "win32" &&
        renameErr &&
        (renameErr.code === "EPERM" || renameErr.code === "EBUSY" || renameErr.code === "EACCES")
      ) {
        fs.writeFileSync(filePath, content, encoding);
      } else {
        throw renameErr;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
}

export function createLruCache(maxSize = 32) {
  const limit = Math.max(1, Number(maxSize) || 32);
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const val = map.get(key);
      map.delete(key);
      map.set(key, val);
      return val;
    },
    set(key, val) {
      if (map.has(key)) map.delete(key);
      map.set(key, val);
      while (map.size > limit) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      return val;
    },
    has(key) {
      return map.has(key);
    },
    delete(key) {
      return map.delete(key);
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    }
  };
}

export function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fileURLToPath(metaUrl);
    return normalizePathKey(process.argv[1]) === normalizePathKey(selfPath);
  } catch {
    return false;
  }
}
