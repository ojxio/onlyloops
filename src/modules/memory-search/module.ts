import fs from "node:fs";
import path from "node:path";
import type { OnlyLoopsModule } from "../../core/types.js";
import { inspectSessionDiskState } from "./indexer.js";

export const MEMORY_SEARCH_PROMPT_FRAGMENT =
  "Past session history is searchable via `onlyloops search <query>` (compact snippets) and `onlyloops search show <session_id> --around <entry_id>` (full context). Use it only when the task references prior sessions, past decisions, or earlier work not in the current workspace.";

export interface MemorySearchModuleOptions {
  sessionsRoot?: string;
  currentSessionDir?: string;
  enabled?: boolean;
  env?: NodeJS.ProcessEnv;
}

function hasOtherSavedSession(sessionsRoot: string, currentSessionDir?: string): boolean {
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  const currentResolved = currentSessionDir ? path.resolve(currentSessionDir) : undefined;
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue;
    const candidateDir = path.resolve(sessionsRoot, dirent.name);
    if (currentResolved && candidateDir === currentResolved) continue;
    if (inspectSessionDiskState(sessionsRoot, dirent.name)) return true;
  }
  return false;
}

/**
 * Conditionally expose the single-sentence `onlyloops search` hint via `promptFragment()`.
 * Evaluated once at session creation so the system prompt prefix stays static for prompt caching.
 * Returns `undefined` when disabled, in clean sandboxes with no prior sessions, or when no
 * explicit `sessionsRoot` is supplied (e.g. multi-tenant IM hosts before Phase 2 scopeKey wiring).
 */
export function createMemorySearchModule(options: MemorySearchModuleOptions = {}): OnlyLoopsModule {
  const env = options.env ?? process.env;
  const enabled =
    options.enabled !== false &&
    env.ONLYLOOPS_SEARCH_DISABLED !== "1" &&
    Boolean(options.sessionsRoot);
  const fragment =
    enabled && hasOtherSavedSession(options.sessionsRoot!, options.currentSessionDir)
      ? MEMORY_SEARCH_PROMPT_FRAGMENT
      : undefined;
  return {
    name: "memory-search",
    promptFragment() {
      return fragment;
    },
  };
}
