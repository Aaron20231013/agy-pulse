import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SECRET_PATTERNS = [
  { name: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { name: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: "github_pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "openai_key", re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "bearer_token", re: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi },
  { name: "url_credentials", re: /((?:postgres|postgresql|mysql|mongodb|redis|amqp|https?):\/\/[^/\s:@]*:)([^@\s/]{4,})(@)/gi }
];

const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\.[^/]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|credentials\.json|secrets?\.(?:json|ya?ml|toml|local\.json)|\.npmrc|\.pypirc|\.netrc|master\.key)$/i;

const SENSITIVE_PATH_SEG_RE = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker\/config\.json)(?:\/|$)/i;

export function redactSecrets(input) {
  if (typeof input !== "string" || !input) return { text: "", count: 0 };
  let text = input;
  let count = 0;
  for (const { re, name } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (name === "bearer_token") {
      text = text.replace(re, (_, prefix) => {
        count += 1;
        return `${prefix}[REDACTED]`;
      });
    } else if (name === "url_credentials") {
      text = text.replace(re, (_, p1, _secret, p3) => {
        count += 1;
        return `${p1}[REDACTED]${p3}`;
      });
    } else {
      text = text.replace(re, () => {
        count += 1;
        return "[REDACTED]";
      });
    }
  }
  return { text, count };
}

export function normalizeUserPath(rawPath, cwd = process.cwd()) {
  if (typeof rawPath !== "string") return "";
  let s = rawPath.trim();
  if (!s) return "";
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = s.replace(/^file:\/\//i, "");
    }
  }
  if (s === "~") {
    s = os.homedir();
  } else if (s.startsWith("~/") || s.startsWith("~\\")) {
    s = path.join(os.homedir(), s.slice(2));
  }
  const abs = path.isAbsolute(s) ? path.resolve(s) : path.resolve(cwd || process.cwd(), s);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

export function detectSensitiveFile(rawPath, cwd = process.cwd()) {
  const normalized = normalizeUserPath(rawPath, cwd);
  if (!normalized) return { sensitive: false, reason: "" };
  const slashPath = normalized.replace(/\\/g, "/");
  const base = path.posix.basename(slashPath);
  if (SENSITIVE_BASENAME_RE.test(base) && !/\.example$|\.sample$|\.template$/i.test(base)) {
    return { sensitive: true, reason: `sensitive file (${base})`, path: normalized };
  }
  if (SENSITIVE_PATH_SEG_RE.test(slashPath)) {
    return { sensitive: true, reason: "sensitive credential directory", path: normalized };
  }
  if (/\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(base)) {
    return { sensitive: true, reason: `key material (${base})`, path: normalized };
  }
  return { sensitive: false, reason: "", path: normalized };
}
