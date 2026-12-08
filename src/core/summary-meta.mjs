import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logDiag } from "./diag-log.mjs";
import { createLruCache, getFileStamp, isPathInsideDir, resolveHomeDir } from "./fs-utils.mjs";
import { isSafeConversationId, isUncPath } from "./security.mjs";
import { getDatabaseSync } from "./state-db.mjs";

export function resolveAntigravityRoot(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR,
    env.AGY_APP_DATA_DIR,
    env.ANTIGRAVITY_GEMINI_DIR ? path.join(env.ANTIGRAVITY_GEMINI_DIR, "antigravity") : "",
    env.GEMINI_HOME ? path.join(env.GEMINI_HOME, ".gemini", "antigravity") : "",
    env.GEMINI_HOME ? path.join(env.GEMINI_HOME, "antigravity") : ""
  ].filter((c) => c && !isUncPath(c));

  for (const c of candidates) {
    const resolved = path.resolve(c);
    if (!isUncPath(resolved) && fs.existsSync(resolved)) return resolved;
  }

  return path.join(resolveHomeDir(env), ".gemini", "antigravity");
}

function decodeWorkspaceUri(raw) {
  if (!raw || typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  let first = "";
  if (trimmed.startsWith("[") || trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        first = String(parsed.find((x) => typeof x === "string" && x.trim()) || "").trim();
      } else if (typeof parsed === "string") {
        first = parsed.trim();
      }
    } catch {}
  }

  if (!first) {
    first =
      trimmed
        .split(/[\n,\s]+/)
        .map((s) => s.replace(/^[[("']+|[\])"']+$/g, "").trim())
        .find(Boolean) || "";
  }
  if (!first) return "";

  if (/^file:\/\//i.test(first)) {
    try {
      return fileURLToPath(first);
    } catch {
      const stripped = first.replace(/^file:\/\//i, "");
      try {
        return decodeURIComponent(stripped);
      } catch {
        return stripped;
      }
    }
  }
  return first;
}

function decodePbtxtString(raw) {
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next >= "0" && next <= "7") {
        let oct = next;
        let step = 1;
        while (step < 3 && i + 1 + step < raw.length && raw[i + 1 + step] >= "0" && raw[i + 1 + step] <= "7") {
          oct += raw[i + 1 + step];
          step += 1;
        }
        bytes.push(parseInt(oct, 8) & 0xff);
        i += step;
        continue;
      }
      if (next === "x" && /^[0-9a-fA-F]{2}/.test(raw.slice(i + 2, i + 4))) {
        bytes.push(parseInt(raw.slice(i + 2, i + 4), 16));
        i += 3;
        continue;
      }
      const esc = { n: 0x0a, r: 0x0d, t: 0x09, '"': 0x22, "'": 0x27, "\\": 0x5c }[next];
      if (esc !== undefined) {
        bytes.push(esc);
        i += 1;
        continue;
      }
    }
    // Preserve UTF-16 surrogate pairs (e.g. Emoji) instead of encoding lone surrogates as U+FFFD
    let ch = raw[i];
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < raw.length) {
      const nextCode = raw.charCodeAt(i + 1);
      if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        ch = raw.slice(i, i + 2);
        i += 1;
      }
    }
    const chBytes = Buffer.from(ch, "utf8");
    for (const b of chBytes) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

function readPbtxtTitle(root, convId) {
  if (!isSafeConversationId(convId)) return "";
  try {
    const annDir = path.join(root, "annotations");
    const pbPath = path.join(annDir, `${convId}.pbtxt`);
    if (!fs.existsSync(pbPath) || !isPathInsideDir(annDir, pbPath)) return "";
    const text = fs.readFileSync(pbPath, "utf8").slice(0, 4096);
    const m = /title\s*:\s*"((?:\\.|[^"\\])*)"/.exec(text);
    if (!m) return "";
    return decodePbtxtString(m[1]).trim();
  } catch {
    return "";
  }
}

const SUBAGENT_HEAD_CACHE_MAX = 64;
const RECENT_MAIN_CACHE_MAX = 8;
const CONV_META_CACHE_MAX = 48;
const CHILD_IDS_CACHE_MAX = 24;

const subagentHeadCache = createLruCache(SUBAGENT_HEAD_CACHE_MAX);
const recentMainCache = createLruCache(RECENT_MAIN_CACHE_MAX);
const convMetaCache = createLruCache(CONV_META_CACHE_MAX);
const childIdsCache = createLruCache(CHILD_IDS_CACHE_MAX);
const schemaColsCache = createLruCache(8);

export function getSummariesDbStamp(root) {
  if (!root) return "";
  const dbPath = path.join(root, "conversation_summaries.db");
  const mainStamp = getFileStamp(dbPath);
  if (!mainStamp) return "";
  const walStamp = getFileStamp(`${dbPath}-wal`);
  return walStamp ? `${mainStamp}|${walStamp}` : mainStamp;
}

export function getSummariesDbStampForEnv(env = process.env) {
  return getSummariesDbStamp(resolveAntigravityRoot(env));
}

export function detectSubagentFromTranscriptHead(transcriptPath, { env = process.env, dataDir = null } = {}) {
  const emptyResult = { isSubagent: false, parentConversationId: "", hasHumanInput: false, hasNonSdkLine: false };
  const stamp = getFileStamp(transcriptPath);
  if (!stamp) return { ...emptyResult };
  const cacheKey = `${transcriptPath}|${stamp}`;
  const cached = subagentHeadCache.get(cacheKey);
  if (cached) return { ...cached };

  let result = { ...emptyResult };
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.allocUnsafe(16384);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      if (bytes > 0) {
        const lines = buf
          .subarray(0, bytes)
          .toString("utf8")
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .slice(0, 8);
        for (const rawLine of lines) {
          let parsed = false;
          try {
            const entry = JSON.parse(rawLine);
            parsed = true;
            const src = String(entry?.source || "");
            const typ = String(entry?.type || "");
            // Skip SessionStart / SDK hook-injected SYSTEM_MESSAGE steps so subagent
            // sender lines pushed to step_index >= 1 are still inspected.
            if (src === "SYSTEM_SDK") continue;
            result.hasNonSdkLine = true;
            if (src === "USER" || src === "USER_EXPLICIT" || typ === "USER_INPUT") {
              result.hasHumanInput = true;
              break;
            }
            if (src === "SYSTEM" && typ === "SYSTEM_MESSAGE") {
              const content = String(entry.content || "");
              const m = /sender=([^\s\]]{4,128})/i.exec(content);
              if (m && m[1].toLowerCase() !== "system") {
                result.isSubagent = true;
                result.parentConversationId = m[1];
                break;
              } else if (/\[Message\]/.test(content) && /recipient=/.test(content) && !/sender=system\b/i.test(content)) {
                result.isSubagent = true;
                break;
              }
            }
          } catch {
            // Fallback when a line exceeds the 16KB head read buffer (e.g. long subagent prompt or user input)
            if (!parsed) {
              if (/"source"\s*:\s*"SYSTEM_SDK"/.test(rawLine)) continue;
              if (/"type"\s*:\s*"USER_INPUT"/.test(rawLine) || /"source"\s*:\s*"USER(?:_EXPLICIT)?"/.test(rawLine)) {
                result.hasNonSdkLine = true;
                result.hasHumanInput = true;
                break;
              }
              if (/"source"\s*:\s*"SYSTEM"/.test(rawLine) && /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(rawLine)) {
                result.hasNonSdkLine = true;
                const m = /sender=([^\s\]"\\]{4,128})/i.exec(rawLine);
                if (m && m[1].toLowerCase() !== "system") {
                  result.isSubagent = true;
                  result.parentConversationId = m[1];
                } else if (/\[Message\]/.test(rawLine) && /recipient=/.test(rawLine) && !/sender=system\b/i.test(rawLine)) {
                  result.isSubagent = true;
                }
                if (result.isSubagent) {
                  logDiag(
                    "meta",
                    "subagent_head_fallback_match",
                    {
                      transcript: path.basename(transcriptPath),
                      parentConversationId: result.parentConversationId,
                      headBytes: bytes
                    },
                    { env, dataDir }
                  );
                  break;
                }
              }
            }
          }
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  subagentHeadCache.set(cacheKey, result);
  return { ...result };
}

function openSummariesDb(root) {
  const dbPath = path.join(root, "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return null;
  try {
    const DatabaseSync = getDatabaseSync();
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
    try {
      db.exec("PRAGMA cache_size = -1024; PRAGMA mmap_size = 0;");
    } catch {}
    return db;
  } catch {
    return null;
  }
}

function getSummariesCols(db, root, dbStamp) {
  const key = `${root}|${dbStamp}`;
  const cached = schemaColsCache.get(key);
  if (cached) return cached;
  const cols = new Set();
  try {
    for (const r of db.prepare("PRAGMA table_info(conversation_summaries)").all()) {
      if (r?.name) cols.add(String(r.name));
    }
  } catch {}
  schemaColsCache.set(key, cols);
  return cols;
}

export function readConversationMeta(convId, { env = process.env, dataDir = null, transcriptPath = "" } = {}) {
  const id = String(convId || "").trim();
  const empty = {
    conversationId: id,
    title: "",
    workspacePath: "",
    workspaceName: "",
    status: "",
    isSubagent: false,
    parentConversationId: "",
    nestingDepth: 0,
    lastUserInputAtMs: 0,
    foundInSummaries: false,
    verifiedMain: false
  };
  if (!isSafeConversationId(id)) return empty;

  const root = resolveAntigravityRoot(env);
  const dbStamp = getSummariesDbStamp(root);
  const pbStamp = getFileStamp(path.join(root, "annotations", `${id}.pbtxt`));
  const tStamp = transcriptPath ? getFileStamp(transcriptPath) : "";
  const cacheKey = `${root}|${id}|${dbStamp}|${pbStamp}|${tStamp}`;
  const cached = convMetaCache.get(cacheKey);
  if (cached) return { ...cached };

  const out = { ...empty };

  const db = dbStamp ? openSummariesDb(root) : null;
  if (db) {
    try {
      const cols = getSummariesCols(db, root, dbStamp);
      const sel = [
        cols.has("title") ? "title" : "'' AS title",
        cols.has("workspace_uris") ? "workspace_uris" : "'' AS workspace_uris",
        cols.has("status") ? "status" : "'' AS status",
        cols.has("agent_name") ? "agent_name" : "'' AS agent_name",
        cols.has("parent_conversation_id") ? "parent_conversation_id" : "'' AS parent_conversation_id",
        cols.has("nesting_depth") ? "nesting_depth" : "0 AS nesting_depth",
        cols.has("last_user_input_time") ? "last_user_input_time" : "'' AS last_user_input_time"
      ].join(", ");
      const row = db.prepare(`SELECT ${sel} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`).get(id);
      if (row) {
        out.foundInSummaries = true;
        out.title = String(row.title || "").trim();
        out.workspacePath = decodeWorkspaceUri(String(row.workspace_uris || ""));
        out.workspaceName = out.workspacePath ? path.basename(out.workspacePath) : "";
        out.status = String(row.status || "");
        const agentName = String(row.agent_name || "").trim();
        out.parentConversationId = String(row.parent_conversation_id || "").trim();
        out.nestingDepth = Number(row.nesting_depth || 0);
        out.lastUserInputAtMs = parseSqlDateMs(String(row.last_user_input_time || ""));
        if (out.parentConversationId || out.nestingDepth > 0 || agentName) {
          out.isSubagent = true;
        }
      }
      if (!out.parentConversationId) {
        try {
          const pRow = db
            .prepare("SELECT parent_id FROM conversation_parents WHERE conversation_id = ? LIMIT 1")
            .get(id);
          if (pRow?.parent_id) {
            out.parentConversationId = String(pRow.parent_id).trim();
            out.isSubagent = true;
          }
        } catch {}
      }
    } catch {
    } finally {
      try {
        db.close();
      } catch {}
    }
  }

  if (!out.title && pbStamp) {
    out.title = readPbtxtTitle(root, id);
  }

  let headHasHumanInput = false;
  if (!out.isSubagent && tStamp) {
    const head = detectSubagentFromTranscriptHead(transcriptPath, { env, dataDir });
    if (head.isSubagent) {
      out.isSubagent = true;
      if (head.parentConversationId && !out.parentConversationId) {
        out.parentConversationId = head.parentConversationId;
      }
    } else if (head.hasHumanInput) {
      headHasHumanInput = true;
    }
  }
  if (!out.isSubagent && (headHasHumanInput || (out.foundInSummaries && out.lastUserInputAtMs > 0))) {
    out.verifiedMain = true;
  }

  convMetaCache.set(cacheKey, out);
  return { ...out };
}

export function listChildConversationIds(parentConvId, { env = process.env } = {}) {
  const id = String(parentConvId || "").trim();
  if (!isSafeConversationId(id)) return [];
  const root = resolveAntigravityRoot(env);
  const dbStamp = getSummariesDbStamp(root);
  if (!dbStamp) return [];
  const cacheKey = `${root}|${id}|${dbStamp}`;
  const cached = childIdsCache.get(cacheKey);
  if (cached) return [...cached];

  const db = openSummariesDb(root);
  if (!db) return [];
  const children = new Set();
  try {
    try {
      const rows = db
        .prepare("SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?")
        .all(id);
      for (const r of rows) {
        if (r?.conversation_id) children.add(String(r.conversation_id));
      }
    } catch {}
    try {
      const rows = db
        .prepare("SELECT conversation_id FROM conversation_parents WHERE parent_id = ?")
        .all(id);
      for (const r of rows) {
        if (r?.conversation_id) children.add(String(r.conversation_id));
      }
    } catch {}
  } finally {
    try {
      db.close();
    } catch {}
  }
  const list = [...children];
  childIdsCache.set(cacheKey, list);
  return [...list];
}

function parseSqlDateMs(raw) {
  if (!raw || typeof raw !== "string") return 0;
  const s = raw.trim();
  if (!s || s.startsWith("0001-01-01")) return 0;
  const iso = s.includes("T") ? s : s.replace(" ", "T");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * Lists recent main (non-subagent) conversations that have a local transcript.jsonl,
 * ordered by latest genuine user input time (falling back to last modified time).
 */
export function listRecentMainConversations({ limit = 6, env = process.env, dataDir = null } = {}) {
  const root = resolveAntigravityRoot(env);
  const brainDir = path.join(root, "brain");
  const maxItems = Math.max(1, Math.min(20, Number(limit) || 6));
  const dbStamp = getSummariesDbStamp(root);
  const brainStamp = getFileStamp(brainDir);
  if (dbStamp) {
    const cacheKey = `${root}|${maxItems}|${dbStamp}|${brainStamp}`;
    const cached = recentMainCache.get(cacheKey);
    if (cached) return cached.slice();
  }

  const items = [];
  const seen = new Set();

  const db = dbStamp ? openSummariesDb(root) : null;
  if (db) {
    try {
      const cols = getSummariesCols(db, root, dbStamp);
      const sel = [
        "conversation_id",
        cols.has("title") ? "title" : "'' AS title",
        cols.has("workspace_uris") ? "workspace_uris" : "'' AS workspace_uris",
        cols.has("status") ? "status" : "'' AS status",
        cols.has("last_modified_time") ? "last_modified_time" : "'' AS last_modified_time",
        cols.has("last_user_input_time") ? "last_user_input_time" : "'' AS last_user_input_time"
      ].join(", ");
      const whereParts = ["1=1"];
      if (cols.has("parent_conversation_id")) whereParts.push("(parent_conversation_id IS NULL OR parent_conversation_id = '')");
      if (cols.has("agent_name")) whereParts.push("(agent_name IS NULL OR agent_name = '')");
      if (cols.has("nesting_depth")) whereParts.push("COALESCE(nesting_depth, 0) = 0");
      if (cols.has("killed")) whereParts.push("COALESCE(killed, 0) = 0");
      const orderParts = [];
      if (cols.has("last_user_input_time")) orderParts.push("last_user_input_time DESC");
      if (cols.has("last_modified_time")) orderParts.push("last_modified_time DESC");
      const orderSql = orderParts.length > 0 ? `ORDER BY ${orderParts.join(", ")}` : "";
      const rows = db
        .prepare(`SELECT ${sel} FROM conversation_summaries WHERE ${whereParts.join(" AND ")} ${orderSql} LIMIT ?`)
        .all(maxItems * 4);
      for (const row of rows) {
        const id = String(row.conversation_id || "").trim();
        if (!isSafeConversationId(id) || seen.has(id)) continue;
        const tPath = path.join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
        if (!fs.existsSync(tPath) || !isPathInsideDir(brainDir, tPath)) continue;
        const head = detectSubagentFromTranscriptHead(tPath, { env, dataDir });
        if (head.isSubagent) continue;
        seen.add(id);
        const wsPath = decodeWorkspaceUri(String(row.workspace_uris || ""));
        let title = String(row.title || "").trim();
        if (!title) title = readPbtxtTitle(root, id);
        items.push({
          conversationId: id,
          title,
          workspacePath: wsPath,
          workspaceName: wsPath ? path.basename(wsPath) : "",
          status: String(row.status || ""),
          lastUserInputAtMs: parseSqlDateMs(String(row.last_user_input_time || "")),
          lastModifiedAtMs: parseSqlDateMs(String(row.last_modified_time || "")),
          transcriptPath: tPath
        });
        if (items.length >= maxItems) break;
      }
    } catch {
    } finally {
      try {
        db.close();
      } catch {}
    }
  }

  if (items.length > 0) {
    if (dbStamp) {
      recentMainCache.set(`${root}|${maxItems}|${dbStamp}|${brainStamp}`, items);
    }
    return items.slice();
  }

  // Fallback when conversation_summaries.db is absent (e.g., isolated sandboxes)
  if (!fs.existsSync(brainDir)) return [];
  const scanned = [];
  try {
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || !isSafeConversationId(ent.name)) continue;
      const tPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        if (!isPathInsideDir(brainDir, tPath)) continue;
        const st = fs.statSync(tPath);
        const head = detectSubagentFromTranscriptHead(tPath, { env, dataDir });
        if (head.isSubagent) continue;
        scanned.push({
          conversationId: ent.name,
          title: readPbtxtTitle(root, ent.name),
          workspacePath: "",
          workspaceName: "",
          status: "",
          lastUserInputAtMs: 0,
          lastModifiedAtMs: st.mtimeMs,
          transcriptPath: tPath
        });
      } catch {}
    }
  } catch {}
  scanned.sort((a, b) => b.lastModifiedAtMs - a.lastModifiedAtMs);
  return scanned.slice(0, maxItems);
}
