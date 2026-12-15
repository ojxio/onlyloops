import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveOnlyloopsHome, type UserInstructionsOptions } from "../user-instructions/index.js";

export type ProjectTrustDecision = "allow" | "deny";
export type DefaultProjectTrust = "ask" | "always" | "never";

export interface ProjectTrustEntry {
  path: string;
  decision: ProjectTrustDecision;
  updatedAt: string;
}

export interface ProjectTrustStoreData {
  version: 1;
  entries: Record<string, { decision: ProjectTrustDecision; updatedAt: string }>;
}

export interface ProjectTrustOptions extends Pick<UserInstructionsOptions, "onlyloopsHome" | "homeDir" | "env"> {
  /** Explicit one-time override (e.g. CLI --approve / --allow-project-extensions or --no-approve). */
  override?: ProjectTrustDecision;
  /** User-global default trust policy when no override or saved decision matches (default: "ask"). */
  defaultTrust?: DefaultProjectTrust;
}

export interface ResolvedProjectTrust {
  trusted: boolean;
  decision: ProjectTrustDecision;
  source: "override" | "saved" | "default" | "error";
  canonicalCwd: string;
  matchedPath?: string;
  storePath: string;
  error?: string;
}

export function canonicalizeTrustPath(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function resolveProjectTrustPath(
  options: Pick<UserInstructionsOptions, "onlyloopsHome" | "homeDir" | "env"> = {},
): string {
  return path.join(resolveOnlyloopsHome(options), "trust.json");
}

function readTrustStoreStrict(storePath: string): ProjectTrustStoreData {
  let raw: string;
  try {
    raw = fs.readFileSync(storePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { version: 1, entries: {} };
    }
    throw new Error(`Failed to read trust store "${storePath}": ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in trust store "${storePath}": ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid trust store schema in "${storePath}": root must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== undefined && obj.version !== 1) {
    throw new Error(`Unsupported trust store version in "${storePath}": ${String(obj.version)}`);
  }
  if (!obj.entries || typeof obj.entries !== "object" || Array.isArray(obj.entries)) {
    throw new Error(`Invalid trust store schema in "${storePath}": "entries" must be an object`);
  }

  const entries: ProjectTrustStoreData["entries"] = {};
  for (const [rawPath, rec] of Object.entries(obj.entries as Record<string, unknown>)) {
    if (!rawPath || !rec || typeof rec !== "object" || Array.isArray(rec)) {
      throw new Error(`Invalid trust store entry for "${rawPath}" in "${storePath}"`);
    }
    const entry = rec as { decision?: unknown; updatedAt?: unknown };
    if (entry.decision !== "allow" && entry.decision !== "deny") {
      throw new Error(`Invalid trust decision for "${rawPath}" in "${storePath}": expected "allow" or "deny"`);
    }
    entries[rawPath] = {
      decision: entry.decision,
      updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date(0).toISOString(),
    };
  }
  return { version: 1, entries };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function mutateTrustStore(
  storePath: string,
  mutator: (data: ProjectTrustStoreData) => void,
): ProjectTrustStoreData {
  const dir = path.dirname(storePath);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${storePath}.lock`;
  let lockFd: number | undefined;
  let lockIno: number | undefined;
  const deadline = Date.now() + 2_000;

  try {
    while (true) {
      try {
        lockFd = fs.openSync(lockPath, "wx", 0o600);
        lockIno = fs.fstatSync(lockFd).ino;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
        try {
          if (Date.now() - fs.statSync(lockPath).mtimeMs > 10_000) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          /* vanished */
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring trust store lock: ${lockPath}`);
        }
        sleepSync(10);
      }
    }

    const data = readTrustStoreStrict(storePath);
    mutator(data);
    const tmp = `${storePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
    fs.renameSync(tmp, storePath);
    try {
      fs.chmodSync(storePath, 0o600);
    } catch {
      /* best effort */
    }
    return data;
  } finally {
    if (lockFd !== undefined) {
      let ownsLock = true;
      if (lockIno !== undefined) {
        try { ownsLock = fs.statSync(lockPath).ino === lockIno; } catch { ownsLock = false; }
      }
      try { fs.closeSync(lockFd); } catch { /* ignore */ }
      if (ownsLock) {
        try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
      }
    }
  }
}

/**
 * Persist a trust decision ("allow" | "deny") for a canonical directory path in `~/.onlyloops/trust.json`.
 */
export function setProjectTrust(
  dirPath: string,
  decision: ProjectTrustDecision,
  options: Pick<UserInstructionsOptions, "onlyloopsHome" | "homeDir" | "env"> = {},
): ProjectTrustEntry {
  const canonical = canonicalizeTrustPath(dirPath);
  const storePath = resolveProjectTrustPath(options);
  const updatedAt = new Date().toISOString();
  mutateTrustStore(storePath, (data) => {
    data.entries[canonical] = { decision, updatedAt };
  });
  return { path: canonical, decision, updatedAt };
}

/**
 * Remove a saved trust decision for a canonical directory path from `~/.onlyloops/trust.json`.
 */
export function removeProjectTrust(
  dirPath: string,
  options: Pick<UserInstructionsOptions, "onlyloopsHome" | "homeDir" | "env"> = {},
): boolean {
  const canonical = canonicalizeTrustPath(dirPath);
  const storePath = resolveProjectTrustPath(options);
  try {
    fs.lstatSync(storePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
  let removed = false;
  mutateTrustStore(storePath, (data) => {
    if (canonical in data.entries) {
      delete data.entries[canonical];
      removed = true;
    }
  });
  return removed;
}

/**
 * List all saved project trust entries sorted by path.
 */
export function listProjectTrust(
  options: Pick<UserInstructionsOptions, "onlyloopsHome" | "homeDir" | "env"> = {},
): ProjectTrustEntry[] {
  const storePath = resolveProjectTrustPath(options);
  const data = readTrustStoreStrict(storePath);
  return Object.entries(data.entries)
    .map(([entryPath, rec]) => ({
      path: entryPath,
      decision: rec.decision,
      updatedAt: rec.updatedAt,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Resolve effective project trust for `cwd` using Pi's precedence order:
 * 1. Explicit override (`allow` / `deny`, e.g. `--approve` / `--no-approve`)
 * 2. Saved decision in `~/.onlyloops/trust.json` for `cwd` or its closest ancestor
 * 3. User-global `defaultTrust` ("always" => allow; "ask" or "never" => deny in non-interactive execution)
 */
export function resolveProjectTrust(cwd: string, options: ProjectTrustOptions = {}): ResolvedProjectTrust {
  const canonicalCwd = canonicalizeTrustPath(cwd);
  const storePath = resolveProjectTrustPath(options);

  if (options.override === "allow" || options.override === "deny") {
    return {
      trusted: options.override === "allow",
      decision: options.override,
      source: "override",
      canonicalCwd,
      storePath,
    };
  }

  let data: ProjectTrustStoreData;
  try {
    data = readTrustStoreStrict(storePath);
  } catch (err) {
    return {
      trusted: false,
      decision: "deny",
      source: "error",
      canonicalCwd,
      storePath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  let cursor = canonicalCwd;
  while (true) {
    const match = data.entries[cursor];
    if (match) {
      return {
        trusted: match.decision === "allow",
        decision: match.decision,
        source: "saved",
        canonicalCwd,
        matchedPath: cursor,
        storePath,
      };
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  const defaultTrust = options.defaultTrust ?? "ask";
  const trusted = defaultTrust === "always";
  return {
    trusted,
    decision: trusted ? "allow" : "deny",
    source: "default",
    canonicalCwd,
    storePath,
  };
}
