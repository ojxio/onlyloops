import fs from "node:fs";
import path from "node:path";
import type { ParsedArgs } from "./cli-args.js";
import { listSavedSessions } from "./modules/tree-session/index.js";
import { CliError, emitResult } from "./ui/result.js";

export const pageLimits = { default_limit: 10, max_limit: 100 };

function usage(message: string): never {
  throw new CliError("usage_error", 2, [{ message }], ["onlyloops sessions --help"]);
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function sessionsCommand(root: string, args: ParsedArgs): void {
  const { flags } = args;
  if (args.positionals.length || args.images.length || args.extensions.length) usage("Unexpected argument to sessions");
  for (const [key, value] of Object.entries(flags)) {
    if (["full", "json"].includes(key)) {
      if (value !== true) usage(`--${key} takes no value`);
    } else if (["sessions-dir", "cwd", "limit", "cursor"].includes(key)) {
      if (typeof value !== "string" || !value.trim()) usage(`Missing value for --${key}`);
    } else usage(`Unknown option --${key}`);
  }
  const limit = Number(flags.limit ?? pageLimits.default_limit);
  if (!/^\d+$/.test(String(flags.limit ?? limit)) || limit < 1 || limit > pageLimits.max_limit) {
    usage(`--limit must be an integer from 1 to ${pageLimits.max_limit}`);
  }
  const cursor = String(flags.cursor ?? "c0");
  const offset = Number(cursor.slice(1));
  if (!/^c\d+$/.test(cursor) || !Number.isSafeInteger(offset)) usage("Invalid --cursor. Use next_cursor from the previous page.");
  // Only canonicalize the filter and recorded cwd, never the session store or its files.
  const directories = new Map<string, string>();
  function directoryKey(value: string): string {
    const absolute = path.resolve(value);
    const cached = directories.get(absolute);
    if (cached) return cached;
    let key = absolute;
    try { key = fs.realpathSync.native(absolute); } catch { /* Keep deleted workspaces searchable by their recorded path. */ }
    directories.set(absolute, key);
    return key;
  }
  const cwd = typeof flags.cwd === "string" ? directoryKey(flags.cwd) : undefined;
  const sessions = listSavedSessions(root, { compact: !flags.full })
    .filter(s => !cwd || (s.cwd && directoryKey(s.cwd) === cwd));
  const page = sessions.slice(offset, offset + limit);
  const nextCursor = offset + limit < sessions.length ? `c${offset + limit}` : null;
  const next = ["onlyloops sessions", "--sessions-dir", quote(root), cwd && `--cwd ${quote(cwd)}`,
    flags.full && "--full", flags.json && "--json", `--limit ${limit}`, `--cursor ${nextCursor}`].filter(Boolean).join(" ");
  if (flags.json) {
    const search = `rg -li --max-depth 2 -g session.jsonl -- '<text>' ${quote(root)}`;
    const files = { session: "<session_id>/session.jsonl", transcript: "<session_id>/transcript.json" };
    const items = flags.full ? page : page.map(s => ({
      session_id: s.sessionId,
      ...(s.name ? { name: s.name } : {}),
      ...(s.cwd ? { cwd: s.cwd } : {}),
      updated_at: s.updatedAt,
      entries: s.entries,
      ...(s.firstPrompt ? { preview: s.firstPrompt } : {}),
    }));
    emitResult("onlyloops sessions", {
      code: flags.full ? "sessions_full" : "sessions_listed",
      data: {
        sessions_dir: root,
        ...(flags.full ? {} : { files_relative_to: "sessions_dir", files }),
        total: sessions.length,
        items,
        next_cursor: nextCursor,
        search,
      },
      next: nextCursor ? [next] : [],
    });
    return;
  }
  if (!page.length) console.log(offset ? "No more sessions." : "No sessions yet.");
  for (const s of page) {
    const label = s.name ? ` [${s.name}]` : "";
    console.log(`${s.sessionId}${label}  entries=${s.entries}  head=${s.headId ?? "-"}  cwd=${s.cwd ?? "-"}  ${s.firstPrompt ?? ""}`);
  }
  if (nextCursor) console.log(`Next: ${next}`);
}
