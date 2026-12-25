import fs from "node:fs";
import path from "node:path";
import { unwrapPromptPreview, type SessionTreeEntry } from "../tree-session/index.js";
import { readHead } from "../tree-session/storage.js";
import {
  atomicRebuildSqlite,
  canWriteSqlitePath,
  loadSqliteModule,
  openSqliteDb,
  segmentCjk,
  truncateHeadTailUtf8,
  withTransaction,
  type SqliteDatabase,
  type SqliteModule,
} from "./fts-core.js";

export const SEARCH_SCHEMA_VERSION = "4";
export const SEARCH_DB_FILENAME = "search.db";

const INDEXED_ENTRY_TYPES = new Set([
  "user_message",
  "assistant_message",
  "tool_call",
  "tool_result",
  "branch_summary",
  "label",
]);

const OL_USER_INSTRUCTIONS_RE = /<user_instructions\b[^>]*>[\s\S]*?<\/user_instructions>/gi;

export interface SyncIndexResult {
  backend: "sqlite-fts5" | "jsonl-fallback";
  dbPath: string;
  rebuilt: boolean;
  scanned: number;
  updated: number;
  removed: number;
  indexedEntries: number;
  syncMs: number;
}

export interface SessionDiskState {
  sessionId: string;
  sessionDir: string;
  filePath: string;
  headPath: string;
  committedBytes: number;
  fileMtimeMs: number;
  headId: string | null;
}

interface StoredSessionRow {
  session_id: string;
  scope_key: string;
  committed_bytes: number;
  file_mtime_ms: number;
  head_id: string | null;
  cwd: string | null;
  name: string | null;
  entry_count: number;
  updated_at_ms: number;
}

export function resolveSearchDbPath(sessionsRoot: string): string {
  return path.join(path.resolve(sessionsRoot), SEARCH_DB_FILENAME);
}

export function isValidSessionId(sessionId: string): boolean {
  if (!sessionId || sessionId === "." || sessionId === "..") return false;
  return !sessionId.includes("/") && !sessionId.includes("\\") && !sessionId.includes("\0");
}

export function inspectSessionDiskState(sessionsRoot: string, sessionId: string): SessionDiskState | null {
  if (!isValidSessionId(sessionId)) return null;
  const sessionDir = path.join(sessionsRoot, sessionId);
  let dirInfo: fs.Stats;
  try { dirInfo = fs.lstatSync(sessionDir); } catch { return null; }
  if (!dirInfo.isDirectory()) return null;
  const stateDir = path.join(sessionDir, ".state");
  if (fs.lstatSync(stateDir, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  const filePath = path.join(sessionDir, "session.jsonl");
  const headPath = path.join(stateDir, "head.json");
  const fileInfo = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!fileInfo || !fileInfo.isFile()) return null;
  const headInfo = fs.lstatSync(headPath, { throwIfNoEntry: false });
  if (headInfo && !headInfo.isFile()) return null;
  let head: ReturnType<typeof readHead>;
  try { head = readHead(headPath, filePath); } catch { return null; }
  if (head.size < head.bytes) return null;
  return { sessionId, sessionDir, filePath, headPath, committedBytes: head.bytes, fileMtimeMs: fileInfo.mtimeMs, headId: head.headId };
}

export function listSessionDiskStates(sessionsRoot: string): SessionDiskState[] {
  let dirents: fs.Dirent[];
  try { dirents = fs.readdirSync(sessionsRoot, { withFileTypes: true }); } catch { return []; }
  const states: SessionDiskState[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const state = inspectSessionDiskState(sessionsRoot, dirent.name);
    if (state) states.push(state);
  }
  return states;
}

export function unwrapOnlyloopsUserText(raw: string): string {
  let text = raw;
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const envelope = parsed as Record<string, unknown>;
        if (envelope.source === "Feishu") {
          const parts: string[] = [];
          for (const key of ["operator_instruction", "peer_message", "quote"] as const) {
            const part = envelope[key];
            if (part && typeof part === "object" && !Array.isArray(part)) {
              const partText = (part as { text?: unknown }).text;
              if (typeof partText === "string" && partText.trim()) parts.push(partText.trim());
            }
          }
          text = parts.length ? parts.join("\n") : unwrapPromptPreview(raw);
        }
      }
    } catch { /* keep non-JSON prompts verbatim */ }
  }
  return text.replace(OL_USER_INSTRUCTIONS_RE, "").trim();
}

export function extractEntryText(entry: SessionTreeEntry, forIndex = true): string {
  const data = entry.data ?? {};
  if (entry.type === "user_message") return unwrapOnlyloopsUserText(typeof data.text === "string" ? data.text : "");
  if (entry.type === "assistant_message") return typeof data.text === "string" ? data.text.trim() : "";
  if (entry.type === "tool_call") return typeof data.command === "string" ? data.command.trim() : "";
  if (entry.type === "tool_result") {
    const raw = typeof data.output === "string" ? data.output : "";
    return (forIndex ? truncateHeadTailUtf8(raw).text : raw).trim();
  }
  if (entry.type === "branch_summary") return typeof data.summary === "string" ? data.summary.trim() : "";
  if (entry.type === "label") return typeof data.label === "string" ? data.label.trim() : "";
  return "";
}

export interface ParsedLineEntry { entry: SessionTreeEntry; byteOffset: number; byteLen: number; }

export function readCommittedLines(filePath: string, startOffset: number, committedBytes: number): ParsedLineEntry[] {
  if (committedBytes <= startOffset) return [];
  const length = committedBytes - startOffset;
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(filePath, "r");
  let bytesRead = 0;
  try {
    while (bytesRead < length) {
      const n = fs.readSync(fd, buf, bytesRead, length - bytesRead, startOffset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally { fs.closeSync(fd); }
  const results: ParsedLineEntry[] = [];
  let lineStart = 0;
  while (lineStart < bytesRead) {
    let lineEnd = buf.indexOf(0x0a, lineStart);
    if (lineEnd === -1) lineEnd = bytesRead;
    let trimmedEnd = lineEnd;
    if (trimmedEnd > lineStart && buf[trimmedEnd - 1] === 0x0d) trimmedEnd -= 1;
    const byteLen = trimmedEnd - lineStart;
    if (byteLen > 0) {
      const line = buf.toString("utf8", lineStart, trimmedEnd);
      if (line.trim()) {
        try {
          const entry = JSON.parse(line) as SessionTreeEntry;
          if (entry && typeof entry.id === "string" && typeof entry.type === "string") {
            results.push({ entry, byteOffset: startOffset + lineStart, byteLen });
          }
        } catch { /* tolerate malformed legacy lines */ }
      }
    }
    lineStart = lineEnd + 1;
  }
  return results;
}

const SESSION_META_NEEDLE = Buffer.from('"session_meta"');
const SCOPE_SCAN_CHUNK_BYTES = 64 * 1024;
const SCOPE_SCAN_MAX_LINE_BYTES = 1024 * 1024;

function parseSessionMetaScopeKey(line: Buffer): string {
  if (line.length === 0 || line.indexOf(SESSION_META_NEEDLE) === -1) return "";
  try {
    const entry = JSON.parse(line.toString("utf8")) as SessionTreeEntry;
    if (entry?.type === "session_meta" && typeof entry.data?.scopeKey === "string") {
      return entry.data.scopeKey.trim();
    }
  } catch { /* tolerate malformed legacy lines */ }
  return "";
}

/** Read the first non-empty session_meta scopeKey within committedBytes, streaming in bounded chunks. */
export function readSessionScopeKey(state: Pick<SessionDiskState, "filePath" | "committedBytes">): string {
  if (state.committedBytes <= 0) return "";
  let fd: number;
  try { fd = fs.openSync(state.filePath, "r"); } catch { return ""; }
  const chunk = Buffer.alloc(Math.min(SCOPE_SCAN_CHUNK_BYTES, state.committedBytes));
  let offset = 0;
  let remainder: Buffer = Buffer.alloc(0);
  let discarding = false;
  try {
    while (offset < state.committedBytes) {
      const want = Math.min(chunk.length, state.committedBytes - offset);
      const read = fs.readSync(fd, chunk, 0, want, offset);
      if (read <= 0) break;
      offset += read;
      let start = 0;
      while (start < read) {
        const nl = chunk.indexOf(0x0a, start);
        const end = nl === -1 || nl >= read ? read : nl;
        const slice = chunk.subarray(start, end);
        if (nl === -1 || nl >= read) {
          if (!discarding) {
            if (remainder.length + slice.length > SCOPE_SCAN_MAX_LINE_BYTES) {
              remainder = Buffer.alloc(0);
              discarding = true;
            } else {
              remainder = remainder.length ? Buffer.concat([remainder, slice]) : Buffer.from(slice);
            }
          }
          break;
        }
        if (!discarding) {
          const line = remainder.length ? Buffer.concat([remainder, slice]) : slice;
          const scopeKey = parseSessionMetaScopeKey(line);
          if (scopeKey) return scopeKey;
        }
        remainder = Buffer.alloc(0);
        discarding = false;
        start = nl + 1;
      }
    }
    if (!discarding && remainder.length) return parseSessionMetaScopeKey(remainder);
  } catch { /* treat unreadable files as unscoped */ } finally {
    fs.closeSync(fd);
  }
  return "";
}

export function computeActiveEntryIds(parentById: Map<string, string | null>, headId: string | null): Set<string> | null {
  if (!headId || !parentById.has(headId)) return null;
  const active = new Set<string>();
  let current: string | null | undefined = headId;
  while (current && !active.has(current)) {
    active.add(current);
    current = parentById.get(current);
  }
  return active;
}

function createSchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      session_dir TEXT NOT NULL,
      scope_key TEXT NOT NULL DEFAULT '',
      cwd TEXT,
      name TEXT,
      committed_bytes INTEGER NOT NULL,
      file_mtime_ms REAL NOT NULL,
      head_id TEXT,
      entry_count INTEGER NOT NULL,
      updated_at_ms REAL NOT NULL
    );
    CREATE INDEX idx_sessions_scope ON sessions(scope_key);
    CREATE TABLE entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      parent_id TEXT,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      ts_ms REAL NOT NULL,
      cwd TEXT,
      is_active INTEGER NOT NULL,
      byte_offset INTEGER NOT NULL,
      byte_len INTEGER NOT NULL,
      UNIQUE(session_id, entry_id)
    );
    CREATE INDEX idx_entries_session_seq ON entries(session_id, seq);
    CREATE INDEX idx_entries_type_ts ON entries(type, ts_ms);
    CREATE INDEX idx_entries_cwd_ts ON entries(cwd, ts_ms);
    CREATE VIRTUAL TABLE entries_fts USING fts5(
      text, content='', contentless_delete=1, tokenize="porter unicode61 tokenchars '_'"
    );
  `);
  db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)").run("schema_version", SEARCH_SCHEMA_VERSION);
}

function deleteSessionRows(db: SqliteDatabase, sessionId: string): void {
  db.prepare("DELETE FROM entries_fts WHERE rowid IN (SELECT id FROM entries WHERE session_id = ?)").run(sessionId);
  db.prepare("DELETE FROM entries WHERE session_id = ?").run(sessionId);
  db.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
}

function recomputeSessionActiveFlags(db: SqliteDatabase, sessionId: string, headId: string | null): void {
  const rows = db.prepare("SELECT id, entry_id, parent_id FROM entries WHERE session_id = ?").all(sessionId) as Array<{ id: number; entry_id: string; parent_id: string | null }>;
  const parentById = new Map<string, string | null>();
  for (const row of rows) parentById.set(row.entry_id, row.parent_id);
  const active = computeActiveEntryIds(parentById, headId);
  const update = db.prepare("UPDATE entries SET is_active = ? WHERE id = ?");
  for (const row of rows) update.run(active === null ? 1 : active.has(row.entry_id) ? 1 : 0, row.id);
}

function syncSessionIntoDb(db: SqliteDatabase, state: SessionDiskState, prev: StoredSessionRow | undefined): number {
  const mustReset = !prev || state.committedBytes < prev.committed_bytes || (state.committedBytes === prev.committed_bytes && state.fileMtimeMs !== prev.file_mtime_ms);
  const startOffset = mustReset ? 0 : prev.committed_bytes;
  if (!mustReset && state.committedBytes === prev.committed_bytes) {
    if (state.headId !== prev.head_id) {
      recomputeSessionActiveFlags(db, state.sessionId, state.headId);
      db.prepare("UPDATE sessions SET head_id = ?, file_mtime_ms = ? WHERE session_id = ?").run(state.headId, state.fileMtimeMs, state.sessionId);
    }
    return 0;
  }
  if (mustReset && prev) deleteSessionRows(db, state.sessionId);

  let cwd = mustReset ? null : prev.cwd;
  let name = mustReset ? null : prev.name;
  let scopeKey = mustReset ? "" : prev.scope_key;
  let seq = mustReset ? 0 : prev.entry_count;
  let updatedAtMs = mustReset ? state.fileMtimeMs : Math.max(prev.updated_at_ms, state.fileMtimeMs);
  const parsed = readCommittedLines(state.filePath, startOffset, state.committedBytes);
  const insertEntry = db.prepare(`INSERT OR IGNORE INTO entries(session_id, entry_id, parent_id, seq, type, ts_ms, cwd, is_active, byte_offset, byte_len) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`);
  const insertFts = db.prepare("INSERT INTO entries_fts(rowid, text) VALUES (?, ?)");
  let added = 0;
  let discoveredNewCwd = false;
  for (const { entry, byteOffset, byteLen } of parsed) {
    const data = entry.data ?? {};
    const parsedTs = Date.parse(entry.timestamp);
    const tsMs = Number.isFinite(parsedTs) ? parsedTs : state.fileMtimeMs;
    if (tsMs > updatedAtMs) updatedAtMs = tsMs;
    if (entry.type === "session_meta") {
      if (!cwd && typeof data.cwd === "string" && data.cwd.trim()) { cwd = data.cwd.trim(); discoveredNewCwd = true; }
      if (typeof data.name === "string" && data.name.trim()) name = data.name.trim();
      if (!scopeKey && typeof data.scopeKey === "string" && data.scopeKey.trim()) scopeKey = data.scopeKey.trim();
    }
    const res = insertEntry.run(state.sessionId, entry.id, typeof entry.parentId === "string" ? entry.parentId : null, seq, entry.type, tsMs, cwd, byteOffset, byteLen);
    seq += 1;
    if (Number(res.changes) === 0) continue;
    added += 1;
    if (INDEXED_ENTRY_TYPES.has(entry.type)) {
      const text = extractEntryText(entry, true);
      if (text) insertFts.run(res.lastInsertRowid, segmentCjk(text));
    }
  }
  if (discoveredNewCwd && cwd) db.prepare("UPDATE entries SET cwd = ? WHERE session_id = ? AND cwd IS NULL").run(cwd, state.sessionId);
  db.prepare(`
    INSERT INTO sessions(session_id, session_dir, scope_key, cwd, name, committed_bytes, file_mtime_ms, head_id, entry_count, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      session_dir = excluded.session_dir, scope_key = excluded.scope_key, cwd = excluded.cwd, name = excluded.name,
      committed_bytes = excluded.committed_bytes, file_mtime_ms = excluded.file_mtime_ms, head_id = excluded.head_id,
      entry_count = excluded.entry_count, updated_at_ms = excluded.updated_at_ms
  `).run(state.sessionId, state.sessionDir, scopeKey, cwd, name, state.committedBytes, state.fileMtimeMs, state.headId, seq, updatedAtMs);
  recomputeSessionActiveFlags(db, state.sessionId, state.headId);
  return added;
}

function populateFullDatabase(db: SqliteDatabase, states: SessionDiskState[]): { entries: number } {
  createSchema(db);
  let entries = 0;
  withTransaction(db, () => { for (const state of states) entries += syncSessionIntoDb(db, state, undefined); });
  return { entries };
}

export function hasValidSchema(db: SqliteDatabase): boolean {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get("schema_version") as { value?: string } | undefined;
    return row?.value === SEARCH_SCHEMA_VERSION;
  } catch { return false; }
}

function openReadyWritableDb(sqlite: SqliteModule, dbPath: string, states: SessionDiskState[], forceReindex = false) {
  if (forceReindex || !fs.existsSync(dbPath)) {
    let entries = 0;
    atomicRebuildSqlite(sqlite, dbPath, (db) => { entries = populateFullDatabase(db, states).entries; });
    return { db: openSqliteDb(sqlite, dbPath, false), rebuilt: true, indexedEntries: entries };
  }
  try {
    const db = openSqliteDb(sqlite, dbPath, false);
    if (hasValidSchema(db)) return { db, rebuilt: false, indexedEntries: 0 };
    db.close();
  } catch { /* rebuild atomically */ }
  let entries = 0;
  atomicRebuildSqlite(sqlite, dbPath, (db) => { entries = populateFullDatabase(db, states).entries; });
  return { db: openSqliteDb(sqlite, dbPath, false), rebuilt: true, indexedEntries: entries };
}

export function syncSessionIndex(sessionsRoot: string, options: { forceReindex?: boolean } = {}): SyncIndexResult {
  const started = performance.now();
  const root = path.resolve(sessionsRoot);
  const dbPath = resolveSearchDbPath(root);
  const sqlite = loadSqliteModule();
  if (!sqlite || !fs.existsSync(root) || !canWriteSqlitePath(dbPath)) {
    return { backend: "jsonl-fallback", dbPath, rebuilt: false, scanned: 0, updated: 0, removed: 0, indexedEntries: 0, syncMs: Number((performance.now() - started).toFixed(2)) };
  }
  const states = listSessionDiskStates(root);
  const opened = openReadyWritableDb(sqlite, dbPath, states, options.forceReindex);
  const { db } = opened;
  try {
    if (opened.rebuilt) {
      return { backend: "sqlite-fts5", dbPath, rebuilt: true, scanned: states.length, updated: states.length, removed: 0, indexedEntries: opened.indexedEntries, syncMs: Number((performance.now() - started).toFixed(2)) };
    }
    const existingRows = db.prepare("SELECT * FROM sessions").all() as unknown as StoredSessionRow[];
    const existing = new Map(existingRows.map((row) => [row.session_id, row]));
    const liveIds = new Set(states.map((s) => s.sessionId));
    let removed = 0;
    let updated = 0;
    let indexedEntries = 0;
    withTransaction(db, () => {
      for (const sessionId of existing.keys()) {
        if (!liveIds.has(sessionId)) { deleteSessionRows(db, sessionId); removed += 1; }
      }
      for (const state of states) {
        const prev = existing.get(state.sessionId);
        if (prev && prev.committed_bytes === state.committedBytes && prev.file_mtime_ms === state.fileMtimeMs && prev.head_id === state.headId) continue;
        indexedEntries += syncSessionIntoDb(db, state, prev);
        updated += 1;
      }
    });
    return { backend: "sqlite-fts5", dbPath, rebuilt: false, scanned: states.length, updated, removed, indexedEntries, syncMs: Number((performance.now() - started).toFixed(2)) };
  } finally { db.close(); }
}
