import fs from "node:fs";
import path from "node:path";
import { readSessionRuntime } from "../../session-runtime.js";
import type { SessionTreeEntry } from "../tree-session/index.js";
import {
  aggregateRankedGroups,
  buildSearchQuery,
  buildSnippet,
  canWriteSqlitePath,
  DEFAULT_SHOW_TEXT_BYTES,
  DEFAULT_SNIPPET_MAX_CHARS,
  loadSqliteModule,
  matchesCompiledQuery,
  openSqliteDb,
  parseSinceMs,
  ROLE_WEIGHT,
  scoreEntry,
  truncateHeadTailUtf8,
  type AggregatableCandidate,
  type CompiledSearchQuery,
  type QueryTier,
  type SqliteDatabase,
} from "./fts-core.js";
import {
  computeActiveEntryIds,
  extractEntryText,
  hasValidSchema,
  inspectSessionDiskState,
  isValidSessionId,
  listSessionDiskStates,
  readCommittedLines,
  resolveSearchDbPath,
  SEARCH_SCHEMA_VERSION,
  syncSessionIndex,
} from "./indexer.js";

export type SearchBackend = "sqlite-fts5" | "sqlite-fts5-readonly" | "jsonl-fallback";
export type SearchEntryFilter = "user" | "assistant" | "tool_call" | "tool_result";

const FILTER_TO_DB_TYPE: Record<SearchEntryFilter, string> = {
  user: "user_message",
  assistant: "assistant_message",
  tool_call: "tool_call",
  tool_result: "tool_result",
};

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;
const DEFAULT_SHOW_CONTEXT = 3;
const MAX_SHOW_CONTEXT = 50;

export interface SearchOptions {
  query: string;
  cwd?: string;
  callerCwd?: string;
  type?: SearchEntryFilter;
  since?: string;
  session?: string;
  scope?: string;
  includeAbandoned?: boolean;
  includeCurrent?: boolean;
  flat?: boolean;
  excludeSessionDir?: string;
  excludeSessionId?: string;
  limit?: number;
  readOnly?: boolean;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface SearchTopMatch { entry_id: string; seq: number; type: string; ts: string; snippet: string; }
export interface SearchResultItem {
  session_id: string;
  name?: string;
  cwd?: string;
  updated_at: string;
  match_count: number;
  score: number;
  top_match: SearchTopMatch;
}
export interface SearchResponse {
  sessions_dir: string;
  query: string;
  fts_query: string;
  backend: SearchBackend;
  relaxed: boolean;
  query_ms: number;
  sync: { scanned: number; updated: number; sync_ms: number };
  total_sessions: number;
  items: SearchResultItem[];
}
export interface ShowOptions { aroundEntryId: string; context?: number; full?: boolean; scope?: string; env?: NodeJS.ProcessEnv; }
export interface ShowEntry { entry_id: string; seq: number; type: string; ts: string; is_active: boolean; text: string; truncated: boolean; }
export interface ShowResponse { session_id: string; target_entry_id: string; window: { before: number; after: number }; entries: ShowEntry[]; }
export interface ListSessionsOptions {
  cwd?: string;
  callerCwd?: string;
  since?: string;
  scope?: string;
  includeCurrent?: boolean;
  excludeSessionDir?: string;
  excludeSessionId?: string;
  limit?: number;
  readOnly?: boolean;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
}
export interface SessionListItem {
  session_id: string;
  name?: string;
  cwd?: string;
  updated_at: string;
  entry_count: number;
  head_id: string | null;
}
export interface ListSessionsResponse {
  sessions_dir: string;
  backend: SearchBackend;
  query_ms: number;
  sync: { scanned: number; updated: number; sync_ms: number };
  total_sessions: number;
  items: SessionListItem[];
}
export interface SearchStatus {
  db_path: string; exists: boolean; backend: SearchBackend; schema_version?: string;
  sessions: number; entries: number; active_entries: number; db_bytes: number;
}

function makeDirectoryKeyFn(): (value: string) => string {
  const cache = new Map<string, string>();
  return (value: string) => {
    const abs = path.resolve(value);
    const cached = cache.get(abs);
    if (cached) return cached;
    let key = abs;
    try { key = fs.realpathSync.native(abs); } catch { /* keep absolute path for deleted dirs */ }
    cache.set(abs, key);
    return key;
  };
}

export function resolveCurrentSessionId(sessionsRoot: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const runtimeId = readSessionRuntime(undefined, env)?.sessionId;
  if (runtimeId) return runtimeId;
  const sessionDir = env.ONLYLOOPS_SESSION?.trim();
  if (!sessionDir) return undefined;
  const directoryKey = makeDirectoryKeyFn();
  if (directoryKey(path.dirname(path.resolve(sessionDir))) !== directoryKey(sessionsRoot)) return undefined;
  const id = path.basename(path.resolve(sessionDir));
  return isValidSessionId(id) ? id : undefined;
}

function resolveEffectiveScope(requestedScope: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  const lockedScope = readSessionRuntime(undefined, env)?.searchScope;
  const reqScope = requestedScope?.trim();
  if (lockedScope) {
    if (reqScope && reqScope !== lockedScope) throw new Error(`Scope "${reqScope}" is disallowed while search scope is locked.`);
    return lockedScope;
  }
  return reqScope || undefined;
}

export function readEntryAt(filePath: string, byteOffset: number, byteLen: number, committedBytes: number): SessionTreeEntry | null {
  if (byteOffset < 0 || byteLen <= 0 || byteOffset + byteLen > committedBytes) return null;
  const buf = Buffer.alloc(byteLen);
  const fd = fs.openSync(filePath, "r");
  try {
    let read = 0;
    while (read < byteLen) {
      const n = fs.readSync(fd, buf, read, byteLen - read, byteOffset + read);
      if (n <= 0) return null;
      read += n;
    }
  } finally { fs.closeSync(fd); }
  try { return JSON.parse(buf.toString("utf8")) as SessionTreeEntry; } catch { return null; }
}

interface CandidateRow extends AggregatableCandidate {
  session_id: string; session_dir: string; session_name: string | null; session_updated_at_ms: number;
  entry_id: string; seq: number; type: string; cwd: string | null;
  byte_offset: number; byte_len: number; fallbackText?: string;
}

function shouldExcludeSession(sessionId: string, sessionDir: string, options: SearchOptions, excludeSessionId: string | undefined, excludeDirResolved: string | undefined): boolean {
  if (options.session) return sessionId !== options.session;
  if (options.includeCurrent) return false;
  if (excludeSessionId && sessionId === excludeSessionId) return true;
  if (excludeDirResolved && path.resolve(sessionDir) === excludeDirResolved) return true;
  return false;
}

function toResultItems(candidates: CandidateRow[], limit: number, flat: boolean, loadSnippet: (row: CandidateRow) => string): { totalSessions: number; items: SearchResultItem[] } {
  const uniqueSessions = new Set(candidates.map((c) => c.session_id)).size;
  if (flat) {
    const sorted = [...candidates].sort((a, b) => b.score - a.score || b.tsMs - a.tsMs || a.session_id.localeCompare(b.session_id)).slice(0, limit);
    return {
      totalSessions: uniqueSessions,
      items: sorted.map((row) => ({
        session_id: row.session_id,
        ...(row.session_name ? { name: row.session_name } : {}),
        ...(row.cwd ? { cwd: row.cwd } : {}),
        updated_at: new Date(row.session_updated_at_ms).toISOString(),
        match_count: 1,
        score: Number(row.score.toFixed(4)),
        top_match: { entry_id: row.entry_id, seq: row.seq, type: row.type, ts: new Date(row.tsMs).toISOString(), snippet: loadSnippet(row) },
      })),
    };
  }
  const { total, winners } = aggregateRankedGroups(candidates, limit);
  return {
    totalSessions: total,
    items: winners.map(({ best, matchCount, score }) => ({
      session_id: best.session_id,
      ...(best.session_name ? { name: best.session_name } : {}),
      ...(best.cwd ? { cwd: best.cwd } : {}),
      updated_at: new Date(best.session_updated_at_ms).toISOString(),
      match_count: matchCount,
      score: Number(score.toFixed(4)),
      top_match: { entry_id: best.entry_id, seq: best.seq, type: best.type, ts: new Date(best.tsMs).toISOString(), snippet: loadSnippet(best) },
    })),
  };
}

function activeTermsForTier(compiled: CompiledSearchQuery, tier: QueryTier): string[] {
  if (tier === "relaxed") return compiled.relaxedTerms ?? compiled.terms;
  if (tier === "and") return compiled.andTerms ?? compiled.terms;
  return compiled.terms;
}

function scanJsonlCandidates(
  root: string, options: SearchOptions, compiled: CompiledSearchQuery, tier: QueryTier,
  effectiveScope: string | undefined, excludeSessionId: string | undefined,
  filterCwdKey: string | undefined, boostCwdKey: string | undefined,
  sinceMs: number | undefined, directoryKey: (v: string) => string, nowMs: number,
): CandidateRow[] {
  const excludeDirResolved = options.excludeSessionDir ? path.resolve(options.excludeSessionDir) : undefined;
  const dbType = options.type ? FILTER_TO_DB_TYPE[options.type] : undefined;
  const candidates: CandidateRow[] = [];
  for (const state of listSessionDiskStates(root)) {
    if (shouldExcludeSession(state.sessionId, state.sessionDir, options, excludeSessionId, excludeDirResolved)) continue;
    const parsed = readCommittedLines(state.filePath, 0, state.committedBytes);
    const parentById = new Map<string, string | null>();
    let cwd: string | null = null; let name: string | null = null; let scopeKey = ""; let updatedAtMs = state.fileMtimeMs;
    for (const { entry } of parsed) {
      parentById.set(entry.id, typeof entry.parentId === "string" ? entry.parentId : null);
      const parsedTs = Date.parse(entry.timestamp);
      if (Number.isFinite(parsedTs) && parsedTs > updatedAtMs) updatedAtMs = parsedTs;
      if (entry.type === "session_meta") {
        if (!cwd && typeof entry.data?.cwd === "string" && entry.data.cwd.trim()) cwd = entry.data.cwd.trim();
        if (typeof entry.data?.name === "string" && entry.data.name.trim()) name = entry.data.name.trim();
        if (!scopeKey && typeof entry.data?.scopeKey === "string" && entry.data.scopeKey.trim()) scopeKey = entry.data.scopeKey.trim();
      }
    }
    if (effectiveScope && scopeKey !== effectiveScope) continue;
    if (filterCwdKey && (!cwd || directoryKey(cwd) !== filterCwdKey)) continue;
    const activeIds = options.includeAbandoned ? null : computeActiveEntryIds(parentById, state.headId);
    parsed.forEach(({ entry, byteOffset, byteLen }, seq) => {
      if (dbType && entry.type !== dbType) return;
      if (!ROLE_WEIGHT[entry.type]) return;
      if (!options.includeAbandoned && activeIds !== null && !activeIds.has(entry.id)) return;
      const parsedTs = Date.parse(entry.timestamp);
      const tsMs = Number.isFinite(parsedTs) ? parsedTs : state.fileMtimeMs;
      if (sinceMs !== undefined && tsMs < sinceMs) return;
      const text = extractEntryText(entry, true);
      if (!text || !matchesCompiledQuery(text, compiled, tier)) return;
      const lower = text.toLowerCase();
      const scoreTerms = activeTermsForTier(compiled, tier);
      let matchedTerms = 0;
      for (const term of scoreTerms) if (lower.includes(term)) matchedTerms += 1;
      candidates.push({
        groupId: state.sessionId, session_id: state.sessionId, session_dir: state.sessionDir,
        session_name: name, session_updated_at_ms: updatedAtMs, entry_id: entry.id, seq, type: entry.type,
        tsMs, cwd, byte_offset: byteOffset, byte_len: byteLen,
        score: scoreEntry(1 + matchedTerms * 0.25, entry.type, Boolean(boostCwdKey && cwd && directoryKey(cwd) === boostCwdKey), tsMs, nowMs),
        fallbackText: text,
      });
    });
  }
  return candidates;
}

function querySqlitePool(
  db: SqliteDatabase, ftsQuery: string, options: SearchOptions,
  effectiveScope: string | undefined, excludeSessionId: string | undefined,
  filterCwdKey: string | undefined, boostCwdKey: string | undefined,
  sinceMs: number | undefined, directoryKey: (v: string) => string, limit: number, nowMs: number,
): CandidateRow[] {
  const excludeDirResolved = options.excludeSessionDir ? path.resolve(options.excludeSessionDir) : undefined;
  const where: string[] = ["entries_fts MATCH ?"];
  const params: unknown[] = [ftsQuery];
  if (effectiveScope) { where.push("s.scope_key = ?"); params.push(effectiveScope); }
  if (options.type) { where.push("e.type = ?"); params.push(FILTER_TO_DB_TYPE[options.type]); }
  if (!options.includeAbandoned) where.push("e.is_active = 1");
  if (sinceMs !== undefined) { where.push("e.ts_ms >= ?"); params.push(sinceMs); }
  if (options.session) { where.push("e.session_id = ?"); params.push(options.session); }
  else if (!options.includeCurrent) {
    if (excludeSessionId) { where.push("e.session_id != ?"); params.push(excludeSessionId); }
    if (excludeDirResolved) { where.push("s.session_dir != ?"); params.push(excludeDirResolved); }
  }
  if (filterCwdKey) {
    const cwdRows = db.prepare("SELECT DISTINCT cwd FROM sessions WHERE cwd IS NOT NULL").all() as Array<{ cwd: string }>;
    const matchingCwds = cwdRows.map((r) => r.cwd).filter((cwd) => directoryKey(cwd) === filterCwdKey);
    if (!matchingCwds.length) return [];
    where.push(`e.cwd IN (${matchingCwds.map(() => "?").join(", ")})`);
    params.push(...matchingCwds);
  }
  const poolSize = Math.max(200, limit * 25);
  const rows = db.prepare(`
    SELECT e.session_id, s.session_dir, s.name AS session_name, s.updated_at_ms AS session_updated_at_ms,
           e.entry_id, e.seq, e.type, e.ts_ms, e.cwd, e.byte_offset, e.byte_len, bm25(entries_fts) AS raw_bm25
    FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid JOIN sessions s ON s.session_id = e.session_id
    WHERE ${where.join(" AND ")} ORDER BY raw_bm25 ASC LIMIT ?
  `).all(...params, poolSize);
  return rows.map((row) => {
    const cwd = typeof row.cwd === "string" ? row.cwd : null;
    const type = String(row.type);
    const tsMs = Number(row.ts_ms);
    const rawBm25 = Number(row.raw_bm25);
    const baseScore = Number.isFinite(rawBm25) ? Math.max(0.01, -rawBm25) : 0.01;
    return {
      groupId: String(row.session_id), session_id: String(row.session_id), session_dir: String(row.session_dir),
      session_name: typeof row.session_name === "string" ? row.session_name : null,
      session_updated_at_ms: Number(row.session_updated_at_ms), entry_id: String(row.entry_id),
      seq: Number(row.seq), type, tsMs, cwd, byte_offset: Number(row.byte_offset), byte_len: Number(row.byte_len),
      score: scoreEntry(baseScore, type, Boolean(boostCwdKey && cwd && directoryKey(cwd) === boostCwdKey), tsMs, nowMs),
    };
  });
}

export function searchSessions(sessionsRoot: string, options: SearchOptions): SearchResponse {
  const started = performance.now();
  const root = path.resolve(sessionsRoot);
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(options.limit ?? DEFAULT_LIMIT)));
  const effectiveScope = resolveEffectiveScope(options.scope, env);
  const excludeSessionId = options.excludeSessionId ?? resolveCurrentSessionId(root, env);
  const compiled = buildSearchQuery(options.query);
  const directoryKey = makeDirectoryKeyFn();
  const callerCwd = options.callerCwd ?? process.cwd();
  const filterCwdKey = options.cwd && options.cwd !== "all" ? directoryKey(options.cwd === "current" ? callerCwd : options.cwd) : undefined;
  const boostCwdKey = filterCwdKey ? undefined : directoryKey(callerCwd);
  const sinceMs = options.since ? parseSinceMs(options.since, nowMs) : undefined;
  const dbPath = resolveSearchDbPath(root);
  const sqlite = loadSqliteModule();
  const forceReadOnly = Boolean(options.readOnly) || !canWriteSqlitePath(dbPath);
  let backend: SearchBackend = "jsonl-fallback";
  let syncInfo = { scanned: 0, updated: 0, sync_ms: 0 };
  if (sqlite && fs.existsSync(root)) {
    if (!forceReadOnly) {
      const sync = syncSessionIndex(root);
      syncInfo = { scanned: sync.scanned, updated: sync.updated, sync_ms: sync.syncMs };
      if (sync.backend === "sqlite-fts5") backend = "sqlite-fts5";
    } else if (fs.existsSync(dbPath)) backend = "sqlite-fts5-readonly";
  }
  if (!compiled || !fs.existsSync(root)) {
    return { sessions_dir: root, query: options.query, fts_query: compiled?.ftsQuery ?? "", backend, relaxed: false, query_ms: Number((performance.now() - started).toFixed(2)), sync: syncInfo, total_sessions: 0, items: [] };
  }
  let ftsQueryUsed = compiled.ftsQuery;
  let tier: QueryTier = "strict";
  let relaxed = false;
  if (backend !== "jsonl-fallback" && sqlite) {
    let db: SqliteDatabase | undefined;
    try {
      db = openSqliteDb(sqlite, dbPath, true);
      if (!hasValidSchema(db)) {
        // Older or incompatible FTS5 token schemas (e.g. v3 unigram vs v4 bigram+tail)
        // silently return 0 hits on read-only queries instead of throwing.
        db.close(); db = undefined;
        backend = "jsonl-fallback";
      } else {
        let candidates = querySqlitePool(db, compiled.ftsQuery, options, effectiveScope, excludeSessionId, filterCwdKey, boostCwdKey, sinceMs, directoryKey, limit, nowMs);
        if (!candidates.length && compiled.andFtsQuery) {
          candidates = querySqlitePool(db, compiled.andFtsQuery, options, effectiveScope, excludeSessionId, filterCwdKey, boostCwdKey, sinceMs, directoryKey, limit, nowMs);
          if (candidates.length) { tier = "and"; ftsQueryUsed = compiled.andFtsQuery; }
        }
        if (!candidates.length && compiled.relaxedFtsQuery) {
          candidates = querySqlitePool(db, compiled.relaxedFtsQuery, options, effectiveScope, excludeSessionId, filterCwdKey, boostCwdKey, sinceMs, directoryKey, limit, nowMs);
          if (candidates.length) { tier = "relaxed"; relaxed = true; ftsQueryUsed = compiled.relaxedFtsQuery; }
        }
        db.close(); db = undefined;
        const snippetTerms = activeTermsForTier(compiled, tier);
        const { totalSessions, items } = toResultItems(candidates, limit, Boolean(options.flat), (row) => {
          const state = inspectSessionDiskState(root, row.session_id);
          if (!state) return "";
          const entry = readEntryAt(state.filePath, row.byte_offset, row.byte_len, state.committedBytes);
          return entry ? buildSnippet(extractEntryText(entry, false), snippetTerms, DEFAULT_SNIPPET_MAX_CHARS) : "";
        });
        return { sessions_dir: root, query: options.query, fts_query: ftsQueryUsed, backend, relaxed, query_ms: Number((performance.now() - started).toFixed(2)), sync: syncInfo, total_sessions: totalSessions, items };
      }
    } catch {
      try { db?.close(); } catch { /* ignore */ }
      backend = "jsonl-fallback";
    }
  }
  let candidates = scanJsonlCandidates(root, options, compiled, "strict", effectiveScope, excludeSessionId, filterCwdKey, boostCwdKey, sinceMs, directoryKey, nowMs);
  if (!candidates.length && compiled.andFtsQuery) {
    candidates = scanJsonlCandidates(root, options, compiled, "and", effectiveScope, excludeSessionId, filterCwdKey, boostCwdKey, sinceMs, directoryKey, nowMs);
    if (candidates.length) { tier = "and"; ftsQueryUsed = compiled.andFtsQuery; }
  }
  if (!candidates.length && compiled.relaxedFtsQuery) {
    candidates = scanJsonlCandidates(root, options, compiled, "relaxed", effectiveScope, excludeSessionId, filterCwdKey, boostCwdKey, sinceMs, directoryKey, nowMs);
    if (candidates.length) { tier = "relaxed"; relaxed = true; ftsQueryUsed = compiled.relaxedFtsQuery; }
  }
  const snippetTerms = activeTermsForTier(compiled, tier);
  const { totalSessions, items } = toResultItems(candidates, limit, Boolean(options.flat), (row) => buildSnippet(row.fallbackText ?? "", snippetTerms, DEFAULT_SNIPPET_MAX_CHARS));
  return { sessions_dir: root, query: options.query, fts_query: ftsQueryUsed, backend: "jsonl-fallback", relaxed, query_ms: Number((performance.now() - started).toFixed(2)), sync: syncInfo, total_sessions: totalSessions, items };
}

function formatShowEntry(entry: SessionTreeEntry, seq: number, isActive: boolean, full: boolean): ShowEntry {
  const raw = extractEntryText(entry, false) || JSON.stringify(entry.data ?? {});
  const capped = full ? { text: raw, truncated: false } : truncateHeadTailUtf8(raw, DEFAULT_SHOW_TEXT_BYTES, 3072, 1024);
  return { entry_id: entry.id, seq, type: entry.type, ts: entry.timestamp, is_active: isActive, text: capped.text, truncated: capped.truncated };
}

export function showSessionContext(sessionsRoot: string, sessionId: string, options: ShowOptions): ShowResponse {
  const root = path.resolve(sessionsRoot);
  const env = options.env ?? process.env;
  const effectiveScope = resolveEffectiveScope(options.scope, env);
  if (!isValidSessionId(sessionId)) throw new Error(`Invalid session id: ${sessionId}`);
  const state = inspectSessionDiskState(root, sessionId);
  if (!state) throw new Error(`Session not found or unreadable: ${sessionId}`);
  const context = Math.max(0, Math.min(MAX_SHOW_CONTEXT, Math.floor(options.context ?? DEFAULT_SHOW_CONTEXT)));
  const full = Boolean(options.full);
  const dbPath = resolveSearchDbPath(root);
  const sqlite = loadSqliteModule();
  if (sqlite && fs.existsSync(dbPath)) {
    const db = openSqliteDb(sqlite, dbPath, true);
    try {
      const sessionRow = db.prepare("SELECT committed_bytes, file_mtime_ms, head_id, scope_key FROM sessions WHERE session_id = ?").get(sessionId) as { committed_bytes?: number; file_mtime_ms?: number; head_id?: string | null; scope_key?: string } | undefined;
      if (sessionRow && Number(sessionRow.committed_bytes) === state.committedBytes && Number(sessionRow.file_mtime_ms) === state.fileMtimeMs && (sessionRow.head_id ?? null) === state.headId) {
        if (effectiveScope && (sessionRow.scope_key ?? "") !== effectiveScope) {
          throw new Error(`Session "${sessionId}" is outside the active search scope.`);
        }
        const target = db.prepare("SELECT seq FROM entries WHERE session_id = ? AND entry_id = ?").get(sessionId, options.aroundEntryId) as { seq?: number } | undefined;
        if (target && Number.isInteger(target.seq)) {
          const rows = db.prepare("SELECT seq, is_active, byte_offset, byte_len FROM entries WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq ASC")
            .all(sessionId, target.seq! - context, target.seq! + context) as Array<{ seq: number; is_active: number; byte_offset: number; byte_len: number }>;
          const entries: ShowEntry[] = [];
          for (const row of rows) {
            const entry = readEntryAt(state.filePath, row.byte_offset, row.byte_len, state.committedBytes);
            if (entry) entries.push(formatShowEntry(entry, row.seq, row.is_active === 1, full));
          }
          const targetIdx = entries.findIndex((e) => e.entry_id === options.aroundEntryId);
          return {
            session_id: sessionId, target_entry_id: options.aroundEntryId,
            window: { before: targetIdx >= 0 ? targetIdx : 0, after: targetIdx >= 0 ? Math.max(0, entries.length - targetIdx - 1) : 0 },
            entries,
          };
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("outside the active search scope")) throw error;
    } finally { db.close(); }
  }
  const parsed = readCommittedLines(state.filePath, 0, state.committedBytes);
  const parentById = new Map<string, string | null>();
  let scopeKey = ""; let targetIdx = -1;
  parsed.forEach(({ entry }, idx) => {
    parentById.set(entry.id, typeof entry.parentId === "string" ? entry.parentId : null);
    if (entry.type === "session_meta" && !scopeKey && typeof entry.data?.scopeKey === "string" && entry.data.scopeKey.trim()) scopeKey = entry.data.scopeKey.trim();
    if (entry.id === options.aroundEntryId) targetIdx = idx;
  });
  if (effectiveScope && scopeKey !== effectiveScope) throw new Error(`Session "${sessionId}" is outside the active search scope.`);
  if (targetIdx === -1) throw new Error(`Entry "${options.aroundEntryId}" not found in session "${sessionId}".`);
  const activeIds = computeActiveEntryIds(parentById, state.headId);
  const start = Math.max(0, targetIdx - context);
  const end = Math.min(parsed.length, targetIdx + context + 1);
  return {
    session_id: sessionId, target_entry_id: options.aroundEntryId,
    window: { before: targetIdx - start, after: end - targetIdx - 1 },
    entries: parsed.slice(start, end).map((item, idx) => formatShowEntry(item.entry, start + idx, activeIds === null || activeIds.has(item.entry.id), full)),
  };
}

export function getSearchStatus(sessionsRoot: string): SearchStatus {
  const root = path.resolve(sessionsRoot);
  const dbPath = resolveSearchDbPath(root);
  const sqlite = loadSqliteModule();
  const stat = fs.statSync(dbPath, { throwIfNoEntry: false });
  if (!sqlite) {
    return { db_path: dbPath, exists: Boolean(stat?.isFile()), backend: "jsonl-fallback", sessions: listSessionDiskStates(root).length, entries: 0, active_entries: 0, db_bytes: stat?.size ?? 0 };
  }
  const writable = canWriteSqlitePath(dbPath);
  if (!stat?.isFile()) {
    return {
      db_path: dbPath,
      exists: false,
      backend: writable ? "sqlite-fts5" : "jsonl-fallback",
      sessions: writable ? 0 : listSessionDiskStates(root).length,
      entries: 0,
      active_entries: 0,
      db_bytes: 0,
    };
  }
  const backend: SearchBackend = writable ? "sqlite-fts5" : "sqlite-fts5-readonly";
  let db: SqliteDatabase | undefined;
  try {
    db = openSqliteDb(sqlite, dbPath, true);
    const version = (db.prepare("SELECT value FROM meta WHERE key = ?").get("schema_version") as { value?: string } | undefined)?.value;
    const sessions = Number((db.prepare("SELECT COUNT(*) AS c FROM sessions").get() as { c?: number })?.c ?? 0);
    const entries = Number((db.prepare("SELECT COUNT(*) AS c FROM entries").get() as { c?: number })?.c ?? 0);
    const activeEntries = Number((db.prepare("SELECT COUNT(*) AS c FROM entries WHERE is_active = 1").get() as { c?: number })?.c ?? 0);
    return { db_path: dbPath, exists: true, backend, schema_version: version ?? SEARCH_SCHEMA_VERSION, sessions, entries, active_entries: activeEntries, db_bytes: stat.size };
  } catch {
    return { db_path: dbPath, exists: true, backend: "jsonl-fallback", sessions: listSessionDiskStates(root).length, entries: 0, active_entries: 0, db_bytes: stat.size };
  } finally { try { db?.close(); } catch { /* ignore */ } }
}


export function listSessions(sessionsRoot: string, options: ListSessionsOptions = {}): ListSessionsResponse {
  const started = performance.now();
  const root = path.resolve(sessionsRoot);
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(options.limit ?? 20)));
  const effectiveScope = resolveEffectiveScope(options.scope, env);
  const excludeSessionId = options.excludeSessionId ?? resolveCurrentSessionId(root, env);
  const excludeDirResolved = options.excludeSessionDir ? path.resolve(options.excludeSessionDir) : undefined;
  const directoryKey = makeDirectoryKeyFn();
  const callerCwd = options.callerCwd ?? process.cwd();
  const filterCwdKey = options.cwd && options.cwd !== "all" ? directoryKey(options.cwd === "current" ? callerCwd : options.cwd) : undefined;
  const sinceMs = options.since ? parseSinceMs(options.since, nowMs) : undefined;
  const dbPath = resolveSearchDbPath(root);
  const sqlite = loadSqliteModule();
  const forceReadOnly = Boolean(options.readOnly) || !canWriteSqlitePath(dbPath);
  let backend: SearchBackend = "jsonl-fallback";
  let syncInfo = { scanned: 0, updated: 0, sync_ms: 0 };
  if (sqlite && fs.existsSync(root)) {
    if (!forceReadOnly) {
      const sync = syncSessionIndex(root);
      syncInfo = { scanned: sync.scanned, updated: sync.updated, sync_ms: sync.syncMs };
      if (sync.backend === "sqlite-fts5") backend = "sqlite-fts5";
    } else if (fs.existsSync(dbPath)) backend = "sqlite-fts5-readonly";
  }
  if (!fs.existsSync(root)) {
    return { sessions_dir: root, backend, query_ms: Number((performance.now() - started).toFixed(2)), sync: syncInfo, total_sessions: 0, items: [] };
  }
  if (backend !== "jsonl-fallback" && sqlite) {
    let db: SqliteDatabase | undefined;
    try {
      db = openSqliteDb(sqlite, dbPath, true);
      const where: string[] = [];
      const params: unknown[] = [];
      if (effectiveScope) { where.push("scope_key = ?"); params.push(effectiveScope); }
      if (sinceMs !== undefined) { where.push("updated_at_ms >= ?"); params.push(sinceMs); }
      if (!options.includeCurrent) {
        if (excludeSessionId) { where.push("session_id != ?"); params.push(excludeSessionId); }
        if (excludeDirResolved) { where.push("session_dir != ?"); params.push(excludeDirResolved); }
      }
      if (filterCwdKey) {
        const cwdRows = db.prepare("SELECT DISTINCT cwd FROM sessions WHERE cwd IS NOT NULL").all() as Array<{ cwd: string }>;
        const matchingCwds = cwdRows.map((r) => r.cwd).filter((cwd) => directoryKey(cwd) === filterCwdKey);
        if (!matchingCwds.length) {
          db.close();
          return { sessions_dir: root, backend, query_ms: Number((performance.now() - started).toFixed(2)), sync: syncInfo, total_sessions: 0, items: [] };
        }
        where.push(`cwd IN (${matchingCwds.map(() => "?").join(", ")})`);
        params.push(...matchingCwds);
      }
      const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM sessions ${whereSql}`).get(...params);
      const totalSessions = Number(countRow?.cnt ?? 0);
      const rows = db.prepare(
        `SELECT session_id, name, cwd, updated_at_ms, entry_count, head_id FROM sessions ${whereSql} ORDER BY updated_at_ms DESC, session_id ASC LIMIT ?`,
      ).all(...params, limit);
      db.close(); db = undefined;
      return {
        sessions_dir: root,
        backend,
        query_ms: Number((performance.now() - started).toFixed(2)),
        sync: syncInfo,
        total_sessions: totalSessions,
        items: rows.map((row) => ({
          session_id: String(row.session_id),
          ...(typeof row.name === "string" && row.name ? { name: row.name } : {}),
          ...(typeof row.cwd === "string" && row.cwd ? { cwd: row.cwd } : {}),
          updated_at: new Date(Number(row.updated_at_ms)).toISOString(),
          entry_count: Number(row.entry_count),
          head_id: typeof row.head_id === "string" ? row.head_id : null,
        })),
      };
    } catch {
      try { db?.close(); } catch { /* ignore */ }
      backend = "jsonl-fallback";
    }
  }
  const items: Array<SessionListItem & { updatedAtMs: number }> = [];
  for (const state of listSessionDiskStates(root)) {
    if (!options.includeCurrent) {
      if (excludeSessionId && state.sessionId === excludeSessionId) continue;
      if (excludeDirResolved && path.resolve(state.sessionDir) === excludeDirResolved) continue;
    }
    const parsed = readCommittedLines(state.filePath, 0, state.committedBytes);
    let cwd: string | null = null; let name: string | null = null; let scopeKey = ""; let updatedAtMs = state.fileMtimeMs;
    for (const { entry } of parsed) {
      const parsedTs = Date.parse(entry.timestamp);
      if (Number.isFinite(parsedTs) && parsedTs > updatedAtMs) updatedAtMs = parsedTs;
      if (entry.type === "session_meta") {
        if (!cwd && typeof entry.data?.cwd === "string" && entry.data.cwd.trim()) cwd = entry.data.cwd.trim();
        if (typeof entry.data?.name === "string" && entry.data.name.trim()) name = entry.data.name.trim();
        if (!scopeKey && typeof entry.data?.scopeKey === "string" && entry.data.scopeKey.trim()) scopeKey = entry.data.scopeKey.trim();
      }
    }
    if (effectiveScope && scopeKey !== effectiveScope) continue;
    if (sinceMs !== undefined && updatedAtMs < sinceMs) continue;
    if (filterCwdKey && (!cwd || directoryKey(cwd) !== filterCwdKey)) continue;
    items.push({
      session_id: state.sessionId,
      ...(name ? { name } : {}),
      ...(cwd ? { cwd } : {}),
      updated_at: new Date(updatedAtMs).toISOString(),
      entry_count: parsed.length,
      head_id: state.headId,
      updatedAtMs,
    });
  }
  items.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.session_id.localeCompare(b.session_id));
  return {
    sessions_dir: root,
    backend: "jsonl-fallback",
    query_ms: Number((performance.now() - started).toFixed(2)),
    sync: syncInfo,
    total_sessions: items.length,
    items: items.slice(0, limit).map(({ updatedAtMs: _ignored, ...rest }) => rest),
  };
}
