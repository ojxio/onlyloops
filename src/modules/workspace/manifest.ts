import fs from "node:fs";
import path from "node:path";
import type { WorkspaceJournalEntry, WorkspaceManifest } from "./types.js";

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
