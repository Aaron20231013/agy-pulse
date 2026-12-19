import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logDiag } from "./diag-log.mjs";
import { createLruCache, getFileStamp, isPathInsideDir, normalizePathKey, resolveHomeDir } from "./fs-utils.mjs";
import { isSafeConversationId, isUncPath } from "./security.mjs";
import { getDatabaseSync } from "./state-db.mjs";

function getRootActivityMtime(dir) {
  let best = 0;
  for (const rel of ["conversation_summaries.db", "conversation_summaries.db-wal", "brain", "annotations"]) {
    try {
      const st = fs.statSync(path.join(dir, rel));
      // SQLite touches a 0-byte -wal file even on read-only opens; ignore empty WAL files
      // so passive inspection never flips which Antigravity root appears most recently active.
      if (rel === "conversation_summaries.db-wal" && st.size <= 0) continue;
      if (st.mtimeMs > best) best = st.mtimeMs;
    } catch {}
  }
  return best;
}

export function resolveAntigravityRoots(env = process.env) {
  const collectExisting = (rawList) => {
    const out = [];
    const seen = new Set();
    for (const raw of rawList) {
      if (!raw || isUncPath(raw)) continue;
      const resolved = path.resolve(raw);
      const key = normalizePathKey(resolved);
      if (isUncPath(resolved) || seen.has(key) || !fs.existsSync(resolved)) continue;
      seen.add(key);
      out.push(resolved);
    }
    if (out.length > 1) {
      const ranked = out.map((dir) => ({ dir, mtime: getRootActivityMtime(dir) }));
      ranked.sort((a, b) => b.mtime - a.mtime);
      return ranked.map((x) => x.dir);
    }
    return out;
  };

  for (const direct of [env.ANTIGRAVITY_APP_DATA_DIR, env.AGY_APP_DATA_DIR]) {
    if (!direct || isUncPath(direct)) continue;
    const resolved = path.resolve(direct);
    if (!isUncPath(resolved) && fs.existsSync(resolved)) return [resolved];
  }

  const scopedCandidates = [
    env.ANTIGRAVITY_GEMINI_DIR ? path.join(env.ANTIGRAVITY_GEMINI_DIR, "antigravity") : "",
    env.ANTIGRAVITY_GEMINI_DIR ? path.join(env.ANTIGRAVITY_GEMINI_DIR, "antigravity-cli") : "",
    env.GEMINI_HOME ? path.join(env.GEMINI_HOME, ".gemini", "antigravity") : "",
    env.GEMINI_HOME ? path.join(env.GEMINI_HOME, ".gemini", "antigravity-cli") : "",
    env.GEMINI_HOME ? path.join(env.GEMINI_HOME, "antigravity") : "",
    env.GEMINI_HOME ? path.join(env.GEMINI_HOME, "antigravity-cli") : ""
  ];
  const scoped = collectExisting(scopedCandidates);
  if (scoped.length > 0) return scoped;

  const home = resolveHomeDir(env);
  const ideDir = path.join(home, ".gemini", "antigravity");
  const cliDir = path.join(home, ".gemini", "antigravity-cli");
  const ideExists = fs.existsSync(ideDir);
  const cliExists = fs.existsSync(cliDir);
  if (ideExists && !cliExists) return [ideDir];
  if (cliExists && !ideExists) return [cliDir];
  if (ideExists && cliExists) {
    return getRootActivityMtime(cliDir) > getRootActivityMtime(ideDir) ? [cliDir, ideDir] : [ideDir, cliDir];
  }

  return [ideDir];
}

export function resolveAntigravityRoot(env = process.env) {
  return resolveAntigravityRoots(env)[0];
}

export function resolveRootForConversation(convId, { env = process.env, transcriptPath = "" } = {}) {
  const roots = resolveAntigravityRoots(env);
  if (roots.length <= 1) return roots[0];
  if (transcriptPath && typeof transcriptPath === "string") {
    const resolvedTx = path.resolve(transcriptPath);
    for (const r of roots) {
      if (isPathInsideDir(r, resolvedTx)) return r;
    }
  }
  const id = String(convId || "").trim();
  if (!isSafeConversationId(id)) return roots[0];
  for (const r of roots) {
    const tx = path.join(r, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    if (isPathInsideDir(r, tx) && fs.existsSync(tx)) return r;
  }
  for (const r of roots) {
    const brainSub = path.join(r, "brain", id);
    const ann = path.join(r, "annotations", `${id}.pbtxt`);
    if ((isPathInsideDir(r, brainSub) && fs.existsSync(brainSub)) || (isPathInsideDir(r, ann) && fs.existsSync(ann))) {
      return r;
    }
  }
  return roots[0];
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

const SUBAGENT_HEAD_CACHE_MAX = 64;
const RECENT_MAIN_CACHE_MAX = 8;
const CONV_META_CACHE_MAX = 48;
const CHILD_IDS_CACHE_MAX = 24;
const PBTXT_ANN_CACHE_MAX = 96;

const subagentHeadCache = createLruCache(SUBAGENT_HEAD_CACHE_MAX);
const recentMainCache = createLruCache(RECENT_MAIN_CACHE_MAX);
const convMetaCache = createLruCache(CONV_META_CACHE_MAX);
const childIdsCache = createLruCache(CHILD_IDS_CACHE_MAX);
const recentActiveCache = createLruCache(8);
const pbtxtAnnCache = createLruCache(PBTXT_ANN_CACHE_MAX);
const schemaColsCache = createLruCache(8);
const lastGoodRecentMainCache = createLruCache(16);
const lastGoodRecentActiveCache = createLruCache(16);
const lastGoodChildIdsCache = createLruCache(CHILD_IDS_CACHE_MAX);
// Per-root failure backoff: a locked/corrupt summaries DB is skipped for a short window
// (same dbStamp only) so hot paths don't repeatedly block on the 250ms busy timeout.
const SUMMARIES_DB_FAILURE_BACKOFF_MS = 1000;
const summariesDbFailures = createLruCache(16);

function isSummariesDbBackedOff(root, dbStamp) {
  const f = summariesDbFailures.get(root);
  if (!f) return false;
  if (f.dbStamp !== dbStamp || Date.now() >= f.untilMs) {
    summariesDbFailures.delete(root);
    return false;
  }
  return true;
}

function noteSummariesDbResult(root, dbStamp, ok) {
  if (ok) summariesDbFailures.delete(root);
  else summariesDbFailures.set(root, { dbStamp, untilMs: Date.now() + SUMMARIES_DB_FAILURE_BACKOFF_MS });
}

export function isSummariesDbBusyForRoot(root) {
  const dbStamp = getSummariesDbStamp(root);
  return Boolean(dbStamp && isSummariesDbBackedOff(root, dbStamp));
}

function readProtoVarint(buf, offset) {
  let shift = 0n;
  let val = 0n;
  let i = offset;
  while (i < buf.length && shift <= 63n) {
    const b = buf[i++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val, next: i };
    shift += 7n;
  }
  return null;
}

function parseProtoTimestampMs(buf) {
  if (!buf || buf.length === 0) return 0;
  let i = 0;
  let seconds = 0n;
  let nanos = 0n;
  while (i < buf.length) {
    const tag = readProtoVarint(buf, i);
    if (!tag || tag.val === 0n) break;
    i = tag.next;
    const fieldNum = Number(tag.val >> 3n);
    const wireType = Number(tag.val & 7n);
    if (wireType === 0) {
      const v = readProtoVarint(buf, i);
      if (!v) break;
      i = v.next;
      if (fieldNum === 1) seconds = v.val;
      else if (fieldNum === 2) nanos = v.val;
    } else if (wireType === 2) {
      const l = readProtoVarint(buf, i);
      if (!l) break;
      const len = Number(l.val);
      if (!Number.isSafeInteger(len) || len < 0 || l.next + len > buf.length) break;
      i = l.next + len;
    } else if (wireType === 1) {
      if (i + 8 > buf.length) break;
      i += 8;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) break;
      i += 4;
    } else {
      break;
    }
  }
  if (seconds <= 0n || seconds > 4102444800n) return 0;
  const nanoMs = nanos >= 0n && nanos < 1000000000n ? Number(nanos / 1000000n) : 0;
  return Number(seconds) * 1000 + nanoMs;
}

/**
 * Lightweight bounds-checked protobuf wire reader for Antigravity conversation_summaries.raw_summary.
 * Extracts creation timestamp (field 7) and forked-from conversation ID (field 24).
 */
export function parseRawSummaryForkMeta(raw) {
  const empty = { createdAtMs: 0, forkedFromConversationId: "" };
  if (!raw) return empty;
  let buf;
  if (Buffer.isBuffer(raw)) buf = raw;
  else if (raw instanceof Uint8Array) buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  else return empty;
  if (buf.length === 0) return empty;

  let createdAtMs = 0;
  let forkedFromConversationId = "";
  let i = 0;
  while (i < buf.length) {
    const tag = readProtoVarint(buf, i);
    if (!tag || tag.val === 0n) break;
    i = tag.next;
    const fieldNum = Number(tag.val >> 3n);
    const wireType = Number(tag.val & 7n);
    if (wireType === 0) {
      const v = readProtoVarint(buf, i);
      if (!v) break;
      i = v.next;
    } else if (wireType === 2) {
      const l = readProtoVarint(buf, i);
      if (!l) break;
      const len = Number(l.val);
      if (!Number.isSafeInteger(len) || len < 0 || l.next + len > buf.length) break;
      const slice = buf.subarray(l.next, l.next + len);
      i = l.next + len;
      if (fieldNum === 7 && !createdAtMs) {
        createdAtMs = parseProtoTimestampMs(slice);
      } else if (fieldNum === 24 && !forkedFromConversationId && len > 0 && len <= 128) {
        const candidate = slice.toString("utf8").trim();
        if (isSafeConversationId(candidate)) {
          forkedFromConversationId = candidate;
        }
      }
    } else if (wireType === 1) {
      if (i + 8 > buf.length) break;
      i += 8;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) break;
      i += 4;
    } else {
      break;
    }
  }
  return { createdAtMs, forkedFromConversationId };
}

function readPbtxtAnnotation(root, convId) {
  const empty = { title: "", lastUserViewAtMs: 0 };
  if (!isSafeConversationId(convId)) return empty;
  try {
    const annDir = path.join(root, "annotations");
    const pbPath = path.join(annDir, `${convId}.pbtxt`);
    const stamp = getFileStamp(pbPath);
    if (!stamp || !isPathInsideDir(annDir, pbPath)) return empty;
    const cacheKey = `${pbPath}|${stamp}`;
    const cached = pbtxtAnnCache.get(cacheKey);
    if (cached) return { ...cached };
    const text = fs.readFileSync(pbPath, "utf8").slice(0, 4096);
    const titleMatch = /title\s*:\s*"((?:\\.|[^"\\])*)"/.exec(text);
    const title = titleMatch ? decodePbtxtString(titleMatch[1]).trim() : "";
    let lastUserViewAtMs = 0;
    const viewMatch = /last_user_view_time\s*:\s*\{([^}]*)\}/.exec(text);
    if (viewMatch) {
      const secMatch = /seconds\s*:\s*(\d+)/.exec(viewMatch[1]);
      const nanoMatch = /nanos\s*:\s*(\d+)/.exec(viewMatch[1]);
      const sec = secMatch ? Number(secMatch[1]) : 0;
      const nanos = nanoMatch ? Number(nanoMatch[1]) : 0;
      if (Number.isFinite(sec) && sec > 0) {
        lastUserViewAtMs = sec * 1000 + (Number.isFinite(nanos) && nanos > 0 ? Math.floor(nanos / 1e6) : 0);
      }
    }
    const res = { title, lastUserViewAtMs };
    pbtxtAnnCache.set(cacheKey, res);
    return { ...res };
  } catch {
    return empty;
  }
}

function readPbtxtTitle(root, convId) {
  return readPbtxtAnnotation(root, convId).title;
}

export function getAnnotationStampForEnv(convId, env = process.env) {
  const id = String(convId || "").trim();
  if (!isSafeConversationId(id)) return "";
  const root = resolveRootForConversation(id, { env });
  return getFileStamp(path.join(root, "annotations", `${id}.pbtxt`));
}

export function getSummariesDbStamp(root) {
  if (!root) return "";
  const dbPath = path.join(root, "conversation_summaries.db");
  const mainStamp = getFileStamp(dbPath);
  if (!mainStamp) return "";
  const walStamp = getFileStamp(`${dbPath}-wal`);
  return walStamp && !walStamp.endsWith(":0") ? `${mainStamp}|${walStamp}` : mainStamp;
}

export function getSummariesDbStampForEnv(env = process.env) {
  const roots = resolveAntigravityRoots(env);
  if (roots.length === 1) return getSummariesDbStamp(roots[0]);
  return roots
    .map((r) => getSummariesDbStamp(r))
    .filter(Boolean)
    .join("||");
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
  // Let SQLITE_BUSY / schema errors propagate so callers mark hadDbError and skip caching;
  // caching an empty column set here would silently poison later reads for the same dbStamp.
  for (const r of db.prepare("PRAGMA table_info(conversation_summaries)").all()) {
    if (r?.name) cols.add(String(r.name));
  }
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
    forkedFromConversationId: "",
    createdAtMs: 0,
    nestingDepth: 0,
    lastUserInputAtMs: 0,
    lastUserViewAtMs: 0,
    foundInSummaries: false,
    verifiedMain: false,
    hadDbError: false
  };
  if (!isSafeConversationId(id)) return empty;

  const roots = resolveAntigravityRoots(env);
  const primaryRoot = resolveRootForConversation(id, { env, transcriptPath });
  const txBoundToPrimary = Boolean(transcriptPath && isPathInsideDir(primaryRoot, path.resolve(transcriptPath)));
  const searchRoots =
    roots.length <= 1 || txBoundToPrimary ? [primaryRoot] : [primaryRoot, ...roots.filter((r) => r !== primaryRoot)];

  const rootMeta = searchRoots.map((r) => ({
    root: r,
    dbStamp: getSummariesDbStamp(r),
    pbStamp: getFileStamp(path.join(r, "annotations", `${id}.pbtxt`))
  }));
  const tStamp = transcriptPath ? getFileStamp(transcriptPath) : "";
  const cacheKey = `${rootMeta.map((m) => `${m.root}:${m.dbStamp}:${m.pbStamp}`).join("||")}|${id}|${tStamp}`;
  const cached = convMetaCache.get(cacheKey);
  if (cached) return { ...cached };

  const out = { ...empty };
  let matchedRoot = "";
  let hadDbError = false;

  for (const rm of rootMeta) {
    if (!rm.dbStamp) continue;
    if (isSummariesDbBackedOff(rm.root, rm.dbStamp)) {
      hadDbError = true;
      continue;
    }
    const db = openSummariesDb(rm.root);
    if (!db) {
      hadDbError = true;
      noteSummariesDbResult(rm.root, rm.dbStamp, false);
      continue;
    }
    let rootOk = true;
    try {
      const cols = getSummariesCols(db, rm.root, rm.dbStamp);
      const sel = [
        cols.has("title") ? "title" : "'' AS title",
        cols.has("workspace_uris") ? "workspace_uris" : "'' AS workspace_uris",
        cols.has("status") ? "status" : "'' AS status",
        cols.has("agent_name") ? "agent_name" : "'' AS agent_name",
        cols.has("parent_conversation_id") ? "parent_conversation_id" : "'' AS parent_conversation_id",
        cols.has("nesting_depth") ? "nesting_depth" : "0 AS nesting_depth",
        cols.has("last_user_input_time") ? "last_user_input_time" : "'' AS last_user_input_time",
        cols.has("raw_summary") ? "raw_summary" : "NULL AS raw_summary"
      ].join(", ");
      const row = db.prepare(`SELECT ${sel} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`).get(id);
      if (row) {
        matchedRoot = rm.root;
        out.foundInSummaries = true;
        out.title = String(row.title || "").trim();
        out.workspacePath = decodeWorkspaceUri(String(row.workspace_uris || ""));
        out.workspaceName = out.workspacePath ? path.basename(out.workspacePath) : "";
        out.status = String(row.status || "");
        const agentName = String(row.agent_name || "").trim();
        out.parentConversationId = String(row.parent_conversation_id || "").trim();
        out.nestingDepth = Number(row.nesting_depth || 0);
        out.lastUserInputAtMs = parseSqlDateMs(String(row.last_user_input_time || ""));
        if (row.raw_summary) {
          const forkMeta = parseRawSummaryForkMeta(row.raw_summary);
          out.createdAtMs = forkMeta.createdAtMs;
          if (forkMeta.forkedFromConversationId && forkMeta.forkedFromConversationId !== id) {
            out.forkedFromConversationId = forkMeta.forkedFromConversationId;
          }
        }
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
            matchedRoot = matchedRoot || rm.root;
            out.parentConversationId = String(pRow.parent_id).trim();
            out.isSubagent = true;
          }
        } catch {}
      }
    } catch {
      hadDbError = true;
      rootOk = false;
    } finally {
      try {
        db.close();
      } catch {}
    }
    noteSummariesDbResult(rm.root, rm.dbStamp, rootOk);
    if (out.foundInSummaries || out.parentConversationId) break;
  }

  const pbTarget = (matchedRoot ? rootMeta.find((m) => m.root === matchedRoot && m.pbStamp) : null) || rootMeta.find((m) => m.pbStamp);
  if (pbTarget) {
    const ann = readPbtxtAnnotation(pbTarget.root, id);
    if (!out.title && ann.title) {
      out.title = ann.title;
    }
    if (ann.lastUserViewAtMs > 0) {
      out.lastUserViewAtMs = ann.lastUserViewAtMs;
    }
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

  out.hadDbError = hadDbError;
  if (!hadDbError) convMetaCache.set(cacheKey, out);
  return { ...out };
}

export function listChildConversationIds(parentConvId, { env = process.env } = {}) {
  const id = String(parentConvId || "").trim();
  if (!isSafeConversationId(id)) return [];
  const roots = resolveAntigravityRoots(env);
  const rootEntries = roots.map((r) => ({ root: r, dbStamp: getSummariesDbStamp(r) })).filter((x) => x.dbStamp);
  if (rootEntries.length === 0) return [];
  const rootsKey = rootEntries.map((x) => x.root).join("||");
  const goodKey = `${rootsKey}|${id}`;
  const cacheKey = `${rootEntries.map((x) => `${x.root}:${x.dbStamp}`).join("||")}|${id}`;
  const cached = childIdsCache.get(cacheKey);
  if (cached) return [...cached];

  const children = new Set();
  let hadDbError = false;
  for (const { root, dbStamp } of rootEntries) {
    if (isSummariesDbBackedOff(root, dbStamp)) {
      hadDbError = true;
      continue;
    }
    const db = openSummariesDb(root);
    if (!db) {
      hadDbError = true;
      noteSummariesDbResult(root, dbStamp, false);
      continue;
    }
    let rootOk = true;
    try {
      const cols = getSummariesCols(db, root, dbStamp);
      if (cols.has("parent_conversation_id")) {
        const rows = db
          .prepare("SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?")
          .all(id);
        for (const r of rows) {
          if (r?.conversation_id) children.add(String(r.conversation_id));
        }
      }
      try {
        const rows = db
          .prepare("SELECT conversation_id FROM conversation_parents WHERE parent_id = ?")
          .all(id);
        for (const r of rows) {
          if (r?.conversation_id) children.add(String(r.conversation_id));
        }
      } catch (err) {
        if (!/no such table/i.test(String(err?.message || err || ""))) {
          throw err;
        }
      }
    } catch {
      hadDbError = true;
      rootOk = false;
    } finally {
      try {
        db.close();
      } catch {}
    }
    noteSummariesDbResult(root, dbStamp, rootOk);
  }
  const list = [...children];
  if (!hadDbError) {
    childIdsCache.set(cacheKey, list);
    lastGoodChildIdsCache.set(goodKey, list);
    return [...list];
  }
  const lastGood = lastGoodChildIdsCache.get(goodKey);
  if (lastGood) {
    for (const cid of lastGood) children.add(cid);
    return [...children];
  }
  return [...list];
}

/**
 * Lists recent active conversation IDs (both main and subagent) from conversation_summaries.db,
 * prioritizing currently running / non-idle conversations followed by latest modified time.
 */
export function listRecentActiveConversationIds({ limit = 20, env = process.env } = {}) {
  const roots = resolveAntigravityRoots(env);
  const maxItems = Math.max(1, Math.min(40, Number(limit) || 20));
  const rootEntries = roots.map((r) => ({ root: r, dbStamp: getSummariesDbStamp(r) })).filter((x) => x.dbStamp);
  if (rootEntries.length === 0) return [];
  const rootsKey = rootEntries.map((x) => x.root).join("||");
  const cacheKey = `${rootEntries.map((x) => `${x.root}:${x.dbStamp}`).join("||")}|${maxItems}`;
  const cached = recentActiveCache.get(cacheKey);
  if (cached) return [...cached];

  const merged = new Map();
  let hadDbError = false;
  for (const { root, dbStamp } of rootEntries) {
    if (isSummariesDbBackedOff(root, dbStamp)) {
      hadDbError = true;
      continue;
    }
    const db = openSummariesDb(root);
    if (!db) {
      hadDbError = true;
      noteSummariesDbResult(root, dbStamp, false);
      continue;
    }
    let rootOk = true;
    try {
      const cols = getSummariesCols(db, root, dbStamp);
      const whereParts = [];
      if (cols.has("killed")) whereParts.push("COALESCE(killed, 0) = 0");
      const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";

      const activeExprs = [];
      if (cols.has("status")) activeExprs.push("status = 'CASCADE_RUN_STATUS_RUNNING'");
      if (cols.has("not_fully_idle")) activeExprs.push("COALESCE(not_fully_idle, 0) != 0");
      const activeSel = activeExprs.length > 0 ? `CASE WHEN ${activeExprs.join(" OR ")} THEN 1 ELSE 0 END AS is_active` : "0 AS is_active";
      const modSel = cols.has("last_modified_time") ? "last_modified_time" : "'' AS last_modified_time";
      const inputSel = cols.has("last_user_input_time") ? "last_user_input_time" : "'' AS last_user_input_time";

      const orderParts = [];
      if (activeExprs.length > 0) orderParts.push(`CASE WHEN ${activeExprs.join(" OR ")} THEN 1 ELSE 0 END DESC`);
      if (cols.has("last_modified_time")) orderParts.push("last_modified_time DESC");
      if (cols.has("last_user_input_time")) orderParts.push("last_user_input_time DESC");
      const orderSql = orderParts.length > 0 ? `ORDER BY ${orderParts.join(", ")}` : "";

      const rows = db
        .prepare(`SELECT conversation_id, ${activeSel}, ${modSel}, ${inputSel} FROM conversation_summaries ${whereSql} ${orderSql} LIMIT ?`)
        .all(maxItems);
      for (const row of rows) {
        const id = String(row?.conversation_id || "").trim();
        if (!isSafeConversationId(id)) continue;
        const cand = {
          id,
          isActive: Number(row.is_active || 0),
          lastModifiedAtMs: parseSqlDateMs(String(row.last_modified_time || "")),
          lastUserInputAtMs: parseSqlDateMs(String(row.last_user_input_time || ""))
        };
        const prev = merged.get(id);
        if (
          !prev ||
          cand.isActive > prev.isActive ||
          (cand.isActive === prev.isActive && cand.lastModifiedAtMs > prev.lastModifiedAtMs)
        ) {
          merged.set(id, cand);
        }
      }
    } catch {
      hadDbError = true;
      rootOk = false;
    } finally {
      try {
        db.close();
      } catch {}
    }
    noteSummariesDbResult(root, dbStamp, rootOk);
  }

  const out = [...merged.values()]
    .sort((a, b) => {
      if (b.isActive !== a.isActive) return b.isActive - a.isActive;
      if (b.lastModifiedAtMs !== a.lastModifiedAtMs) return b.lastModifiedAtMs - a.lastModifiedAtMs;
      return b.lastUserInputAtMs - a.lastUserInputAtMs;
    })
    .slice(0, maxItems)
    .map((x) => x.id);
  if (!hadDbError) {
    recentActiveCache.set(cacheKey, out);
    lastGoodRecentActiveCache.set(rootsKey, out);
    return [...out];
  }
  const lastGood = lastGoodRecentActiveCache.get(rootsKey);
  if (lastGood) {
    for (const cid of lastGood) {
      if (out.length >= maxItems) break;
      if (!merged.has(cid)) out.push(cid);
    }
  }
  return [...out];
}

function parseSqlDateMs(raw) {
  if (!raw || typeof raw !== "string") return 0;
  const s = raw.trim();
  if (!s || s.startsWith("0001-01-01")) return 0;
  const iso = s.includes("T") ? s : s.replace(" ", "T");
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function collectRecentMainFromRoot(root, poolLimit, { env, dataDir }) {
  const brainDir = path.join(root, "brain");
  const dbStamp = getSummariesDbStamp(root);
  const brainStamp = getFileStamp(brainDir);

  if (dbStamp) {
    const cacheKey = `${root}|${poolLimit}|${dbStamp}|${brainStamp}`;
    const cached = recentMainCache.get(cacheKey);
    if (cached) return cached;
  }

  const items = [];
  const seen = new Set();
  let hadDbError = false;
  if (dbStamp) {
    if (isSummariesDbBackedOff(root, dbStamp)) {
      hadDbError = true;
    } else {
      const db = openSummariesDb(root);
      if (!db) {
        hadDbError = true;
        noteSummariesDbResult(root, dbStamp, false);
      } else {
        let rootOk = true;
        try {
          const cols = getSummariesCols(db, root, dbStamp);
          const sel = [
            "conversation_id",
            cols.has("title") ? "title" : "'' AS title",
            cols.has("workspace_uris") ? "workspace_uris" : "'' AS workspace_uris",
            cols.has("status") ? "status" : "'' AS status",
            cols.has("last_modified_time") ? "last_modified_time" : "'' AS last_modified_time",
            cols.has("last_user_input_time") ? "last_user_input_time" : "'' AS last_user_input_time",
            cols.has("raw_summary") ? "raw_summary" : "NULL AS raw_summary"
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
            .all(poolLimit * 2);
          for (const row of rows) {
            const id = String(row.conversation_id || "").trim();
            if (!isSafeConversationId(id) || seen.has(id)) continue;
            const tPath = path.join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
            if (!fs.existsSync(tPath) || !isPathInsideDir(brainDir, tPath)) continue;
            const head = detectSubagentFromTranscriptHead(tPath, { env, dataDir });
            if (head.isSubagent) continue;
            seen.add(id);
            const wsPath = decodeWorkspaceUri(String(row.workspace_uris || ""));
            const title = String(row.title || "").trim();
            const forkMeta = parseRawSummaryForkMeta(row.raw_summary);
            const forkedFromConversationId = forkMeta.forkedFromConversationId || "";
            items.push({
              _root: root,
              conversationId: id,
              title,
              workspacePath: wsPath,
              workspaceName: wsPath ? path.basename(wsPath) : "",
              status: String(row.status || ""),
              forkedFromConversationId,
              isFork: Boolean(forkedFromConversationId),
              lastUserInputAtMs: parseSqlDateMs(String(row.last_user_input_time || "")),
              lastUserViewAtMs: 0,
              lastModifiedAtMs: parseSqlDateMs(String(row.last_modified_time || "")),
              transcriptPath: tPath
            });
            if (items.length >= poolLimit) break;
          }
        } catch {
          hadDbError = true;
          rootOk = false;
        } finally {
          try {
            db.close();
          } catch {}
        }
        noteSummariesDbResult(root, dbStamp, rootOk);
      }
    }
  }

  if (dbStamp && !hadDbError) {
    lastGoodRecentMainCache.set(root, items);
  }
  if (items.length > 0) {
    if (dbStamp && !hadDbError) {
      recentMainCache.set(`${root}|${poolLimit}|${dbStamp}|${brainStamp}`, items);
    }
    return items;
  }
  if (hadDbError) {
    const lastGood = lastGoodRecentMainCache.get(root);
    return lastGood ? lastGood.slice(0, poolLimit) : [];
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
          _root: root,
          conversationId: ent.name,
          title: "",
          workspacePath: "",
          workspaceName: "",
          status: "",
          lastUserInputAtMs: 0,
          lastUserViewAtMs: 0,
          lastModifiedAtMs: st.mtimeMs,
          transcriptPath: tPath
        });
      } catch {}
    }
  } catch {}
  return scanned;
}

/**
 * Lists recent main (non-subagent) conversations that have a local transcript.jsonl,
 * ordered by latest genuine user input time (falling back to last modified time).
 */
export function listRecentMainConversations({ limit = 6, env = process.env, dataDir = null } = {}) {
  const roots = resolveAntigravityRoots(env);
  const maxItems = Math.max(1, Math.min(20, Number(limit) || 6));
  const poolLimit = Math.min(24, Math.max(maxItems * 3, 12));

  const byId = new Map();
  for (const root of roots) {
    for (const item of collectRecentMainFromRoot(root, poolLimit, { env, dataDir })) {
      const prev = byId.get(item.conversationId);
      if (!prev || (item.lastModifiedAtMs || 0) > (prev.lastModifiedAtMs || 0)) {
        byId.set(item.conversationId, item);
      }
    }
  }

  const enriched = [...byId.values()].map((item) => {
    const { _root, ...pub } = item;
    const ann = readPbtxtAnnotation(_root, pub.conversationId);
    const title = pub.title || ann.title || "";
    const lastUserViewAtMs = Math.max(Number(pub.lastUserViewAtMs || 0), ann.lastUserViewAtMs || 0);
    return {
      ...pub,
      title,
      lastUserViewAtMs
    };
  });
  enriched.sort((a, b) => {
    const aActivity = Math.max(a.lastUserInputAtMs || 0, a.lastUserViewAtMs || 0);
    const bActivity = Math.max(b.lastUserInputAtMs || 0, b.lastUserViewAtMs || 0);
    if (bActivity !== aActivity) return bActivity - aActivity;
    return (b.lastModifiedAtMs || 0) - (a.lastModifiedAtMs || 0);
  });
  return enriched.slice(0, maxItems);
}
