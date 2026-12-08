import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHomeDir, resolveRealPathWithAncestors } from "./fs-utils.mjs";

const SECRET_PATTERNS = [
  { name: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { name: "github_token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: "github_pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "openai_key", re: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: "stripe_key", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g },
  { name: "slack_token", re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { name: "hf_token", re: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { name: "npm_token", re: /\bnpm_[A-Za-z0-9]{20,}\b/g },
  { name: "pypi_token", re: /\bpypi-[A-Za-z0-9_-]{20,}\b/g },
  { name: "google_api_key", re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: "aws_access_key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { name: "bearer_token", re: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi },
  { name: "url_credentials", re: /((?:postgres|postgresql|mysql|mongodb|redis|amqp|https?):\/\/[^/\s:@]*:)([^@\s/]{4,})(@)/gi }
];

const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\.[^/]+)?|\.envrc|[^/]+\.env|id_(?:rsa|dsa|ecdsa|ed25519)|credentials\.json|service[_-]?account[^/]*\.json|secrets?\.(?:json|ya?ml|toml|local\.json)|\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|master\.key)$/i;

const SENSITIVE_PATH_SEG_RE = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker\/config\.json)(?:\/|$)/i;
const SAFE_CONV_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// Single source of truth for ripgrep --iglob pre-exclusions (omits .env.* so .env.example stays searchable
// while filterSensitiveRgLines accurately enforces detectSensitiveFile on every matched/context line).
export const RG_SENSITIVE_IGLOBS = Object.freeze([
  "!.env", "!*.env", "!.envrc",
  "!*.pem", "!*.key", "!*.p12", "!*.pfx", "!*.jks", "!*.keystore", "!master.key",
  "!id_rsa", "!id_ed25519", "!id_ecdsa", "!id_dsa",
  "!credentials.json", "!service_account*.json", "!service-account*.json", "!serviceaccount*.json",
  "!secrets.json", "!secret.json", "!secrets.yml", "!secret.yml", "!secrets.yaml", "!secret.yaml",
  "!secrets.toml", "!secret.toml", "!secrets.local.json", "!secret.local.json",
  "!.npmrc", "!.pypirc", "!.netrc", "!_netrc", "!.git-credentials",
  "!**/.ssh/**", "!**/.aws/**", "!**/.gnupg/**", "!**/.kube/**", "!**/.docker/config.json"
]);

export function isSafeConversationId(id) {
  if (typeof id !== "string") return false;
  const s = id.trim();
  if (!s || s === "." || s === ".." || s.includes("..")) return false;
  return SAFE_CONV_ID_RE.test(s);
}

export function isUncPath(rawPath) {
  if (typeof rawPath !== "string") return false;
  const s = rawPath.trim();
  return /^\\\\[^?]/.test(s) || /^\/\/[^/]/.test(s) || /^\\\\\?\\UNC\\/i.test(s);
}

export function clipUtf8(str, maxBytes, suffix = "\n...[truncated by agy-pulse]") {
  const text = String(str || "");
  if (maxBytes <= 0 || Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  const buf = Buffer.from(text, "utf8");
  let end = Math.min(buf.length, budget);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, end).toString("utf8")}${suffix}`;
}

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

function resolveLexicalUserPath(rawPath, cwd = process.cwd(), env = process.env) {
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
  s = s.replace(/^\\\\\?\\(?!UNC\\)/i, "");
  if (s === "~") {
    s = resolveHomeDir(env);
  } else if (s.startsWith("~/") || s.startsWith("~\\")) {
    s = path.join(resolveHomeDir(env), s.slice(2));
  }
  return path.isAbsolute(s) ? path.resolve(s) : path.resolve(cwd || process.cwd(), s);
}

export function normalizeUserPath(rawPath, cwd = process.cwd(), env = process.env) {
  const abs = resolveLexicalUserPath(rawPath, cwd, env);
  if (!abs) return "";
  return resolveRealPathWithAncestors(abs);
}

function checkSensitiveSinglePath(candidatePath) {
  if (!candidatePath) return null;
  const slashPath = candidatePath.replace(/^\\\\\?\\/, "").replace(/\\/g, "/");
  // Strip Windows NTFS ADS (e.g. .env::$DATA) and trailing dots/spaces
  const rawBase = path.posix.basename(slashPath);
  const base = rawBase.replace(/:[^/]*$/, "").replace(/[. ]+$/, "");
  if (SENSITIVE_BASENAME_RE.test(base) && !/\.(?:example|sample|template)$/i.test(base)) {
    return { sensitive: true, reason: `sensitive file (${base})`, path: candidatePath };
  }
  if (SENSITIVE_PATH_SEG_RE.test(slashPath)) {
    return { sensitive: true, reason: "sensitive credential directory", path: candidatePath };
  }
  if (/\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(base)) {
    return { sensitive: true, reason: `key material (${base})`, path: candidatePath };
  }
  return null;
}

export function detectSensitiveFile(rawPath, cwd = process.cwd(), env = process.env) {
  const lexical = resolveLexicalUserPath(rawPath, cwd, env);
  if (!lexical) return { sensitive: false, reason: "" };
  const normalized = resolveRealPathWithAncestors(lexical);
  const hitLex = checkSensitiveSinglePath(lexical);
  if (hitLex) return { ...hitLex, path: normalized || lexical };
  if (normalized && normalized !== lexical) {
    const hitReal = checkSensitiveSinglePath(normalized);
    if (hitReal) return hitReal;
  }
  return { sensitive: false, reason: "", path: normalized || lexical };
}
