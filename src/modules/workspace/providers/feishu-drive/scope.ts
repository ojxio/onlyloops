import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WorkspaceError, type FeishuDriveWorkspaceBinding, type WorkspaceEntryKind } from "../../types.js";
import { runLarkBotJson, type LarkDriveRunner } from "./runner.js";

export interface RawDriveFile {
  token: string;
  name: string;
  type: string;
  modified_time?: string;
  parent_token?: string;
  shortcut_info?: { target_token?: string; target_type?: string };
}

export interface RemoteTreeEntry {
  token: string;
  name: string;
  relPath: string;
  rawType: string;
  kind: WorkspaceEntryKind;
  parentToken: string;
  modifiedTime?: string;
  shortcutTargetToken?: string;
  shortcutTargetType?: string;
}

interface AncestryCacheEntry {
  allowed: boolean;
  rawType?: string;
  name?: string;
  checkedAtMs: number;
}

interface AncestryCache {
  profileDigest?: string;
  entries: Record<string, AncestryCacheEntry>;
}

function isSafeRemoteSegment(name: string): boolean {
  return name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\") && !name.includes("\0");
}

const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const MAX_SUBTREE_FOLDERS = 128;

export function mapDriveType(rawType: string, name?: string): WorkspaceEntryKind {
  switch (rawType) {
    case "file":
      return name?.toLowerCase().endsWith(".md") ? "markdown" : "file";
    case "folder":
      return "folder";
    case "docx":
    case "doc":
      return "docx";
    case "sheet":
      return "sheet";
    case "bitable":
      return "base";
    case "shortcut":
      return "shortcut";
    default:
      return "other";
  }
}

export class DriveScopeGuard {
  private readonly cachePath: string;
  private readonly ttlMs: number;
  private readonly allowedSheets: Set<string>;
  private readonly allowedBases: Set<string>;

  constructor(
    private readonly binding: FeishuDriveWorkspaceBinding,
    private readonly runner: LarkDriveRunner,
    metaDir: string,
    private readonly getProfileDigest: () => string | undefined,
    opts: { cacheTtlMs?: number } = {},
  ) {
    this.cachePath = path.join(metaDir, "ancestry-cache.json");
    this.ttlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.allowedSheets = new Set(binding.sheetTokens ?? []);
    this.allowedBases = new Set(binding.baseTokens ?? []);
  }

  invalidateCache(): void {
    try {
      if (fs.existsSync(this.cachePath)) fs.unlinkSync(this.cachePath);
    } catch {
      /* ignore */
    }
  }

  private loadCache(): AncestryCache {
    const expected = this.getProfileDigest();
    try {
      if (!fs.existsSync(this.cachePath)) return { profileDigest: expected, entries: {} };
      const raw = JSON.parse(fs.readFileSync(this.cachePath, "utf-8")) as AncestryCache;
      if (!raw || typeof raw !== "object" || raw.profileDigest !== expected || !raw.entries) {
        return { profileDigest: expected, entries: {} };
      }
      return raw;
    } catch {
      return { profileDigest: expected, entries: {} };
    }
  }

  private saveCache(cache: AncestryCache): void {
    fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
    const tmp = `${this.cachePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + "\n", "utf-8");
      fs.renameSync(tmp, this.cachePath);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* ignore cleanup error */
      }
      throw err;
    }
  }

  async listDirectChildren(folderToken: string, signal?: AbortSignal): Promise<RawDriveFile[]> {
    const out: RawDriveFile[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const params: Record<string, string> = { folder_token: folderToken, page_size: "100" };
      if (pageToken) params.page_token = pageToken;
      const data = await runLarkBotJson<{ files?: RawDriveFile[]; has_more?: boolean; next_page_token?: string }>(
        this.runner,
        this.binding.profile,
        ["drive", "files", "list", "--params", JSON.stringify(params)],
        "",
        { signal },
      );
      for (const file of data.files ?? []) {
        if (file && typeof file.token === "string" && typeof file.name === "string") out.push(file);
      }
      if (!data.has_more || !data.next_page_token) break;
      pageToken = data.next_page_token;
    }
    return out;
  }

  /** Traverse the bound folder subtree and collect entries with relative POSIX paths. */
  async walkSubtree(signal?: AbortSignal): Promise<{ entries: RemoteTreeEntry[]; duplicateRelPaths: Set<string>; skippedUnsafe: string[] }> {
    const queue: Array<{ folderToken: string; prefix: string }> = [{ folderToken: this.binding.folderToken, prefix: "" }];
    const visited = new Set<string>([this.binding.folderToken]);
    const entries: RemoteTreeEntry[] = [];
    const seenPaths = new Set<string>();
    const duplicateRelPaths = new Set<string>();
    const skippedUnsafe: string[] = [];
    const cache = this.loadCache();
    const now = Date.now();

    while (queue.length > 0) {
      if (visited.size > MAX_SUBTREE_FOLDERS) {
        throw new WorkspaceError("REMOTE_ERROR", `Bound Drive folder exceeds ${MAX_SUBTREE_FOLDERS} subfolder limit`);
      }
      const current = queue.shift()!;
      const children = await this.listDirectChildren(current.folderToken, signal);
      for (const item of children) {
        if (!isSafeRemoteSegment(item.name)) {
          skippedUnsafe.push(current.prefix ? `${current.prefix}/${item.name}` : item.name);
          continue;
        }
        const relPath = current.prefix ? `${current.prefix}/${item.name}` : item.name;
        const kind = mapDriveType(item.type, item.name);
        if (kind === "shortcut" && !this.binding.allowExternalLinks) {
          continue;
        }
        if (seenPaths.has(relPath)) duplicateRelPaths.add(relPath);
        seenPaths.add(relPath);
        const shortcutTargetToken = item.shortcut_info?.target_token;
        const shortcutTargetType = item.shortcut_info?.target_type;
        entries.push({
          token: item.token,
          name: item.name,
          relPath,
          rawType: item.type,
          kind,
          parentToken: current.folderToken,
          ...(item.modified_time ? { modifiedTime: item.modified_time } : {}),
          ...(shortcutTargetToken ? { shortcutTargetToken } : {}),
          ...(shortcutTargetType ? { shortcutTargetType } : {}),
        });
        cache.entries[item.token] = { allowed: true, rawType: item.type, name: item.name, checkedAtMs: now };
        if (this.binding.allowExternalLinks && shortcutTargetToken) {
          cache.entries[shortcutTargetToken] = {
            allowed: true,
            rawType: shortcutTargetType ?? item.type,
            name: item.name,
            checkedAtMs: now,
          };
        }
        if (kind === "folder" && !visited.has(item.token)) {
          visited.add(item.token);
          queue.push({ folderToken: item.token, prefix: relPath });
        }
      }
    }
    this.saveCache(cache);
    return { entries, duplicateRelPaths, skippedUnsafe };
  }

  /** Verify `token` belongs to the bound folder subtree and return its resolved Drive type and name. */
  async assertInFolderSubtree(token: string, signal?: AbortSignal): Promise<{ rawType: string; name?: string }> {
    if (token === this.binding.folderToken) return { rawType: "folder" };
    const cache = this.loadCache();
    const hit = cache.entries[token];
    if (hit && hit.allowed && hit.rawType && hit.name !== undefined && Date.now() - hit.checkedAtMs < this.ttlMs) {
      return { rawType: hit.rawType, name: hit.name };
    }
    const { entries } = await this.walkSubtree(signal);
    const match = entries.find((e) => e.token === token || (this.binding.allowExternalLinks && e.shortcutTargetToken === token));
    if (!match) {
      throw new WorkspaceError("OUT_OF_SCOPE", `Drive token is outside bound folder ${this.binding.folderToken}: ${token}`);
    }
    if (match.token !== token && this.binding.allowExternalLinks && match.shortcutTargetToken === token) {
      return { rawType: match.shortcutTargetType ?? match.rawType, name: match.name };
    }
    return { rawType: match.rawType, name: match.name };
  }

  /** Locked v1 union rule: bound folderToken subtree ∪ explicit sheetTokens/baseTokens allowlist. */
  async assertStructuredTokenInScope(kind: "sheet" | "base", token: string, signal?: AbortSignal): Promise<void> {
    const allowlist = kind === "sheet" ? this.allowedSheets : this.allowedBases;
    if (allowlist.has(token)) return;
    await this.assertInFolderSubtree(token, signal);
  }
}
