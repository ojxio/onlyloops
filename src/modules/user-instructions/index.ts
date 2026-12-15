import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OnlyLoopsModule } from "../../core/types.js";

export {
  loadOnlyloopsSettings,
  resolveProjectSettingsPath,
  resolveUserSettingsPath,
  saveOnlyloopsSettings,
  type OnlyloopsSettings,
  type LoadedOnlyloopsSettings,
  type LoadSettingsOptions,
} from "./settings.js";

export const DEFAULT_USER_INSTRUCTIONS_MAX_CHARS = 32_000;
const MAX_ANCESTOR_DEPTH = 8;

export interface UserInstructionsOptions {
  /** Override `~/.onlyloops` root directory (defaults to `ONLYLOOPS_HOME` or `<homeDir>/.onlyloops`). */
  onlyloopsHome?: string;
  /** Explicit file path to load instead of `<onlyloopsHome>/AGENTS.md`. */
  filePath?: string;
  /** Working directory for hierarchical project `AGENTS.md` / `APPEND_SYSTEM.md` discovery. */
  cwd?: string;
  /** Enable project-level hierarchical `AGENTS.md` discovery when `cwd` is provided (default: true). */
  includeProjectAgents?: boolean;
  /** Override home directory (useful for deterministic tests). */
  homeDir?: string;
  /** Override environment variables (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Character ceiling to bound resident context size across loaded files (default: 32,000). */
  maxChars?: number;
  /** Disable loading even if files exist (default: true). */
  enabled?: boolean;
}

export interface LoadedUserInstructions {
  path: string;
  content: string;
  bytes: number;
  truncated: boolean;
  scope?: "user" | "project" | "append";
}

export function resolveOnlyloopsHome(options: Pick<UserInstructionsOptions, "onlyloopsHome" | "homeDir" | "env"> = {}): string {
  const explicit = options.onlyloopsHome?.trim();
  if (explicit) return path.resolve(explicit);
  const env = options.env ?? process.env;
  const fromEnv = env.ONLYLOOPS_HOME?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(options.homeDir ?? os.homedir(), ".onlyloops");
}

export function resolveUserInstructionsPath(
  options: Pick<UserInstructionsOptions, "filePath" | "onlyloopsHome" | "homeDir" | "env"> = {},
): string {
  const explicitFile = options.filePath?.trim();
  if (explicitFile) return path.resolve(explicitFile);
  return path.join(resolveOnlyloopsHome(options), "AGENTS.md");
}

function readInstructionFile(
  filePath: string,
  maxChars: number,
  scope: "user" | "project" | "append",
): LoadedUserInstructions | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const truncated = trimmed.length > maxChars;
  const content = truncated ? `${trimmed.slice(0, maxChars).trimEnd()}\n...[truncated]` : trimmed;
  return {
    path: filePath,
    content,
    bytes: Buffer.byteLength(raw, "utf-8"),
    truncated,
    scope,
  };
}

function canonicalKey(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/**
 * Discover hierarchical project instruction files from the nearest git root (or bounded ancestors)
 * down to `cwd`, in outer-to-inner order:
 *   `<dir>/AGENTS.md`, `<dir>/.onlyloops/AGENTS.md`, `<dir>/.onlyloops/APPEND_SYSTEM.md`.
 */
export function discoverProjectInstructionPaths(cwd: string): Array<{ path: string; scope: "project" | "append" }> {
  const resolvedCwd = path.resolve(cwd);
  const chain: string[] = [];
  let cursor = resolvedCwd;
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth++) {
    chain.push(cursor);
    if (fs.existsSync(path.join(cursor, ".git"))) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  chain.reverse(); // outer -> inner

  const results: Array<{ path: string; scope: "project" | "append" }> = [];
  const seen = new Set<string>();
  for (const dir of chain) {
    const agentsPath = path.join(dir, "AGENTS.md");
    const claudePath = path.join(dir, "CLAUDE.md");
    const hasAgents = (() => {
      try {
        return fs.statSync(agentsPath).isFile();
      } catch {
        return false;
      }
    })();
    const candidates: Array<{ path: string; scope: "project" | "append" }> = [
      { path: hasAgents ? agentsPath : claudePath, scope: "project" },
      { path: path.join(dir, ".onlyloops", "AGENTS.md"), scope: "project" },
      { path: path.join(dir, ".onlyloops", "APPEND_SYSTEM.md"), scope: "append" },
    ];
    for (const c of candidates) {
      try {
        if (!fs.statSync(c.path).isFile()) continue;
      } catch {
        continue;
      }
      const key = canonicalKey(c.path);
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(c);
    }
  }
  return results;
}

/**
 * Load user-global instructions from `~/.onlyloops/AGENTS.md` (following symlinks).
 * Missing files, broken symlinks, directories, unreadable files, and whitespace-only files
 * return `undefined` without throwing so session startup stays resilient.
 */
export function loadUserInstructions(options: UserInstructionsOptions = {}): LoadedUserInstructions | undefined {
  if (options.enabled === false) return undefined;
  const maxChars =
    typeof options.maxChars === "number" && Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.floor(options.maxChars)
      : DEFAULT_USER_INSTRUCTIONS_MAX_CHARS;
  return readInstructionFile(resolveUserInstructionsPath(options), maxChars, "user");
}

/**
 * Load global (`~/.onlyloops/AGENTS.md`, `~/.onlyloops/APPEND_SYSTEM.md`) and hierarchical project
 * instruction files (outer-to-inner from git root down to `cwd`), bounded by a shared `maxChars` budget.
 */
export function loadHierarchicalInstructions(options: UserInstructionsOptions = {}): LoadedUserInstructions[] {
  if (options.enabled === false) return [];
  const totalBudget =
    typeof options.maxChars === "number" && Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.floor(options.maxChars)
      : DEFAULT_USER_INSTRUCTIONS_MAX_CHARS;

  const candidates: Array<{ path: string; scope: "user" | "project" | "append" }> = [];
  const seen = new Set<string>();
  const addCandidate = (filePath: string, scope: "user" | "project" | "append") => {
    try {
      if (!fs.statSync(filePath).isFile()) return;
    } catch {
      return;
    }
    const key = canonicalKey(filePath);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ path: filePath, scope });
  };

  addCandidate(resolveUserInstructionsPath(options), "user");
  if (!options.filePath) {
    addCandidate(path.join(resolveOnlyloopsHome(options), "APPEND_SYSTEM.md"), "append");
  }
  if (options.cwd && options.includeProjectAgents !== false) {
    for (const c of discoverProjectInstructionPaths(options.cwd)) {
      addCandidate(c.path, c.scope);
    }
  }

  const loaded: LoadedUserInstructions[] = [];
  let remaining = totalBudget;
  for (const c of candidates) {
    if (remaining <= 0) break;
    const item = readInstructionFile(c.path, remaining, c.scope);
    if (!item) continue;
    loaded.push(item);
    remaining -= item.content.length;
  }
  return loaded;
}

/**
 * Host module that loads `~/.onlyloops/AGENTS.md` (and optional hierarchical project `AGENTS.md` /
 * `APPEND_SYSTEM.md` when `cwd` is supplied) ONCE at module creation and exposes a stable
 * per-session `promptFragment`.
 *
 * Caching the snapshot per session guarantees that editing instruction files mid-session never
 * mutates the system prompt prefix or invalidates prompt caches. When no files exist, returns
 * `undefined` (zero overhead).
 */
export function createUserInstructionsModule(options: UserInstructionsOptions = {}): OnlyLoopsModule {
  const entries = loadHierarchicalInstructions(options);
  const blocks = entries.map((item) => {
    const tag =
      item.scope === "project"
        ? "project_instructions"
        : item.scope === "append"
          ? "append_system"
          : "user_instructions";
    return `<${tag} path="${item.path}">\n${item.content}\n</${tag}>`;
  });
  const fragment = blocks.length > 0 ? blocks.join("\n\n") : undefined;

  return {
    name: "user-instructions",
    promptFragment() {
      return fragment;
    },
  };
}
