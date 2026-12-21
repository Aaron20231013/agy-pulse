import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { resolveDefaultDbPath } from "./config.mjs";
import { createLruCache, normalizePathKey, resolveHomeDir } from "./fs-utils.mjs";

export { normalizePathKey };

const CURRENT_SCHEMA_VERSION = 3;
const CREATE_READ_BUDGETS = `
  CREATE TABLE IF NOT EXISTS file_read_budgets (
    session_id TEXT NOT NULL,
    path TEXT NOT NULL,
    file_version TEXT NOT NULL,
    event_id INTEGER NOT NULL,
    total_returned INTEGER NOT NULL,
    PRIMARY KEY (session_id, path)
  ) WITHOUT ROWID;`;

let cachedDatabaseSync = null;
let warningSilenced = false;

export function getDatabaseSync() {
  if (cachedDatabaseSync) return cachedDatabaseSync;
  if (!warningSilenced) {
    warningSilenced = true;
    try {
      const orig = process.emitWarning;
      process.emitWarning = function filterSqliteWarn(warning, ...args) {
        const msg = typeof warning === "string" ? warning : warning?.message || "";
        if (/SQLite is an experimental feature/i.test(msg)) return;
        return orig.call(this, warning, ...args);
      };
    } catch {}
  }
  const req = createRequire(import.meta.url);
  cachedDatabaseSync = req("node:sqlite").DatabaseSync;
  return cachedDatabaseSync;
}

function safeInt(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;
}

function normalizeWorktree(worktree) {
  const raw = String(worktree || "").trim();
  if (!raw) return "";
  return normalizePathKey(raw) || raw;
}

const SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
function sleepSync(ms) {
  if (SLEEP_BUF) {
    try {
      Atomics.wait(SLEEP_BUF, 0, 0, ms);
      return;
    } catch {}
  }
  const end = Date.now() + ms;
  while (Date.now() < end) {}
}

function isBusyErr(err) {
  const msg = String(err?.message || err?.errstr || "");
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg);
}

export class StateStore {
  constructor(options = {}) {
    this.env = options.env || process.env;
    this.dbPath = options.dbPath ? path.resolve(options.dbPath) : resolveDefaultDbPath(this.env);
    this.hookMode = Boolean(options.hookMode);
    this.db = null;
    this._stmtCache = createLruCache(64);
  }

  _stmt(sql) {
    this.open();
    let s = this._stmtCache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this._stmtCache.set(sql, s);
    }
    return s;
  }

  _withRetry(fn) {
    const delays = [20, 60, 120];
    for (let i = 0; ; i++) {
      try {
        return fn();
      } catch (err) {
        if (!isBusyErr(err) || i >= delays.length) throw err;
        sleepSync(delays[i]);
      }
    }
  }

  _tx(fn) {
    this.open();
    return this._withRetry(() => {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        const res = fn();
        this.db.exec("COMMIT;");
        return res;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK;");
        } catch {}
        throw err;
      }
    });
  }

  open() {
    if (this.db) return this.db;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    let isFreshDb = true;
    try {
      isFreshDb = fs.statSync(this.dbPath).size === 0;
    } catch {}
    const DatabaseSync = getDatabaseSync();
    const timeoutMs = this.hookMode ? 1500 : 3000;
    const db = new DatabaseSync(this.dbPath, { timeout: timeoutMs });
    try {
      db.exec(`PRAGMA busy_timeout = ${timeoutMs};`);
      if (isFreshDb) {
        // Must run before PRAGMA journal_mode = WAL initializes page 1 of a fresh DB
        try {
          db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
        } catch {}
      }
      const modeRow = db.prepare("PRAGMA journal_mode").get();
      if (String(modeRow?.journal_mode || "").toLowerCase() !== "wal") {
        try {
          db.exec("PRAGMA journal_mode = WAL;");
        } catch {}
      }
      db.exec("PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -1024; PRAGMA mmap_size = 0; PRAGMA wal_autocheckpoint = 64; PRAGMA journal_size_limit = 1048576;");
      const hasMeta = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta' LIMIT 1")
        .get();
      if (!hasMeta) {
        db.exec(`
        CREATE TABLE IF NOT EXISTS file_reads (
          session_id TEXT NOT NULL,
          subagent_id TEXT NOT NULL DEFAULT '',
          abs_path TEXT NOT NULL,
          mtime_ms REAL NOT NULL,
          file_size INTEGER NOT NULL,
          start_line INTEGER NOT NULL DEFAULT 1,
          end_line INTEGER NOT NULL DEFAULT 0,
          is_full INTEGER NOT NULL DEFAULT 0,
          read_bytes INTEGER NOT NULL DEFAULT 0,
          read_at_ms INTEGER NOT NULL,
          turn_seq INTEGER NOT NULL DEFAULT 0,
          context_tokens INTEGER NOT NULL DEFAULT 0,
          unlocked_for_edit INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (session_id, subagent_id, abs_path)
        );

        CREATE TABLE IF NOT EXISTS file_snapshots (
          session_id TEXT NOT NULL,
          abs_path TEXT NOT NULL,
          mtime_ms REAL NOT NULL,
          file_size INTEGER NOT NULL,
          sha256 TEXT NOT NULL,
          content TEXT NOT NULL,
          full_read_at_ms INTEGER NOT NULL,
          full_read_seq INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (session_id, abs_path)
        );

        CREATE TABLE IF NOT EXISTS savings_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts_ms INTEGER NOT NULL,
          session_id TEXT NOT NULL,
          worktree TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL,
          tool TEXT NOT NULL DEFAULT '',
          path TEXT NOT NULL DEFAULT '',
          raw_bytes INTEGER NOT NULL DEFAULT 0,
          returned_bytes INTEGER NOT NULL DEFAULT 0,
          saved_bytes INTEGER NOT NULL DEFAULT 0,
          model TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_savings_session_ts ON savings_events(session_id, ts_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_savings_session_path_id ON savings_events(session_id, path, id DESC);
        CREATE INDEX IF NOT EXISTS idx_savings_ts ON savings_events(ts_ms DESC);

        ${CREATE_READ_BUDGETS}
        CREATE TABLE IF NOT EXISTS outline_cache (
          cache_key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
      `);
        try {
          db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
        } catch {}
      } else {
        const verRow = db.prepare("PRAGMA user_version").get();
        const schemaVer = Number(verRow?.user_version || 0);
        if (schemaVer < CURRENT_SCHEMA_VERSION) {
          this._withRetry(() => {
            db.exec("BEGIN IMMEDIATE");
            try {
              const cols = db.prepare("PRAGMA table_info(savings_events)").all();
              if (!cols.some((c) => c.name === "model")) {
                db.exec("ALTER TABLE savings_events ADD COLUMN model TEXT NOT NULL DEFAULT '';");
              }
              db.exec("CREATE INDEX IF NOT EXISTS idx_savings_session_path_id ON savings_events(session_id, path, id DESC);");
              // Pre-v3 rows have no file version or unclamped total. Leave them as history.
              db.exec(CREATE_READ_BUDGETS);
              db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}; COMMIT;`);
            } catch (err) {
              db.exec("ROLLBACK");
              throw err;
            }
          });
        }
      }
      this.db = db;
      return this.db;
    } catch (err) {
      try {
        db.close();
      } catch {}
      throw err;
    }
  }

  close() {
    this._stmtCache.clear();
    if (!this.db) return;
    try {
      this.db.close();
    } catch {}
    this.db = null;
  }

  getMeta(key, fallback = null) {
    const row = this._stmt("SELECT value_json FROM meta WHERE key = ?").get(String(key));
    if (!row) return fallback;
    try {
      return JSON.parse(row.value_json);
    } catch {
      return fallback;
    }
  }

  getTimedMeta(key) {
    const row = this._stmt("SELECT value_json, updated_at_ms FROM meta WHERE key = ?").get(String(key));
    if (!row) return null;
    try {
      return { value: JSON.parse(row.value_json), updatedAtMs: Number(row.updated_at_ms || 0) };
    } catch {
      return null;
    }
  }

  setMeta(key, value) {
    const now = Date.now();
    this._withRetry(() =>
      this._stmt(
        `INSERT INTO meta (key, value_json, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`
      ).run(String(key), JSON.stringify(value ?? null), now)
    );
    return value;
  }

  deleteMeta(key) {
    this._withRetry(() => this._stmt("DELETE FROM meta WHERE key = ?").run(String(key)));
  }

  markHostTruncation(sessionId, step) {
    const result = this._withRetry(() => this._stmt(
      `INSERT INTO meta (key, value_json, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms
       WHERE CAST(meta.value_json AS INTEGER) < CAST(excluded.value_json AS INTEGER)`
    ).run(`host_truncated_step:${sessionId}`, String(step), Date.now()));
    return result.changes > 0;
  }

  bumpSessionTurnSeq(sessionId) {
    const key = `turn_seq:${sessionId || "default"}`;
    const now = Date.now();
    const row = this._withRetry(() =>
      this._stmt(
        `INSERT INTO meta (key, value_json, updated_at_ms) VALUES (?, '1', ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = CAST(CAST(meta.value_json AS INTEGER) + 1 AS TEXT),
           updated_at_ms = excluded.updated_at_ms
         RETURNING value_json`
      ).get(key, now)
    );
    return Number(row?.value_json || 1);
  }

  getSessionTurnSeq(sessionId) {
    return Number(this.getMeta(`turn_seq:${sessionId || "default"}`, 0) || 0);
  }

  setSessionContextTokens(sessionId, tokens) {
    const n = safeInt(tokens, 0);
    if (n <= 0) return;
    const key = `ctx_tokens:${sessionId || "default"}`;
    const cur = this.getTimedMeta(key);
    if (cur && safeInt(cur.value, 0) === n && Date.now() - cur.updatedAtMs < 86400000) return;
    this.setMeta(key, n);
  }

  getSessionContextTokens(sessionId) {
    return safeInt(this.getMeta(`ctx_tokens:${sessionId || "default"}`, 0), 0);
  }

  setSessionModel(sessionId, model) {
    const m = String(model || "").trim();
    if (!m) return;
    const key = `model:${sessionId || "default"}`;
    const cur = this.getTimedMeta(key);
    if (cur && String(cur.value || "").trim() === m && Date.now() - cur.updatedAtMs < 86400000) return;
    this.setMeta(key, m);
  }

  getSessionModel(sessionId) {
    const v = this.getMeta(`model:${sessionId || "default"}`, "");
    return typeof v === "string" ? v.trim() : "";
  }

  rememberSessionWorkspace(sessionId, cwd) {
    if (!sessionId || !cwd) return;
    const resolved = path.resolve(cwd);
    if (resolved === path.parse(resolved).root) return;
    const key = `workspace:${sessionId}`;
    const cur = this.getTimedMeta(key);
    if (cur && cur.value === resolved && Date.now() - cur.updatedAtMs < 86400000) return;
    this.setMeta(key, resolved);
  }

  resolveSessionWorkspace(sessionId) {
    if (!sessionId) return "";
    const v = this.getMeta(`workspace:${sessionId}`, "");
    return typeof v === "string" ? v : "";
  }

  findSessionForCwd(
    targetCwd,
    { preferredSessionId = "", isExcluded = null, maxStaleMs = 0, getActivityMs = null, nowMs = Date.now(), env = this.env } = {}
  ) {
    if (!targetCwd || typeof targetCwd !== "string") return "";
    const targetKey = normalizePathKey(targetCwd);
    if (!targetKey) return "";
    const homeRaw = resolveHomeDir(env || this.env);
    const homeKey = homeRaw ? normalizePathKey(homeRaw) : "";

    const matchScore = (wsRaw) => {
      const wsKey = normalizePathKey(wsRaw);
      if (!wsKey) return 0;
      if (targetKey === wsKey) return wsKey.length + 1;
      // Never let a $HOME workspace act as a wildcard ancestor matching every repo under home.
      if (homeKey && wsKey === homeKey) return 0;
      const prefix = wsKey.endsWith(path.sep) ? wsKey : `${wsKey}${path.sep}`;
      if (targetKey.startsWith(prefix)) return wsKey.length;
      return 0;
    };

    const pref = String(preferredSessionId || "").trim();

    // Range predicate uses PRIMARY KEY B-Tree index (unlike case-insensitive LIKE)
    const rows = this._stmt(
      "SELECT key, value_json, updated_at_ms FROM meta WHERE key >= 'workspace:' AND key < 'workspace;'"
    ).all();
    if (!rows || rows.length === 0) return "";

    const metaTimeStmt = this._stmt("SELECT updated_at_ms FROM meta WHERE key = ?");
    const computeActivityMs = (sid, fallbackMs = 0) => {
      const turnRow = metaTimeStmt.get(`turn_seq:${sid}`);
      const syncRow = metaTimeStmt.get(`transcript_sync:${sid}`);
      const extMs = typeof getActivityMs === "function" ? Number(getActivityMs(sid) || 0) : 0;
      return Math.max(
        Number(turnRow?.updated_at_ms || 0),
        Number(syncRow?.updated_at_ms || 0),
        Number(fallbackMs || 0),
        Number.isFinite(extMs) ? extMs : 0
      );
    };

    let best = null;
    for (const row of rows) {
      const sid = String(row.key || "").slice("workspace:".length).trim();
      if (!sid) continue;
      let wsPath = "";
      try {
        const parsed = JSON.parse(row.value_json);
        if (typeof parsed === "string") wsPath = parsed;
      } catch {}
      const score = matchScore(wsPath);
      if (score <= 0) continue;
      if (typeof isExcluded === "function" && isExcluded(sid)) continue;
      const activityMs = computeActivityMs(sid, row.updated_at_ms);
      const isPref = pref && sid === pref ? 1 : 0;
      if (
        !best ||
        score > best.score ||
        (score === best.score && isPref > best.isPref) ||
        (score === best.score && isPref === best.isPref && activityMs > best.activityMs)
      ) {
        best = { sid, score, isPref, activityMs };
      }
    }
    if (!best) return "";
    // Avoid misattributing cross-repo reads from an active preferred session to an older idle
    // session whose workspace happened to match targetCwd.
    if (maxStaleMs > 0 && pref && best.sid !== pref && !(typeof isExcluded === "function" && isExcluded(pref))) {
      const lastActiveUserMs = Number(this.getMeta("last_active_user_at_ms", 0) || 0);
      const prefWsRow = metaTimeStmt.get(`workspace:${pref}`);
      const prefActivityMs = Math.max(
        computeActivityMs(pref, prefWsRow?.updated_at_ms || 0),
        String(this.getMeta("last_active_conv", "") || "").trim() === pref ? lastActiveUserMs : 0
      );
      if (nowMs - best.activityMs > maxStaleMs && prefActivityMs > best.activityMs && nowMs - prefActivityMs <= maxStaleMs) {
        return "";
      }
    }
    return best.sid;
  }

  getFileRead(sessionId, absPath, subagentId = "") {
    const key = normalizePathKey(absPath);
    if (!key) return null;
    return (
      this._stmt("SELECT * FROM file_reads WHERE session_id = ? AND subagent_id = ? AND abs_path = ?").get(
        String(sessionId || "default"),
        String(subagentId || ""),
        key
      ) || null
    );
  }

  upsertFileRead({
    sessionId,
    subagentId = "",
    absPath,
    mtimeMs,
    fileSize,
    startLine = 1,
    endLine = 0,
    isFull = false,
    readBytes = 0,
    turnSeq = 0,
    contextTokens = 0
  }) {
    const key = normalizePathKey(absPath);
    if (!key) return;
    this._withRetry(() =>
      this._stmt(
        `INSERT INTO file_reads (
           session_id, subagent_id, abs_path, mtime_ms, file_size,
           start_line, end_line, is_full, read_bytes, read_at_ms,
           turn_seq, context_tokens, unlocked_for_edit
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(session_id, subagent_id, abs_path) DO UPDATE SET
           mtime_ms = excluded.mtime_ms,
           file_size = excluded.file_size,
           start_line = excluded.start_line,
           end_line = excluded.end_line,
           is_full = excluded.is_full,
           read_bytes = excluded.read_bytes,
           read_at_ms = excluded.read_at_ms,
           turn_seq = excluded.turn_seq,
           context_tokens = excluded.context_tokens,
           unlocked_for_edit = 0`
      ).run(
        String(sessionId || "default"),
        String(subagentId || ""),
        key,
        Number(mtimeMs || 0),
        safeInt(fileSize),
        safeInt(startLine, 1),
        safeInt(endLine, 0),
        isFull ? 1 : 0,
        safeInt(readBytes),
        Date.now(),
        safeInt(turnSeq),
        safeInt(contextTokens)
      )
    );
  }

  invalidateFileRead(sessionId, absPath) {
    const key = normalizePathKey(absPath);
    if (!key) return;
    const sid = String(sessionId || "default");
    this._tx(() => {
      this._stmt("DELETE FROM file_reads WHERE session_id = ? AND abs_path = ?").run(sid, key);
      this._stmt("DELETE FROM file_read_budgets WHERE session_id = ? AND path = ?").run(sid, key);
    });
  }

  unlockFileReadForFailedEdit(sessionId, absPath, failedAtMs = 0) {
    const key = normalizePathKey(absPath);
    if (!key) return;
    const sid = String(sessionId || "default");
    this._tx(() => {
      if (failedAtMs > 0) {
        const ts = Math.floor(failedAtMs);
        this._stmt("UPDATE file_reads SET unlocked_for_edit = 1 WHERE session_id = ? AND abs_path = ? AND read_at_ms <= ?").run(sid, key, ts);
        this._stmt("DELETE FROM file_snapshots WHERE session_id = ? AND abs_path = ? AND full_read_at_ms <= ?").run(sid, key, ts);
      } else {
        this._stmt("UPDATE file_reads SET unlocked_for_edit = 1 WHERE session_id = ? AND abs_path = ?").run(sid, key);
        this._stmt("DELETE FROM file_snapshots WHERE session_id = ? AND abs_path = ?").run(sid, key);
      }
    });
  }

  invalidateSessionReads(sessionId, { clearSnapshots = true, compactionStep = -1 } = {}) {
    const sid = String(sessionId || "default");
    return this._tx(() => {
      // Concurrent hooks can observe the same checkpoint before either holds the write lock.
      if (compactionStep >= 0) {
        const key = `compaction_step:${sid}`;
        if (Number(this.getMeta(key, -1)) >= compactionStep) return false;
        this.setMeta(key, compactionStep);
      }
      this._stmt("DELETE FROM file_reads WHERE session_id = ?").run(sid);
      this._stmt("DELETE FROM file_read_budgets WHERE session_id = ?").run(sid);
      if (clearSnapshots) {
        this._stmt("DELETE FROM file_snapshots WHERE session_id = ?").run(sid);
      }
      const maxRow = this._stmt("SELECT COALESCE(MAX(id), 0) AS max_id FROM savings_events").get();
      this._stmt(
        `INSERT INTO meta (key, value_json, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`
      ).run(`read_window_id:${sid}`, JSON.stringify(safeInt(maxRow?.max_id, 0)), Date.now());
      return true;
    });
  }

  upsertSnapshot({ sessionId, absPath, mtimeMs, fileSize, sha256, content, fullReadSeq = 0 }) {
    const key = normalizePathKey(absPath);
    if (!key || typeof content !== "string") return;
    this._withRetry(() =>
      this._stmt(
        `INSERT INTO file_snapshots (session_id, abs_path, mtime_ms, file_size, sha256, content, full_read_at_ms, full_read_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, abs_path) DO UPDATE SET
           mtime_ms = excluded.mtime_ms,
           file_size = excluded.file_size,
           sha256 = excluded.sha256,
           content = excluded.content,
           full_read_at_ms = excluded.full_read_at_ms,
           full_read_seq = excluded.full_read_seq`
      ).run(
        String(sessionId || "default"),
        key,
        Number(mtimeMs || 0),
        safeInt(fileSize),
        String(sha256 || ""),
        content,
        Date.now(),
        safeInt(fullReadSeq)
      )
    );
  }

  getSnapshot(sessionId, absPath) {
    const key = normalizePathKey(absPath);
    if (!key) return null;
    return (
      this._stmt("SELECT * FROM file_snapshots WHERE session_id = ? AND abs_path = ?").get(String(sessionId || "default"), key) || null
    );
  }

  getCachedOutline(absPath, mtimeMs, fileSize) {
    const key = normalizePathKey(absPath);
    if (!key) return null;
    const row = this._stmt("SELECT value_json FROM outline_cache WHERE cache_key = ?").get(key);
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value_json);
      if (parsed && parsed.mtimeMs === mtimeMs && parsed.fileSize === fileSize && typeof parsed.outline === "string") {
        return parsed.outline;
      }
    } catch {}
    return null;
  }

  setCachedOutline(absPath, mtimeMs, fileSize, outline) {
    const key = normalizePathKey(absPath);
    if (!key || typeof outline !== "string") return;
    this._withRetry(() =>
      this._stmt(
        `INSERT INTO outline_cache (cache_key, value_json, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`
      ).run(key, JSON.stringify({ mtimeMs, fileSize, outline }), Date.now())
    );
  }

  recordSaving({ sessionId = "default", worktree = "", kind, tool = "", filePath = "", rawBytes = 0, returnedBytes = 0, model = "" }) {
    const raw = safeInt(rawBytes);
    const ret = safeInt(returnedBytes);
    const saved = Math.max(0, raw - ret);
    if (saved <= 0) return;
    const effModel = String(model || "").trim() || this.getSessionModel(sessionId);
    this._withRetry(() =>
      this._stmt(
        `INSERT INTO savings_events (ts_ms, session_id, worktree, kind, tool, path, raw_bytes, returned_bytes, saved_bytes, model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        Date.now(),
        String(sessionId || "default"),
        normalizeWorktree(worktree),
        String(kind || "other"),
        String(tool || ""),
        String(filePath || ""),
        raw,
        ret,
        saved,
        effModel
      )
    );
  }

  hasActiveFileReadSaving(sessionId, filePath) {
    return Boolean(this._stmt(
      `SELECT 1 FROM file_read_budgets b JOIN savings_events e ON e.id = b.event_id
       WHERE b.session_id = ? AND b.path = ? AND e.saved_bytes > 0`
    ).get(String(sessionId || "default"), normalizePathKey(filePath)));
  }

  // The active budget is discarded at edit/compaction, never the historical event.
  // Keep an uncapped total even when the current slice has no saving left: a later
  // outline may raise its baseline to the full file size.
  recordFileReadSaving({
    sessionId = "default", worktree = "", kind, tool = "", filePath = "",
    fileSize = 0, fileVersion = "", returnedBytes = 0, model = "",
    deductOnly = false, sliceRawBytes = 0
  }) {
    const sid = String(sessionId || "default");
    const key = normalizePathKey(filePath);
    const raw = safeInt(fileSize);
    const ret = safeInt(returnedBytes);
    const slice = safeInt(sliceRawBytes);
    const baseline = deductOnly ? Math.min(raw || slice, slice) : raw;
    if (!key || !raw) {
      if (baseline > ret) this.recordSaving({ sessionId: sid, worktree, kind, tool, filePath, rawBytes: baseline, returnedBytes: ret, model });
      return 0;
    }

    // A pure deduction cannot open a budget. Exhausted budgets still need every
    // byte for later baseline promotion, so do not filter on saved_bytes here.
    if (deductOnly && baseline <= ret && !this._stmt(
      "SELECT 1 FROM file_read_budgets WHERE session_id = ? AND path = ?"
    ).get(sid, key)) return 0;

    return this._tx(() => {
      const existing = this._stmt(
        `SELECT b.event_id, b.file_version, b.total_returned, e.raw_bytes, e.saved_bytes
         FROM file_read_budgets b JOIN savings_events e ON e.id = b.event_id
         WHERE b.session_id = ? AND b.path = ?`
      ).get(sid, key);
      if (existing && existing.file_version === fileVersion) {
        const nextRaw = Math.max(existing.raw_bytes, baseline);
        const total = existing.total_returned + ret;
        const saved = Math.max(0, nextRaw - total);
        this._stmt("UPDATE file_read_budgets SET total_returned = ? WHERE session_id = ? AND path = ?")
          .run(total, sid, key);
        this._stmt("UPDATE savings_events SET raw_bytes = ?, returned_bytes = ?, saved_bytes = ? WHERE id = ?")
          .run(nextRaw, Math.min(nextRaw, total), saved, existing.event_id);
        return Math.max(0, existing.saved_bytes - saved);
      }
      if (existing) {
        this._stmt("DELETE FROM file_read_budgets WHERE session_id = ? AND path = ?").run(sid, key);
      }
      if (baseline <= ret) return 0;

      const event = this._stmt(
        `INSERT INTO savings_events (ts_ms, session_id, worktree, kind, tool, path, raw_bytes, returned_bytes, saved_bytes, model)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        Date.now(), sid, normalizeWorktree(worktree), String(kind || "mcp_read_slices"), String(tool || ""),
        key, baseline, ret, baseline - ret, String(model || "").trim() || this.getSessionModel(sid)
      );
      this._stmt(
        "INSERT INTO file_read_budgets (session_id, path, file_version, event_id, total_returned) VALUES (?, ?, ?, ?, ?)"
      ).run(sid, key, fileVersion, event.lastInsertRowid, ret);
      return 0;
    });
  }

  getSavingsSummary(sessionId = null, { extraSessionIds = [], workspaceSessionId = "", sessionStartMs = 0 } = {}) {
    this.open();
    const aggregateRows = (rows, modelRows = []) => {
      let rawBytes = 0;
      let returnedBytes = 0;
      let savedBytes = 0;
      let eventCount = 0;
      const byKind = {};
      for (const r of rows) {
        const rb = safeInt(r.raw_bytes);
        const retb = safeInt(r.returned_bytes);
        const sb = safeInt(r.saved_bytes);
        const cnt = safeInt(r.cnt, 1);
        rawBytes += rb;
        returnedBytes += retb;
        savedBytes += sb;
        eventCount += cnt;
        const k = String(r.kind || "").trim() || "other";
        if (!byKind[k]) byKind[k] = { savedBytes: 0, estSavedTokens: 0, count: 0 };
        byKind[k].savedBytes += sb;
        byKind[k].estSavedTokens = Math.round(byKind[k].savedBytes / 4);
        byKind[k].count += cnt;
      }
      const byModel = {};
      for (const r of modelRows) {
        const sb = safeInt(r.saved_bytes);
        if (sb <= 0) continue;
        const m = String(r.model || "").trim() || "unknown";
        if (!byModel[m]) byModel[m] = { savedBytes: 0, estSavedTokens: 0 };
        byModel[m].savedBytes += sb;
        byModel[m].estSavedTokens = Math.round(byModel[m].savedBytes / 4);
      }
      return {
        rawBytes,
        returnedBytes,
        savedBytes,
        estSavedTokens: Math.round(savedBytes / 4),
        reductionPct: rawBytes > 0 ? Number(((savedBytes / rawBytes) * 100).toFixed(1)) : 0,
        eventCount,
        byKind,
        byModel
      };
    };

    const lifeRows = this._stmt(
      "SELECT kind, SUM(raw_bytes) AS raw_bytes, SUM(returned_bytes) AS returned_bytes, SUM(saved_bytes) AS saved_bytes, COUNT(*) AS cnt FROM savings_events WHERE saved_bytes > 0 GROUP BY kind"
    ).all();
    const lifeModelRows = this._stmt(
      "SELECT COALESCE(model, '') AS model, SUM(saved_bytes) AS saved_bytes FROM savings_events WHERE saved_bytes > 0 GROUP BY model"
    ).all();

    const filter = this._buildSavingsSessionFilter(sessionId, { extraSessionIds, workspaceSessionId, sessionStartMs });
    let sessRows = [];
    let sessModelRows = [];
    if (filter) {
      sessRows = this._stmt(
        `SELECT kind, SUM(raw_bytes) AS raw_bytes, SUM(returned_bytes) AS returned_bytes, SUM(saved_bytes) AS saved_bytes, COUNT(*) AS cnt
         FROM savings_events WHERE (${filter.whereClause}) AND saved_bytes > 0 GROUP BY kind`
      ).all(...filter.params);
      sessModelRows = this._stmt(
        `SELECT COALESCE(model, '') AS model, SUM(saved_bytes) AS saved_bytes
         FROM savings_events WHERE (${filter.whereClause}) AND saved_bytes > 0 GROUP BY model`
      ).all(...filter.params);
    }

    return {
      session: aggregateRows(sessRows, sessModelRows),
      lifetime: aggregateRows(lifeRows, lifeModelRows)
    };
  }

  _buildSavingsSessionFilter(sessionId, { extraSessionIds = [], workspaceSessionId = "", sessionStartMs = 0 } = {}) {
    const sids = [];
    if (sessionId) sids.push(String(sessionId));
    for (const extra of extraSessionIds) {
      if (extra && !sids.includes(String(extra))) sids.push(String(extra));
    }
    if (sids.length === 0 && !workspaceSessionId) return null;
    const clauses = [];
    const params = [];
    if (sids.length > 0) {
      clauses.push(`session_id IN (${sids.map(() => "?").join(",")})`);
      params.push(...sids);
    }
    if (workspaceSessionId) {
      if (sessionStartMs > 0) {
        clauses.push("(session_id = ? AND ts_ms >= ?)");
        params.push(workspaceSessionId, Math.floor(sessionStartMs));
      } else {
        clauses.push("session_id = ?");
        params.push(workspaceSessionId);
      }
    }
    return { whereClause: clauses.join(" OR "), params };
  }

  getSessionSavingEvents(sessionId = null, { extraSessionIds = [], workspaceSessionId = "", sessionStartMs = 0 } = {}) {
    const filter = this._buildSavingsSessionFilter(sessionId, { extraSessionIds, workspaceSessionId, sessionStartMs });
    if (!filter) return [];
    return this._stmt(
      `SELECT session_id, ts_ms, kind, saved_bytes, COALESCE(model, '') AS model
       FROM savings_events WHERE (${filter.whereClause}) AND saved_bytes > 0 ORDER BY ts_ms ASC`
    )
      .all(...filter.params)
      .map((r) => ({
        sessionId: String(r.session_id || ""),
        tsMs: Number(r.ts_ms || 0),
        kind: String(r.kind || "").trim() || "other",
        savedBytes: safeInt(r.saved_bytes),
        estSavedTokens: Math.round(safeInt(r.saved_bytes) / 4),
        model: String(r.model || "").trim()
      }));
  }

  recordIdleWakeupAction(sessionId, mode, { cooldownSec = 180, tokens = 0 } = {}) {
    const sid = String(sessionId || "default");
    const key = `idle_wakeup:${sid}`;
    const now = Date.now();
    let result = "allow_cooldown";
    this._tx(() => {
      const row = this._stmt("SELECT value_json FROM meta WHERE key = ?").get(key);
      let prev = { lastAtMs: 0, count: 0 };
      if (row) {
        try {
          prev = JSON.parse(row.value_json) || prev;
        } catch {}
      }
      if (now - Number(prev?.lastAtMs || 0) < cooldownSec * 1000) {
        result = "allow_cooldown";
        return;
      }
      this._stmt(
        `INSERT INTO meta (key, value_json, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`
      ).run(key, JSON.stringify({ lastAtMs: now, count: Number(prev?.count || 0) + 1 }), now);
      if (mode === "block" && tokens > 0) {
        const effModel = this.getSessionModel(sid);
        const raw = safeInt(Math.round(tokens * 4));
        if (raw > 0) {
          this._stmt(
            `INSERT INTO savings_events (ts_ms, session_id, worktree, kind, tool, path, raw_bytes, returned_bytes, saved_bytes, model)
             VALUES (?, ?, '', 'idle_wakeup_blocked', 'PreInvocation', '', ?, 0, ?, ?)`
          ).run(now, sid, raw, raw, effModel);
        }
      }
      result = mode;
    });
    return result;
  }

  checkpointWal(mode = "PASSIVE") {
    this.open();
    const safeMode = mode === "TRUNCATE" || mode === "FULL" || mode === "RESTART" ? mode : "PASSIVE";
    try {
      const row = this.db.prepare(`PRAGMA wal_checkpoint(${safeMode});`).get();
      return {
        mode: safeMode,
        busy: Number(row?.busy || 0),
        log: Number(row?.log || 0),
        checkpointed: Number(row?.checkpointed || 0)
      };
    } catch {
      return null;
    }
  }

  pruneStale(days = 7, savingsDays = 180, snapshotDays = 1) {
    const cutoffMs = Date.now() - Math.max(1, days) * 86400000;
    const snapCutoffMs = Date.now() - Math.max(1, Math.min(days, snapshotDays)) * 86400000;
    const savingsCutoffMs = Date.now() - Math.max(7, savingsDays) * 86400000;
    this._tx(() => {
      this._stmt("DELETE FROM file_reads WHERE read_at_ms < ?").run(cutoffMs);
      this._stmt("DELETE FROM file_snapshots WHERE full_read_at_ms < ?").run(snapCutoffMs);
      this._stmt("DELETE FROM outline_cache WHERE updated_at_ms < ?").run(cutoffMs);
      this._stmt("DELETE FROM savings_events WHERE ts_ms < ?").run(savingsCutoffMs);
      this._stmt("DELETE FROM file_read_budgets WHERE event_id NOT IN (SELECT id FROM savings_events)").run();
      this._stmt(
        "DELETE FROM meta WHERE updated_at_ms < ? AND key NOT IN ('last_active_conv','last_active_user_at_ms','prev_main_active_conv','prev_main_user_at_ms','last_prune_ms','island_panel_conv','island_panel_signal_ms','island_manual_conv','island_manual_at_ms','island_manual_base_view_conv')"
      ).run(cutoffMs);
    });
    try {
      const av = Number(this.db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum || 0);
      const fl = Number(this.db.prepare("PRAGMA freelist_count").get()?.freelist_count || 0);
      if (av === 2 && fl > 0) {
        this.db.exec("PRAGMA incremental_vacuum(128);");
      } else if (av === 0 && fl >= 32) {
        const pages = Number(this.db.prepare("PRAGMA page_count").get()?.page_count || 0);
        if (pages <= 4096) {
          this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
          this.db.exec("VACUUM;");
        }
      }
    } catch {}
    this.checkpointWal("TRUNCATE");
  }
}
