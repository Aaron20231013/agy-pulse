import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(THIS_DIR, "..", "..", "package.json");
const FALLBACK_VERSION = "1.3.13";

function loadPackageVersion() {
  try {
    const raw = fs.readFileSync(PKG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    const ver = String(parsed?.version || "").trim();
    if (ver) return ver;
  } catch {}
  return FALLBACK_VERSION;
}

/**
 * Format a semver string into a compact display label:
 * - "1.2.0" -> "v1.2"
 * - "1.2.3" -> "v1.2.3"
 * - "1.2.0-beta.1" -> "v1.2.0-beta.1"
 */
export function formatVersionLabel(ver = APP_VERSION) {
  const clean = String(ver || FALLBACK_VERSION).trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(clean);
  if (!m) return clean ? `v${clean}` : `v${FALLBACK_VERSION}`;
  const [, major, minor, patch, suffix] = m;
  if (patch === "0" && !suffix) return `v${major}.${minor}`;
  return `v${major}.${minor}.${patch}${suffix}`;
}

export const APP_VERSION = loadPackageVersion();
export const APP_VERSION_LABEL = formatVersionLabel(APP_VERSION);
