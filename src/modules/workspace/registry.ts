import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveOnlyloopsHome } from "../user-instructions/index.js";
import {
  WorkspaceError,
  type FeishuDriveWorkspaceBinding,
  type WorkspaceBinding,
  type WorkspaceKind,
  type WorkspacePaths,
  type WorkspaceProvider,
} from "./types.js";

const SAFE_TOKEN_RE = /^[A-Za-z0-9_-]{3,128}$/;
const SAFE_PROFILE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;

function assertSafeToken(value: unknown, field: string): string {
  if (typeof value !== "string" || !SAFE_TOKEN_RE.test(value.trim())) {
    throw new WorkspaceError("INVALID_REQUEST", `Invalid workspace ${field}`);
  }
  return value.trim();
}

function normalizeTokenList(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new WorkspaceError("INVALID_REQUEST", `Workspace ${field} must be an array of tokens`);
  }
  const seen = new Set<string>();
  for (const item of value) seen.add(assertSafeToken(item, field));
  return [...seen].sort();
}

function assertOptionalBool(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new WorkspaceError("INVALID_REQUEST", `Workspace ${field} must be a boolean`);
  }
  return value;
}

export function validateWorkspaceBinding(raw: unknown): WorkspaceBinding {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkspaceError("INVALID_REQUEST", "Workspace binding must be an object");
  }
  const rec = raw as Record<string, unknown>;
  if (rec.kind === "local") {
    if (typeof rec.rootPath !== "string" || !rec.rootPath.trim() || rec.rootPath.includes("\0")) {
      throw new WorkspaceError("INVALID_REQUEST", "Local workspace requires a non-empty rootPath");
    }
    return { kind: "local", rootPath: path.resolve(rec.rootPath.trim()) };
  }
  if (rec.kind === "feishu-drive") {
    if (rec.identity !== "bot") {
      throw new WorkspaceError(
        "PERMISSION_DENIED",
        "Feishu Drive workspace identity must be \"bot\"; human-identity operations require a sendAsMe-style owner gate",
      );
    }
    const folderToken = assertSafeToken(rec.folderToken, "folderToken");
    if (typeof rec.profile !== "string" || !SAFE_PROFILE_RE.test(rec.profile.trim()) || rec.profile.includes("..")) {
      throw new WorkspaceError("INVALID_REQUEST", "Invalid workspace profile");
    }
    const sheetTokens = normalizeTokenList(rec.sheetTokens, "sheetTokens");
    const baseTokens = normalizeTokenList(rec.baseTokens, "baseTokens");
    const allowDelete = assertOptionalBool(rec.allowDelete, "allowDelete");
    const allowExternalLinks = assertOptionalBool(rec.allowExternalLinks, "allowExternalLinks");
    const binding: FeishuDriveWorkspaceBinding = {
      kind: "feishu-drive",
      folderToken,
      profile: rec.profile.trim(),
      identity: "bot",
      ...(sheetTokens ? { sheetTokens } : {}),
      ...(baseTokens ? { baseTokens } : {}),
      ...(allowDelete !== undefined ? { allowDelete } : {}),
      ...(allowExternalLinks !== undefined ? { allowExternalLinks } : {}),
    };
    return binding;
  }
  throw new WorkspaceError("INVALID_REQUEST", `Unsupported workspace kind: ${String(rec.kind)}`);
}

/** Display-only canonical URI derived from a validated binding; never parsed back for authorization. */
export function canonicalWorkspaceUri(binding: WorkspaceBinding): string {
  if (binding.kind === "local") return `local://${path.resolve(binding.rootPath)}`;
  return `feishu-drive://folder/${binding.folderToken}`;
}

export function computeBindingId(binding: WorkspaceBinding): string {
  const canonical =
    binding.kind === "local"
      ? JSON.stringify({ kind: "local", rootPath: path.resolve(binding.rootPath) })
      : JSON.stringify({
          kind: "feishu-drive",
          folderToken: binding.folderToken,
          sheetTokens: [...(binding.sheetTokens ?? [])].sort(),
          baseTokens: [...(binding.baseTokens ?? [])].sort(),
          profile: binding.profile,
          identity: binding.identity,
          allowDelete: Boolean(binding.allowDelete),
          allowExternalLinks: Boolean(binding.allowExternalLinks),
        });
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/**
 * Resolve staging and metadata directories. `.onlyloops-ws/` is ALWAYS placed outside `staging/`
 * so metadata cannot be pushed to Drive or mutated by commands restricted to `staging/`.
 */
export function resolveWorkspacePaths(
  binding: WorkspaceBinding,
  options: { onlyloopsHome?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): WorkspacePaths {
  const bindingId = computeBindingId(binding);
  const rootDir = path.join(resolveOnlyloopsHome(options), "workspaces", bindingId);
  const metaDir = path.join(rootDir, ".onlyloops-ws");
  const stagingDir = binding.kind === "local" ? path.resolve(binding.rootPath) : path.join(rootDir, "staging");
  return {
    rootDir,
    stagingDir,
    metaDir,
    manifestPath: path.join(metaDir, "manifest.json"),
    journalPath: path.join(metaDir, "journal.jsonl"),
  };
}

function realpathDeepestExisting(targetPath: string): string {
  let current = path.resolve(targetPath);
  const suffix: string[] = [];
  for (;;) {
    let lst: fs.Stats | undefined;
    try {
      lst = fs.lstatSync(current);
    } catch {
      lst = undefined;
    }
    if (lst) {
      if (lst.isSymbolicLink() && !fs.existsSync(current)) {
        throw new WorkspaceError("OUT_OF_SCOPE", `Dangling symlink is not allowed inside workspace: ${targetPath}`);
      }
      const realBase = fs.realpathSync(current);
      return suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return suffix.length > 0 ? path.join(current, ...suffix) : current;
    }
    suffix.unshift(path.basename(current));
    current = parent;
  }
}

/** Enforce strict containment inside `stagingDir` and block traversal, absolute paths, and symlink escapes. */
export function resolveSafeStagingPath(stagingDir: string, relPath: string): string {
  if (!relPath || relPath.includes("\0")) {
    throw new WorkspaceError("INVALID_REQUEST", "Relative workspace path must be non-empty without NUL bytes");
  }
  if (path.isAbsolute(relPath) || WINDOWS_ABS_RE.test(relPath) || relPath.startsWith("~")) {
    throw new WorkspaceError("OUT_OF_SCOPE", `Absolute path is not allowed inside workspace: ${relPath}`);
  }
  const normalized = path.posix.normalize(relPath.replaceAll("\\", "/"));
  if (normalized === ".." || normalized.startsWith("../") || path.isAbsolute(normalized)) {
    throw new WorkspaceError("OUT_OF_SCOPE", `Path escapes workspace root: ${relPath}`);
  }
  const baseResolved = path.resolve(stagingDir);
  const baseReal = realpathDeepestExisting(baseResolved);
  const candidate = path.resolve(baseResolved, normalized === "." ? "" : normalized);
  const candidateReal = realpathDeepestExisting(candidate);
  const relFromBase = path.relative(baseReal, candidateReal);
  if (relFromBase === ".." || relFromBase.startsWith(`..${path.sep}`) || path.isAbsolute(relFromBase)) {
    throw new WorkspaceError("OUT_OF_SCOPE", `Resolved path escapes workspace staging directory: ${relPath}`);
  }
  return candidate;
}

export type WorkspaceProviderFactory = (binding: WorkspaceBinding) => WorkspaceProvider;

export class WorkspaceRegistry {
  private readonly factories = new Map<WorkspaceKind, WorkspaceProviderFactory>();

  register(kind: WorkspaceKind, factory: WorkspaceProviderFactory): void {
    this.factories.set(kind, factory);
  }

  create(rawBinding: unknown): WorkspaceProvider {
    const binding = validateWorkspaceBinding(rawBinding);
    const factory = this.factories.get(binding.kind);
    if (!factory) {
      throw new WorkspaceError("CAPABILITY_UNAVAILABLE", `No workspace provider registered for kind "${binding.kind}"`);
    }
    return factory(binding);
  }
}
