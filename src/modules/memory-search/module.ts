import fs from "node:fs";
import path from "node:path";
import type { OnlyLoopsModule } from "../../core/types.js";
import { readSessionRuntime } from "../../session-runtime.js";
import { resolveOnlyloopsHome } from "../user-instructions/index.js";
import { loadSqliteModule, openSqliteDb } from "./fts-core.js";
import { inspectSessionDiskState, readSessionScopeKey, resolveSearchDbPath } from "./indexer.js";

export const MEMORY_SEARCH_PROMPT_FRAGMENT =
  "Past session history is searchable via `onlyloops search list` (browse sessions), `onlyloops search <query>` (prefer `term1|term2|term3` for broader recall), and `onlyloops search show <session_id> --around <entry_id>` (full context). Use it only when the task references prior sessions, past decisions, or earlier work not in the current workspace.";

export interface MemorySearchModuleOptions {
  sessionsRoot?: string;
  currentSessionDir?: string;
  defaultSessionsRoot?: string;
  scopeKey?: string;
  enabled?: boolean;
  env?: NodeJS.ProcessEnv;
}

interface IndexedScopeRow {
  committedBytes: number;
  fileMtimeMs: number;
  headId: string | null;
  scopeKey: string;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildMemorySearchPromptFragment(
  sessionsRoot: string,
  defaultSessionsRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const resolvedRoot = path.resolve(sessionsRoot);
  const resolvedDefault = path.resolve(defaultSessionsRoot ?? path.join(resolveOnlyloopsHome({ env }), "sessions"));
  if (resolvedRoot === resolvedDefault) return MEMORY_SEARCH_PROMPT_FRAGMENT;
  const dirFlag = `--sessions-dir ${shellQuote(resolvedRoot)}`;
  return `Past session history is searchable via \`onlyloops search list ${dirFlag}\` (browse sessions), \`onlyloops search ${dirFlag} <query>\` (prefer \`term1|term2|term3\` for broader recall), and \`onlyloops search show ${dirFlag} <session_id> --around <entry_id>\` (full context). Use it only when the task references prior sessions, past decisions, or earlier work not in the current workspace.`;
}

function loadIndexedScopeRows(sessionsRoot: string): Map<string, IndexedScopeRow> | null {
  const dbPath = resolveSearchDbPath(sessionsRoot);
  if (!fs.existsSync(dbPath)) return null;
  const sqlite = loadSqliteModule();
  if (!sqlite) return null;
  let db;
  try {
    db = openSqliteDb(sqlite, dbPath, true);
    const rows = db.prepare(
      "SELECT session_id, committed_bytes, file_mtime_ms, head_id, scope_key FROM sessions",
    ).all() as Array<{
      session_id: string;
      committed_bytes: number;
      file_mtime_ms: number;
      head_id: string | null;
      scope_key: string;
    }>;
    const map = new Map<string, IndexedScopeRow>();
    for (const row of rows) {
      map.set(row.session_id, {
        committedBytes: Number(row.committed_bytes),
        fileMtimeMs: Number(row.file_mtime_ms),
        headId: row.head_id ?? null,
        scopeKey: typeof row.scope_key === "string" ? row.scope_key : "",
      });
    }
    return map;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function hasOtherSavedSession(sessionsRoot: string, currentSessionDir?: string, scopeKey?: string): boolean {
  let dirents: fs.Dirent[];
  try { dirents = fs.readdirSync(sessionsRoot, { withFileTypes: true }); } catch { return false; }
  const currentResolved = currentSessionDir ? path.resolve(currentSessionDir) : undefined;
  const indexedRows = scopeKey ? loadIndexedScopeRows(sessionsRoot) : null;
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    if (currentResolved && path.resolve(sessionsRoot, dirent.name) === currentResolved) continue;
    const state = inspectSessionDiskState(sessionsRoot, dirent.name);
    if (!state) continue;
    if (!scopeKey) return true;
    const cached = indexedRows?.get(state.sessionId);
    const sessionScope = cached &&
      cached.committedBytes === state.committedBytes &&
      cached.fileMtimeMs === state.fileMtimeMs &&
      cached.headId === state.headId
      ? cached.scopeKey
      : readSessionScopeKey(state);
    if (sessionScope === scopeKey) return true;
  }
  return false;
}

export function createMemorySearchModule(options: MemorySearchModuleOptions = {}): OnlyLoopsModule {
  const env = options.env ?? process.env;
  const enabled = options.enabled !== false && env.ONLYLOOPS_SEARCH_DISABLED !== "1" && Boolean(options.sessionsRoot);
  const scopeKey = options.scopeKey?.trim() || readSessionRuntime(options.currentSessionDir, env)?.searchScope || undefined;
  const fragment =
    enabled && hasOtherSavedSession(options.sessionsRoot!, options.currentSessionDir, scopeKey)
      ? buildMemorySearchPromptFragment(options.sessionsRoot!, options.defaultSessionsRoot, env)
      : undefined;
  return { name: "memory-search", promptFragment() { return fragment; } };
}
