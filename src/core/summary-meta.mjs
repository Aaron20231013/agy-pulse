import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDatabaseSync } from "./state-db.mjs";

export function resolveAntigravityRoot(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR,
    env.AGY_APP_DATA_DIR,
    env.ANTIGRAVITY_GEMINI_DIR ? path.join(env.ANTIGRAVITY_GEMINI_DIR, "antigravity") : "",
    env.GEMINI_HOME ? path.join(env.GEMINI_HOME, ".gemini", "antigravity") : "",
    env.GEMINI_HOME ? path.join(env.GEMINI_HOME, "antigravity") : ""
  ].filter(Boolean);

  for (const c of candidates) {
    const resolved = path.resolve(c);
    if (fs.existsSync(resolved)) return resolved;
  }

  const home =
    process.platform === "win32"
      ? env.USERPROFILE || env.HOME || os.homedir()
      : env.HOME || os.homedir();
  return path.join(home, ".gemini", "antigravity");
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

function readPbtxtTitle(root, convId) {
  try {
    const pbPath = path.join(root, "annotations", `${convId}.pbtxt`);
    if (!fs.existsSync(pbPath)) return "";
    const text = fs.readFileSync(pbPath, "utf8").slice(0, 4096);
    const m = /title\s*:\s*"((?:\\.|[^"\\])*)"/.exec(text);
    if (!m) return "";
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return "";
  }
}

export function detectSubagentFromTranscriptHead(transcriptPath) {
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.alloc(4096);
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
      if (bytes <= 0) return { isSubagent: false, parentConversationId: "" };
      const firstLine = buf.subarray(0, bytes).toString("utf8").split(/\r?\n/, 1)[0];
      if (!firstLine) return { isSubagent: false, parentConversationId: "" };
      const entry = JSON.parse(firstLine);
      if (entry?.source === "SYSTEM" && entry?.type === "SYSTEM_MESSAGE") {
        const content = String(entry.content || "");
        const m = /sender=([0-9a-f-]{8,64})/i.exec(content);
        if (m) {
          return { isSubagent: true, parentConversationId: m[1] };
        }
        if (/\[Message\]/.test(content) && /recipient=/.test(content)) {
          return { isSubagent: true, parentConversationId: "" };
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return { isSubagent: false, parentConversationId: "" };
}

function openSummariesDb(root) {
  const dbPath = path.join(root, "conversation_summaries.db");
  if (!fs.existsSync(dbPath)) return null;
  try {
    const DatabaseSync = getDatabaseSync();
    return new DatabaseSync(dbPath, { readOnly: true, timeout: 250 });
  } catch {
    return null;
  }
}

export function readConversationMeta(convId, { env = process.env, transcriptPath = "" } = {}) {
  const id = String(convId || "").trim();
  const empty = {
    conversationId: id,
    title: "",
    workspacePath: "",
    workspaceName: "",
    status: "",
    isSubagent: false,
    parentConversationId: "",
    nestingDepth: 0
  };
  if (!id) return empty;

  const root = resolveAntigravityRoot(env);
  const out = { ...empty };

  const db = openSummariesDb(root);
  if (db) {
    try {
      const row = db
        .prepare(
          `SELECT title, workspace_uris, status, parent_conversation_id, nesting_depth
           FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`
        )
        .get(id);
      if (row) {
        out.title = String(row.title || "").trim();
        out.workspacePath = decodeWorkspaceUri(String(row.workspace_uris || ""));
        out.workspaceName = out.workspacePath ? path.basename(out.workspacePath) : "";
        out.status = String(row.status || "");
        out.parentConversationId = String(row.parent_conversation_id || "").trim();
        out.nestingDepth = Number(row.nesting_depth || 0);
        if (out.parentConversationId || out.nestingDepth > 0) {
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

  if (!out.title) {
    out.title = readPbtxtTitle(root, id);
  }

  if (!out.isSubagent && transcriptPath && fs.existsSync(transcriptPath)) {
    const head = detectSubagentFromTranscriptHead(transcriptPath);
    if (head.isSubagent) {
      out.isSubagent = true;
      if (head.parentConversationId && !out.parentConversationId) {
        out.parentConversationId = head.parentConversationId;
      }
    }
  }

  return out;
}

export function listChildConversationIds(parentConvId, { env = process.env } = {}) {
  const id = String(parentConvId || "").trim();
  if (!id) return [];
  const root = resolveAntigravityRoot(env);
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
  return [...children];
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
export function listRecentMainConversations({ limit = 6, env = process.env } = {}) {
  const root = resolveAntigravityRoot(env);
  const brainDir = path.join(root, "brain");
  const maxItems = Math.max(1, Math.min(20, Number(limit) || 6));
  const items = [];
  const seen = new Set();

  const db = openSummariesDb(root);
  if (db) {
    try {
      const rows = db
        .prepare(
          `SELECT conversation_id, title, workspace_uris, status, last_modified_time, last_user_input_time
           FROM conversation_summaries
           WHERE (parent_conversation_id IS NULL OR parent_conversation_id = '')
             AND COALESCE(nesting_depth, 0) = 0
             AND COALESCE(killed, 0) = 0
           ORDER BY last_user_input_time DESC, last_modified_time DESC
           LIMIT ?`
        )
        .all(maxItems * 4);
      for (const row of rows) {
        const id = String(row.conversation_id || "").trim();
        if (!id || seen.has(id)) continue;
        const tPath = path.join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
        if (!fs.existsSync(tPath)) continue;
        const head = detectSubagentFromTranscriptHead(tPath);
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

  if (items.length > 0) return items;

  // Fallback when conversation_summaries.db is absent (e.g., isolated sandboxes)
  if (!fs.existsSync(brainDir)) return [];
  const scanned = [];
  try {
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const tPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = fs.statSync(tPath);
        const head = detectSubagentFromTranscriptHead(tPath);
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
