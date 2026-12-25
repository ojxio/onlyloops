import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WorkspaceError, type WorkspaceJournalEntry, type WorkspaceManifest } from "./types.js";

function randomSuffix(): string {
  return crypto.randomBytes(6).toString("hex");
}

export function createManifest(bindingId: string, profileIdentityDigest?: string): WorkspaceManifest {
  return {
    version: 1,
    bindingId,
    ...(profileIdentityDigest ? { profileIdentityDigest } : {}),
    updatedAt: new Date().toISOString(),
    files: {},
    ancestry: {},
  };
}

export interface LoadedManifestResult {
  manifest: WorkspaceManifest;
  invalidated: boolean;
  reason?: "missing" | "corrupt" | "binding_changed" | "identity_changed";
}

export function loadManifest(
  manifestPath: string,
  expectedBindingId: string,
  expectedIdentityDigest?: string,
): LoadedManifestResult {
  if (!fs.existsSync(manifestPath)) {
    return { manifest: createManifest(expectedBindingId, expectedIdentityDigest), invalidated: false, reason: "missing" };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as Partial<WorkspaceManifest>;
    if (!raw || typeof raw !== "object" || raw.version !== 1) {
      return { manifest: createManifest(expectedBindingId, expectedIdentityDigest), invalidated: true, reason: "corrupt" };
    }
    if (raw.bindingId !== expectedBindingId) {
      return { manifest: createManifest(expectedBindingId, expectedIdentityDigest), invalidated: true, reason: "binding_changed" };
    }
    if (expectedIdentityDigest !== undefined && raw.profileIdentityDigest !== expectedIdentityDigest) {
      return { manifest: createManifest(expectedBindingId, expectedIdentityDigest), invalidated: true, reason: "identity_changed" };
    }
    return {
      manifest: {
        version: 1,
        bindingId: expectedBindingId,
        ...(raw.profileIdentityDigest ? { profileIdentityDigest: raw.profileIdentityDigest } : {}),
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
        files: raw.files && typeof raw.files === "object" ? raw.files : {},
        ancestry: raw.ancestry && typeof raw.ancestry === "object" ? raw.ancestry : {},
      },
      invalidated: false,
    };
  } catch {
    return { manifest: createManifest(expectedBindingId, expectedIdentityDigest), invalidated: true, reason: "corrupt" };
  }
}

export function saveManifest(manifestPath: string, manifest: WorkspaceManifest): void {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const next: WorkspaceManifest = { ...manifest, updatedAt: new Date().toISOString() };
  const tmp = `${manifestPath}.tmp.${process.pid}.${randomSuffix()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf-8");
    fs.renameSync(tmp, manifestPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

export function appendJournalEntry(journalPath: string, entry: WorkspaceJournalEntry): void {
  fs.mkdirSync(path.dirname(journalPath), { recursive: true });
  fs.appendFileSync(journalPath, JSON.stringify(entry) + "\n", "utf-8");
}

export function readJournalEntries(journalPath: string): WorkspaceJournalEntry[] {
  if (!fs.existsSync(journalPath)) return [];
  const out: WorkspaceJournalEntry[] = [];
  for (const line of fs.readFileSync(journalPath, "utf-8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as WorkspaceJournalEntry);
    } catch {
      /* ignore trailing partial line after crash */
    }
  }
  return out;
}

export interface WorkspaceLockOptions {
  timeoutMs?: number;
  pollMs?: number;
  staleMs?: number;
}

function isLockStale(lockPath: string, staleMs: number): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { createdAtMs?: number };
    if (typeof raw.createdAtMs === "number") {
      return Date.now() - raw.createdAtMs > staleMs;
    }
  } catch {
    /* empty or partial lock file after crash; fall back to mtime */
  }
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
  } catch {
    return false;
  }
}

function tryReclaimStaleLock(lockPath: string, staleMs: number, token: string): boolean {
  if (!isLockStale(lockPath, staleMs)) return false;
  const tombstone = `${lockPath}.stale.${token}`;
  try {
    fs.renameSync(lockPath, tombstone);
  } catch {
    return false;
  }
  // Only the caller whose atomic rename succeeded deletes the tombstone, never a live lock.
  try {
    fs.unlinkSync(tombstone);
  } catch {
    /* already removed */
  }
  return true;
}

/**
 * Per-binding host-side mutex protecting shared Decision 2A `staging/` and `.onlyloops-ws/`
 * across concurrent turns or threads (for example, Feishu `replyInThread: true` topics).
 */
export async function withWorkspaceLock<T>(
  metaDir: string,
  fn: () => Promise<T> | T,
  options: WorkspaceLockOptions = {},
): Promise<T> {
  fs.mkdirSync(metaDir, { recursive: true });
  const lockPath = path.join(metaDir, "workspace.lock");
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pollMs = options.pollMs ?? 25;
  const staleMs = options.staleMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}-${Date.now()}-${randomSuffix()}`;

  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, createdAtMs: Date.now() }) + "\n", "utf-8");
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      if (tryReclaimStaleLock(lockPath, staleMs, token)) continue;
      if (Date.now() >= deadline) {
        throw new WorkspaceError("CONFLICT", "Workspace is busy with another operation; retry after it completes");
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const raw = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { token?: string };
      if (raw.token === token) fs.unlinkSync(lockPath);
    } catch {
      /* already removed or replaced */
    }
  }
}
