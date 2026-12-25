import fs from "node:fs";
import path from "node:path";
import type { OnlyLoopsModule } from "../../core/types.js";
import { resolveOnlyloopsHome } from "../user-instructions/index.js";
import { inspectSessionDiskState } from "./indexer.js";

export const MEMORY_SEARCH_PROMPT_FRAGMENT =
  "Past session history is searchable via `onlyloops search <query>` (compact snippets) and `onlyloops search show <session_id> --around <entry_id>` (full context). Use it only when the task references prior sessions, past decisions, or earlier work not in the current workspace.";

export interface MemorySearchModuleOptions {
  sessionsRoot?: string;
  currentSessionDir?: string;
  defaultSessionsRoot?: string;
  enabled?: boolean;
  env?: NodeJS.ProcessEnv;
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
  return `Past session history is searchable via \`onlyloops search ${dirFlag} <query>\` (compact snippets) and \`onlyloops search show ${dirFlag} <session_id> --around <entry_id>\` (full context). Use it only when the task references prior sessions, past decisions, or earlier work not in the current workspace.`;
}

function hasOtherSavedSession(sessionsRoot: string, currentSessionDir?: string): boolean {
  let dirents: fs.Dirent[];
  try { dirents = fs.readdirSync(sessionsRoot, { withFileTypes: true }); } catch { return false; }
  const currentResolved = currentSessionDir ? path.resolve(currentSessionDir) : undefined;
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    if (currentResolved && path.resolve(sessionsRoot, dirent.name) === currentResolved) continue;
    if (inspectSessionDiskState(sessionsRoot, dirent.name)) return true;
  }
  return false;
}

export function createMemorySearchModule(options: MemorySearchModuleOptions = {}): OnlyLoopsModule {
  const env = options.env ?? process.env;
  const enabled = options.enabled !== false && env.ONLYLOOPS_SEARCH_DISABLED !== "1" && Boolean(options.sessionsRoot);
  const fragment =
    enabled && hasOtherSavedSession(options.sessionsRoot!, options.currentSessionDir)
      ? buildMemorySearchPromptFragment(options.sessionsRoot!, options.defaultSessionsRoot, env)
      : undefined;
  return { name: "memory-search", promptFragment() { return fragment; } };
}
