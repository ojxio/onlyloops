import fs from "node:fs";
import path from "node:path";
import { WorkspaceError, type WorkspaceJournalEntry, type WorkspaceManifest } from "./types.js";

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
  const tmp = `${manifestPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, manifestPath);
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
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;

  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, createdAtMs: Date.now() }) + "\n", "utf-8");
      fs.closeSync(fd);
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const raw = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as { createdAtMs?: number };
        if (typeof raw.createdAtMs === "number" && Date.now() - raw.createdAtMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        /* lock may be mid-write or already released */
      }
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
      /* already removed */
    }
  }
}
