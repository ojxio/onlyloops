import fs from "node:fs";
import type { ParsedArgs } from "../../cli-args.js";
import { CliError, emitResult } from "../../ui/result.js";
import { canWriteSqlitePath, loadSqliteModule } from "./fts-core.js";
import { syncSessionIndex } from "./indexer.js";
import {
  getSearchStatus,
  listSessions,
  searchSessions,
  showSessionContext,
  type SearchEntryFilter,
} from "./store.js";

const VALID_TYPES = new Set<SearchEntryFilter>(["user", "assistant", "tool_call", "tool_result"]);
const SEARCH_BOOLEAN_FLAGS = new Set(["json", "full", "flat", "include-abandoned", "include-current"]);
const SEARCH_VALUE_FLAGS = new Set([
  "cwd",
  "type",
  "since",
  "session",
  "scope",
  "limit",
  "around",
  "context",
  "sessions-dir",
]);

function usage(message: string): never {
  throw new CliError("usage_error", 2, [{ message }], ["onlyloops search --help"], "onlyloops search");
}

function validateFlags(flags: Record<string, string | boolean>): void {
  for (const [key, value] of Object.entries(flags)) {
    if (SEARCH_BOOLEAN_FLAGS.has(key)) {
      if (value !== true) usage(`--${key} takes no value`);
    } else if (SEARCH_VALUE_FLAGS.has(key)) {
      if (typeof value !== "string" || !value.trim()) usage(`Missing value for --${key}`);
    } else {
      usage(`Unknown option --${key}`);
    }
  }
}

function parsePositiveInt(raw: string | boolean | undefined, flag: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) usage(`--${flag} must be an integer from ${min} to ${max}`);
  const value = Number(raw);
  if (value < min || value > max) usage(`--${flag} must be an integer from ${min} to ${max}`);
  return value;
}

export function searchCommand(root: string, args: ParsedArgs): void {
  const { positionals, flags } = args;
  if (args.images.length || args.extensions.length) usage("Unexpected task flags for search");
  validateFlags(flags);
  const asJson = Boolean(flags.json);
  const sub = positionals[0];

  if (sub === "reindex") {
    if (positionals.length !== 1) usage("Unexpected argument to search reindex");
    for (const key of Object.keys(flags)) {
      if (key !== "json" && key !== "sessions-dir") usage(`Unknown option --${key} for search reindex`);
    }
    let res;
    try {
      res = syncSessionIndex(root, { forceReindex: true });
    } catch (error) {
      throw new CliError("reindex_failed", 1, [{ message: error instanceof Error ? error.message : String(error) }], ["onlyloops search status"], "onlyloops search");
    }
    if (res.backend !== "sqlite-fts5" || !res.rebuilt) {
      const reason = !loadSqliteModule()
        ? "node:sqlite is unavailable in this Node.js runtime; cannot rebuild search index."
        : !fs.existsSync(root)
          ? `Sessions directory does not exist: ${root}`
          : !canWriteSqlitePath(res.dbPath)
            ? `Search index path is not writable: ${res.dbPath}`
            : `Failed to rebuild search index at ${res.dbPath}`;
      throw new CliError("reindex_failed", 1, [{ message: reason }], ["onlyloops search status"], "onlyloops search");
    }
    if (asJson) {
      emitResult("onlyloops search", {
        code: "search_reindexed",
        data: {
          sessions_dir: root,
          db_path: res.dbPath,
          backend: res.backend,
          rebuilt: res.rebuilt,
          scanned: res.scanned,
          updated: res.updated,
          removed: res.removed,
          indexed_entries: res.indexedEntries,
          sync_ms: res.syncMs,
        },
      });
      return;
    }
    console.log(
      `Reindexed ${res.scanned} session(s), ${res.indexedEntries} entries (${res.backend}, ${res.syncMs}ms) -> ${res.dbPath}`,
    );
    return;
  }

  if (sub === "list") {
    if (positionals.length !== 1) usage("Unexpected argument to search list");
    for (const key of Object.keys(flags)) {
      if (!["json", "sessions-dir", "cwd", "since", "scope", "limit", "include-current"].includes(key)) {
        usage(`Unknown option --${key} for search list`);
      }
    }
    const limit = parsePositiveInt(flags.limit, "limit", 1, 100);
    let res;
    try {
      res = listSessions(root, {
        cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
        since: typeof flags.since === "string" ? flags.since : undefined,
        scope: typeof flags.scope === "string" ? flags.scope : undefined,
        includeCurrent: Boolean(flags["include-current"]),
        limit,
      });
    } catch (error) {
      throw new CliError("search_list_failed", 1, [{ message: error instanceof Error ? error.message : String(error) }], ["onlyloops search --help"], "onlyloops search");
    }
    if (asJson) {
      emitResult("onlyloops search", { code: "search_listed", data: res });
      return;
    }
    if (!res.items.length) {
      console.log(`No sessions (${res.backend}, ${res.query_ms}ms).`);
      return;
    }
    console.log(`${res.items.length}/${res.total_sessions} session(s) (${res.backend}, ${res.query_ms}ms)`);
    for (const item of res.items) {
      const label = item.name ? ` [${item.name}]` : "";
      const cwd = item.cwd ? `  cwd=${item.cwd}` : "";
      console.log(`${item.session_id}${label}  entries=${item.entry_count}  ${item.updated_at}${cwd}`);
    }
    return;
  }

  if (sub === "status") {
    if (positionals.length !== 1) usage("Unexpected argument to search status");
    for (const key of Object.keys(flags)) {
      if (key !== "json" && key !== "sessions-dir") usage(`Unknown option --${key} for search status`);
    }
    let status;
    try {
      status = getSearchStatus(root);
    } catch (error) {
      throw new CliError("search_status_failed", 1, [{ message: error instanceof Error ? error.message : String(error) }], ["onlyloops search reindex"], "onlyloops search");
    }
    if (asJson) {
      emitResult("onlyloops search", { code: "search_status", data: status });
      return;
    }
    console.log(
      `backend=${status.backend} exists=${status.exists} sessions=${status.sessions} entries=${status.entries} active=${status.active_entries} db_bytes=${status.db_bytes} path=${status.db_path}`,
    );
    return;
  }

  if (sub === "show") {
    if (positionals.length !== 2) usage("Usage: onlyloops search show <session_id> --around <entry_id>");
    const around = flags.around;
    if (typeof around !== "string" || !around.trim()) usage("Missing required --around <entry_id>");
    for (const key of Object.keys(flags)) {
      if (!["json", "sessions-dir", "around", "context", "full", "scope"].includes(key)) {
        usage(`Unknown option --${key} for search show`);
      }
    }
    const context = parsePositiveInt(flags.context, "context", 0, 50);
    let res;
    try {
      res = showSessionContext(root, positionals[1]!, {
        aroundEntryId: around.trim(),
        context,
        full: Boolean(flags.full),
        scope: typeof flags.scope === "string" ? flags.scope : undefined,
      });
    } catch (error) {
      throw new CliError("search_error", 1, [{ message: error instanceof Error ? error.message : String(error) }], [], "onlyloops search");
    }
    if (asJson) {
      emitResult("onlyloops search", { code: "search_context", data: res });
      return;
    }
    console.log(`Session ${res.session_id} around ${res.target_entry_id} (-${res.window.before}/+${res.window.after})`);
    for (const entry of res.entries) {
      const marker = entry.entry_id === res.target_entry_id ? " *TARGET*" : "";
      const branch = entry.is_active ? "" : " [abandoned]";
      const trunc = entry.truncated ? " [truncated]" : "";
      console.log(`--- [${entry.seq}] ${entry.entry_id} (${entry.type}) ${entry.ts}${branch}${marker}${trunc} ---`);
      console.log(entry.text);
    }
    return;
  }

  if (!positionals.length) usage("Missing query. Usage: onlyloops search \"<query>\"");
  for (const key of ["around", "context", "full"]) {
    if (flags[key] !== undefined) usage(`Option --${key} is only valid with search show`);
  }
  const type = typeof flags.type === "string" ? (flags.type.trim() as SearchEntryFilter) : undefined;
  if (type && !VALID_TYPES.has(type)) usage(`Invalid --type "${type}". Use user | assistant | tool_call | tool_result.`);
  const limit = parsePositiveInt(flags.limit, "limit", 1, 100);
  const query = positionals.join(" ");

  let res;
  try {
    res = searchSessions(root, {
      query,
      cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
      type,
      since: typeof flags.since === "string" ? flags.since : undefined,
      session: typeof flags.session === "string" ? flags.session : undefined,
      scope: typeof flags.scope === "string" ? flags.scope : undefined,
      includeAbandoned: Boolean(flags["include-abandoned"]),
      includeCurrent: Boolean(flags["include-current"]),
      flat: Boolean(flags.flat),
      limit,
    });
  } catch (error) {
    throw new CliError("search_error", 1, [{ message: error instanceof Error ? error.message : String(error) }], ["onlyloops search --help"], "onlyloops search");
  }

  if (asJson) {
    emitResult("onlyloops search", { code: "search_completed", data: res });
    return;
  }
  if (!res.items.length) {
    console.log(`No matches (${res.backend}, ${res.query_ms}ms).`);
    return;
  }
  const relaxedNote = res.relaxed ? " [relaxed OR]" : "";
  console.log(`${res.items.length}/${res.total_sessions} session(s) (${res.backend}, ${res.query_ms}ms)${relaxedNote}`);
  for (const item of res.items) {
    const label = item.name ? ` [${item.name}]` : "";
    const hits = flags.flat ? "" : ` (${item.match_count} hit${item.match_count === 1 ? "" : "s"})`;
    const cwd = item.cwd ? `  cwd=${item.cwd}` : "";
    console.log(`${item.session_id}${label}${hits}  ${item.top_match.type}  ${item.top_match.entry_id}  ${item.top_match.ts}${cwd}`);
    if (item.top_match.snippet) console.log(`  ${item.top_match.snippet}`);
  }
}
