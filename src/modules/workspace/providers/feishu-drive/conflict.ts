import crypto from "node:crypto";
import {
  WorkspaceError,
  type WorkspaceManifestFileEntry,
  type WorkspaceStatusItem,
} from "../../types.js";

export function sha256Text(content: string): string {
  return crypto.createHash("sha256").update(content, "utf-8").digest("hex");
}

export function sha256Bytes(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function assertExplicitDocxRevision(expectedRevisionId: number | undefined): number {
  if (expectedRevisionId === undefined || !Number.isInteger(expectedRevisionId) || expectedRevisionId < 0) {
    throw new WorkspaceError(
      "INVALID_REQUEST",
      "Updating a docx requires an explicit non-negative --revision-id from doc fetch (-1 is forbidden)",
    );
  }
  return expectedRevisionId;
}

export function assertMarkdownNoDrift(
  target: string,
  expectedSha256: string | undefined,
  currentSha256: string,
): void {
  if (expectedSha256 !== undefined && expectedSha256 !== currentSha256) {
    throw new WorkspaceError(
      "CONFLICT",
      `Markdown file changed remotely since baseline: ${target}`,
      { expectedSha256, actualSha256: currentSha256, hasServerPrecondition: false },
    );
  }
}

export interface FileStatusInput {
  relPath: string;
  token?: string;
  localSha256?: string;
  remoteSha256?: string;
  remoteModifiedTime?: string;
  baseline?: WorkspaceManifestFileEntry;
  duplicate?: boolean;
}

export function classifyFileStatus(input: FileStatusInput): WorkspaceStatusItem {
  if (input.duplicate) {
    return {
      relPath: input.relPath,
      state: "duplicate",
      ...(input.token ? { token: input.token } : {}),
      detail: "Multiple remote Drive entries map to the same path",
    };
  }
  const hasLocal = input.localSha256 !== undefined;
  const hasRemote = input.token !== undefined;
  if (hasLocal && !hasRemote) {
    return { relPath: input.relPath, state: "local-only", localSha256: input.localSha256 };
  }
  if (!hasLocal && hasRemote) {
    return {
      relPath: input.relPath,
      state: "remote-only",
      token: input.token,
      ...(input.remoteSha256 ? { remoteSha256: input.remoteSha256 } : {}),
      ...(input.remoteModifiedTime ? { remoteModifiedTime: input.remoteModifiedTime } : {}),
    };
  }
  const baseSha = input.baseline?.lastSyncedSha256;
  const baseMtime = input.baseline?.remoteModifiedTime;
  if (!baseSha && input.remoteSha256 === undefined) {
    return {
      relPath: input.relPath,
      state: "conflict",
      ...(input.token ? { token: input.token } : {}),
      ...(input.localSha256 ? { localSha256: input.localSha256 } : {}),
      ...(input.remoteModifiedTime ? { remoteModifiedTime: input.remoteModifiedTime } : {}),
      detail: "File exists both locally and remotely without a sync baseline",
    };
  }
  const localChanged = baseSha ? input.localSha256 !== baseSha : input.localSha256 !== input.remoteSha256;
  const remoteChanged =
    input.remoteSha256 !== undefined && baseSha
      ? input.remoteSha256 !== baseSha
      : input.remoteSha256 !== undefined && input.localSha256 !== input.remoteSha256
        ? true
        : Boolean(baseMtime && input.remoteModifiedTime && input.remoteModifiedTime !== baseMtime);

  const state =
    localChanged && remoteChanged
      ? "conflict"
      : localChanged
        ? "local-modified"
        : remoteChanged
          ? "remote-modified"
          : "clean";
  return {
    relPath: input.relPath,
    state,
    ...(input.token ? { token: input.token } : {}),
    ...(input.localSha256 ? { localSha256: input.localSha256 } : {}),
    ...(input.remoteSha256 ? { remoteSha256: input.remoteSha256 } : {}),
    ...(input.remoteModifiedTime ? { remoteModifiedTime: input.remoteModifiedTime } : {}),
  };
}
