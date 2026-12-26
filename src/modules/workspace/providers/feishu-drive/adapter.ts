import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadManifest, saveManifest, appendJournalEntry, withWorkspaceLock } from "../../manifest.js";
import {
  canonicalWorkspaceUri,
  computeBindingId,
  resolveSafeStagingPath,
  resolveWorkspacePaths,
} from "../../registry.js";
import {
  WorkspaceError,
  type FeishuDriveWorkspaceBinding,
  type WorkspaceCapabilities,
  type WorkspaceDocSnapshot,
  type WorkspaceDoctorReport,
  type WorkspaceEntry,
  type WorkspaceInspectReport,
  type WorkspaceOpOptions,
  type WorkspacePaths,
  type WorkspaceProvider,
  type WorkspaceStatusItem,
  type WorkspaceSyncResult,
} from "../../types.js";
import {
  assertExplicitDocxRevision,
  assertMarkdownNoDrift,
  classifyFileStatus,
  sha256Bytes,
  sha256Text,
} from "./conflict.js";
import { defaultLarkDriveRunner, runLarkBotJson, type LarkDriveRunner } from "./runner.js";
import { DriveScopeGuard, mapDriveType, type RemoteTreeEntry } from "./scope.js";

export interface FeishuDriveProviderOptions {
  runner?: LarkDriveRunner;
  onlyloopsHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  cacheTtlMs?: number;
  profileIdentityDigest?: string;
}

const DRIVE_GATE1_CAPABILITIES: WorkspaceCapabilities = {
  files: true,
  docs: true,
  tables: false,
  blackboard: false,
  sync: true,
};

function listLocalFiles(stagingDir: string, prefix = ""): Array<{ relPath: string; fullPath: string }> {
  if (!fs.existsSync(stagingDir)) return [];
  const dir = prefix ? path.join(stagingDir, prefix) : stagingDir;
  if (!fs.existsSync(dir)) return [];
  const out: Array<{ relPath: string; fullPath: string }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(stagingDir, rel);
    if (entry.isDirectory()) out.push(...listLocalFiles(stagingDir, rel));
    else if (entry.isFile()) out.push({ relPath: rel, fullPath: full });
  }
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function isSyncableFile(entry: RemoteTreeEntry): boolean {
  return entry.rawType === "file";
}

function extractModifiedTime(data: Record<string, unknown>): string | undefined {
  if (typeof data.modified_time === "string" && data.modified_time) return data.modified_time;
  if (typeof data.modifiedTime === "string" && data.modifiedTime) return data.modifiedTime;
  const nested = data.file;
  if (nested && typeof nested === "object") {
    const rec = nested as Record<string, unknown>;
    if (typeof rec.modified_time === "string" && rec.modified_time) return rec.modified_time;
    if (typeof rec.modifiedTime === "string" && rec.modifiedTime) return rec.modifiedTime;
  }
  return undefined;
}

function extractRevision(data: Record<string, unknown>): number | undefined {
  const doc = data.document as Record<string, unknown> | undefined;
  const candidate = data.revision_id ?? data.revisionId ?? doc?.revision_id ?? doc?.revisionId;
  return typeof candidate === "number" && Number.isInteger(candidate) ? candidate : undefined;
}

function extractContent(data: Record<string, unknown>): string {
  if (typeof data.content === "string") return data.content;
  if (typeof data.markdown === "string") return data.markdown;
  if (typeof data.body === "string") return data.body;
  const doc = data.document as Record<string, unknown> | undefined;
  if (typeof doc?.content === "string") return doc.content;
  return "";
}

function extractToken(data: Record<string, unknown>, fallback = ""): string {
  const doc = data.document as Record<string, unknown> | undefined;
  for (const v of [data.document_id, data.file_token, data.token, doc?.document_id, doc?.token]) {
    if (typeof v === "string" && v) return v;
  }
  return fallback;
}

export class FeishuDriveWorkspaceProvider implements WorkspaceProvider {
  readonly kind = "feishu-drive" as const;
  readonly binding: FeishuDriveWorkspaceBinding;
  readonly uri: string;
  readonly bindingId: string;
  readonly capabilities = DRIVE_GATE1_CAPABILITIES;
  readonly paths: WorkspacePaths;
  private readonly runner: LarkDriveRunner;
  private readonly scope: DriveScopeGuard;
  private identityDigest?: string;
  private journalSeq = 0;

  constructor(binding: FeishuDriveWorkspaceBinding, options: FeishuDriveProviderOptions = {}) {
    if (binding.identity !== "bot") {
      throw new WorkspaceError("PERMISSION_DENIED", 'Feishu Drive workspace identity must be "bot"');
    }
    this.binding = binding;
    this.uri = canonicalWorkspaceUri(binding);
    this.bindingId = computeBindingId(binding);
    this.paths = resolveWorkspacePaths(binding, options);
    this.runner = options.runner ?? defaultLarkDriveRunner;
    this.identityDigest = options.profileIdentityDigest;
    this.scope = new DriveScopeGuard(
      binding,
      this.runner,
      this.paths.metaDir,
      () => this.identityDigest,
      { cacheTtlMs: options.cacheTtlMs },
    );
  }

  private journal(op: string, target: string, status: "pending" | "committed" | "failed", detail?: string): void {
    this.journalSeq += 1;
    appendJournalEntry(this.paths.journalPath, {
      id: `${this.bindingId}-${Date.now()}-${this.journalSeq}`,
      ts: new Date().toISOString(),
      op,
      target,
      status,
      ...(detail ? { detail } : {}),
    });
  }

  async inspect(): Promise<WorkspaceInspectReport> {
    return {
      kind: "feishu-drive",
      uri: this.uri,
      bindingId: this.bindingId,
      profile: this.binding.profile,
      identity: "bot",
      capabilities: this.capabilities,
      scopeSummary: {
        folderToken: this.binding.folderToken,
        sheetTokens: this.binding.sheetTokens ?? [],
        baseTokens: this.binding.baseTokens ?? [],
        allowDelete: Boolean(this.binding.allowDelete),
        allowExternalLinks: Boolean(this.binding.allowExternalLinks),
        stagingDir: this.paths.stagingDir,
      },
    };
  }

  async doctor(opts?: WorkspaceOpOptions): Promise<WorkspaceDoctorReport> {
    const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
    let allOk = true;

    try {
      const stdout = await this.runner(["doctor", "--profile", this.binding.profile], "", { signal: opts?.signal });
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(stdout) as Record<string, unknown>;
      } catch {
        throw new WorkspaceError("REMOTE_ERROR", "Invalid JSON returned by lark-cli doctor");
      }
      const doctorPayload =
        parsed && typeof parsed.data === "object" && parsed.data !== null && !Array.isArray(parsed.data)
          ? (parsed.data as Record<string, unknown>)
          : parsed;
      const doctorChecks = Array.isArray(doctorPayload.checks)
        ? (doctorPayload.checks as Array<Record<string, unknown>>)
        : Array.isArray(parsed.checks)
          ? (parsed.checks as Array<Record<string, unknown>>)
          : undefined;

      let identityDescriptor: Record<string, unknown> | undefined;
      if (doctorChecks) {
        const appCheck = doctorChecks.find((c) => c && c.name === "app_resolved");
        const botCheck = doctorChecks.find((c) => c && c.name === "bot_identity");
        const appOk = appCheck?.status === "pass";
        const botOk = botCheck?.status === "pass";
        if (!appOk || !botOk) {
          allOk = false;
          const details = [
            `app_resolved=${String(appCheck?.status ?? "missing")}${typeof appCheck?.message === "string" ? ` (${appCheck.message})` : ""}`,
            `bot_identity=${String(botCheck?.status ?? "missing")}${typeof botCheck?.message === "string" ? ` (${botCheck.message})` : ""}`,
          ].join("; ");
          checks.push({ name: "lark_cli_bot", ok: false, detail: details });
        } else {
          identityDescriptor = {
            profile: this.binding.profile,
            appResolved: typeof appCheck?.message === "string" ? appCheck.message : "",
            botIdentity: typeof botCheck?.message === "string" ? botCheck.message : "",
          };
        }
      } else {
        const fallbackBot = doctorPayload.bot ?? doctorPayload.app_id ?? doctorPayload.identity;
        if (parsed.ok === false || fallbackBot === undefined) {
          allOk = false;
          checks.push({ name: "lark_cli_bot", ok: false, detail: "lark-cli doctor output did not include bot identity checks" });
        } else {
          identityDescriptor = { profile: this.binding.profile, bot: fallbackBot };
        }
      }

      if (identityDescriptor) {
        const digest = sha256Text(JSON.stringify(identityDescriptor)).slice(0, 24);
        const prevDigest = this.identityDigest;
        this.identityDigest = digest;
        const loaded = loadManifest(this.paths.manifestPath, this.bindingId, digest);
        if (loaded.invalidated || (prevDigest !== undefined && prevDigest !== digest)) {
          this.scope.invalidateCache();
          saveManifest(this.paths.manifestPath, loaded.manifest);
          checks.push({ name: "identity_cache", ok: true, detail: "Profile identity changed; invalidated manifest and ancestry cache" });
        } else {
          checks.push({ name: "identity_cache", ok: true, detail: "Profile identity matches manifest" });
        }
        checks.push({ name: "lark_cli_bot", ok: true, detail: `Profile "${this.binding.profile}" reachable as bot` });
      }
    } catch (error) {
      allOk = false;
      checks.push({ name: "lark_cli_bot", ok: false, detail: error instanceof Error ? error.message : String(error) });
    }

    try {
      fs.mkdirSync(this.paths.stagingDir, { recursive: true });
      fs.mkdirSync(this.paths.metaDir, { recursive: true });
      checks.push({ name: "staging_layout", ok: true, detail: "staging/ and external .onlyloops-ws/ ready" });
    } catch (error) {
      allOk = false;
      checks.push({ name: "staging_layout", ok: false, detail: error instanceof Error ? error.message : String(error) });
    }

    return { ok: allOk, kind: "feishu-drive", uri: this.uri, checks };
  }

  async ls(relPath = "", opts?: WorkspaceOpOptions): Promise<WorkspaceEntry[]> {
    const cleanRel = relPath === "." || relPath === "/" ? "" : relPath.replace(/^\/+|\/+$/g, "");
    if (cleanRel) resolveSafeStagingPath(this.paths.stagingDir, cleanRel);
    const { entries } = await this.scope.walkSubtree(opts?.signal);
    const filtered = cleanRel
      ? entries.filter((e) => e.relPath === cleanRel || path.posix.dirname(e.relPath) === cleanRel)
      : entries.filter((e) => !e.relPath.includes("/"));
    return filtered.map((e) => ({
      name: e.name,
      relPath: e.relPath,
      kind: e.kind,
      token: e.token,
      ...(e.modifiedTime ? { modifiedTime: e.modifiedTime } : {}),
    }));
  }

  private async computeStatusUnlocked(opts?: WorkspaceOpOptions & { quick?: boolean; relPath?: string }): Promise<{
    items: WorkspaceStatusItem[];
    remoteFiles: Map<string, RemoteTreeEntry>;
    remoteFolders: Map<string, string>;
    skippedOnline: string[];
  }> {
    const { entries, duplicateRelPaths } = await this.scope.walkSubtree(opts?.signal);
    const manifest = loadManifest(this.paths.manifestPath, this.bindingId, this.identityDigest).manifest;
    const remoteFiles = new Map<string, RemoteTreeEntry>();
    const skippedOnline: string[] = [];

    for (const entry of entries) {
      if (isSyncableFile(entry)) {
        if (!remoteFiles.has(entry.relPath)) remoteFiles.set(entry.relPath, entry);
      } else if (entry.kind !== "folder") {
        skippedOnline.push(entry.relPath);
      }
    }

    const localFiles = new Map<string, string>();
    for (const lf of listLocalFiles(this.paths.stagingDir)) {
      localFiles.set(lf.relPath, sha256Bytes(fs.readFileSync(lf.fullPath)));
    }

    const allPaths = [...new Set([...remoteFiles.keys(), ...localFiles.keys(), ...duplicateRelPaths])]
      .filter((relPath) => !opts?.relPath || relPath === opts.relPath)
      .sort();
    const items: WorkspaceStatusItem[] = [];
    for (const relPath of allPaths) {
      const remote = remoteFiles.get(relPath);
      if (duplicateRelPaths.has(relPath) && (remote || localFiles.has(relPath))) {
        items.push(classifyFileStatus({ relPath, token: remote?.token, duplicate: true }));
        continue;
      }
      const localSha256 = localFiles.get(relPath);
      let remoteSha256: string | undefined;
      if (remote && localSha256 && !opts?.quick) {
        const tmpFile = path.join(this.paths.metaDir, `.probe-${sha256Text(relPath).slice(0, 12)}`);
        try {
          fs.mkdirSync(this.paths.metaDir, { recursive: true });
          await runLarkBotJson(
            this.runner,
            this.binding.profile,
            ["drive", "+download", "--file-token", remote.token, "--output", tmpFile, "--overwrite"],
            "",
            { signal: opts?.signal },
          );
          if (fs.existsSync(tmpFile)) remoteSha256 = sha256Bytes(fs.readFileSync(tmpFile));
        } finally {
          if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
        }
      }
      items.push(
        classifyFileStatus({
          relPath,
          token: remote?.token,
          localSha256,
          remoteSha256,
          remoteModifiedTime: remote?.modifiedTime,
          baseline: manifest.files[relPath],
        }),
      );
    }
    const remoteFolders = new Map<string, string>([["", this.binding.folderToken], [".", this.binding.folderToken]]);
    for (const entry of entries) {
      if (entry.kind === "folder") remoteFolders.set(entry.relPath, entry.token);
    }
    return { items, remoteFiles, remoteFolders, skippedOnline };
  }

  async status(opts?: WorkspaceOpOptions & { quick?: boolean }): Promise<WorkspaceStatusItem[]> {
    return withWorkspaceLock(this.paths.metaDir, async () => (await this.computeStatusUnlocked(opts)).items);
  }

  async pull(opts?: WorkspaceOpOptions & { relPath?: string }): Promise<WorkspaceSyncResult> {
    if (opts?.relPath) resolveSafeStagingPath(this.paths.stagingDir, opts.relPath);
    return withWorkspaceLock(this.paths.metaDir, async () => {
      const { items, remoteFiles, skippedOnline } = await this.computeStatusUnlocked(opts);
      const selected = items.filter((item) => !opts?.relPath || item.relPath === opts.relPath);
      const dup = selected.find((item) => item.state === "duplicate");
      if (dup) throw new WorkspaceError("DUPLICATE_NAME", `Duplicate remote entries at ${dup.relPath}`, { relPath: dup.relPath });

      const conflicts = selected.filter((item) => item.state === "conflict");
      if (conflicts.length > 0 && !opts?.dryRun) {
        throw new WorkspaceError("CONFLICT", `Cannot pull over conflicted paths: ${conflicts.map((c) => c.relPath).join(", ")}`, { conflicts });
      }

      const targets = selected.filter((item) => item.state === "remote-only" || item.state === "remote-modified");
      const affected = targets.map((t) => t.relPath);
      if (opts?.dryRun) {
        return { dryRun: true, action: "pull", affected, skipped: skippedOnline, conflicts };
      }

      const loaded = loadManifest(this.paths.manifestPath, this.bindingId, this.identityDigest);
      for (const item of targets) {
        const remote = remoteFiles.get(item.relPath);
        if (!remote) continue;
        const dest = resolveSafeStagingPath(this.paths.stagingDir, item.relPath);
        this.journal("file.pull", item.relPath, "pending", remote.token);
        const tmpDest = path.join(path.dirname(dest), `.${path.basename(dest)}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
        try {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          await runLarkBotJson(
            this.runner,
            this.binding.profile,
            ["drive", "+download", "--file-token", remote.token, "--output", tmpDest, "--overwrite"],
            "",
            { signal: opts?.signal },
          );
          if (!fs.existsSync(tmpDest)) {
            throw new WorkspaceError("REMOTE_ERROR", `lark-cli drive +download did not write output for ${item.relPath}`);
          }
          const digest = sha256Bytes(fs.readFileSync(tmpDest));
          fs.renameSync(tmpDest, dest);
          loaded.manifest.files[item.relPath] = {
            relPath: item.relPath,
            fileToken: remote.token,
            lastSyncedSha256: digest,
            ...(remote.modifiedTime ? { remoteModifiedTime: remote.modifiedTime } : {}),
          };
          saveManifest(this.paths.manifestPath, loaded.manifest);
          this.journal("file.pull", item.relPath, "committed", remote.token);
        } catch (error) {
          this.journal("file.pull", item.relPath, "failed", error instanceof Error ? error.message : String(error));
          throw error;
        } finally {
          try {
            if (fs.existsSync(tmpDest)) fs.unlinkSync(tmpDest);
          } catch {
            /* ignore temp cleanup error */
          }
        }
      }
      return { dryRun: false, action: "pull", affected, skipped: skippedOnline, conflicts: [] };
    });
  }

  async push(opts?: WorkspaceOpOptions & { relPath?: string }): Promise<WorkspaceSyncResult> {
    if (opts?.relPath) resolveSafeStagingPath(this.paths.stagingDir, opts.relPath);
    return withWorkspaceLock(this.paths.metaDir, async () => {
      const { items, remoteFiles, remoteFolders, skippedOnline } = await this.computeStatusUnlocked(opts);
      const selected = items.filter((item) => !opts?.relPath || item.relPath === opts.relPath);
      const dup = selected.find((item) => item.state === "duplicate");
      if (dup) throw new WorkspaceError("DUPLICATE_NAME", `Duplicate remote entries at ${dup.relPath}`, { relPath: dup.relPath });

      const conflicts = selected.filter((item) => item.state === "conflict");
      if (conflicts.length > 0 && !opts?.dryRun) {
        throw new WorkspaceError("CONFLICT", `Remote and local both changed: ${conflicts.map((c) => c.relPath).join(", ")}`, { conflicts });
      }

      const targets = selected.filter((item) => item.state === "local-only" || item.state === "local-modified");
      const affected = targets.map((t) => t.relPath);
      if (opts?.dryRun) {
        return { dryRun: true, action: "push", affected, skipped: skippedOnline, conflicts };
      }

      const loaded = loadManifest(this.paths.manifestPath, this.bindingId, this.identityDigest);
      for (const item of targets) {
        const localFile = resolveSafeStagingPath(this.paths.stagingDir, item.relPath);
        const existing = remoteFiles.get(item.relPath);
        this.journal("file.push", item.relPath, "pending", existing?.token ?? "new");
        try {
          let uploadArgs: string[];
          if (existing) {
            uploadArgs = ["drive", "+upload", "--file", localFile, "--file-token", existing.token];
          } else {
            const parentRel = path.posix.dirname(item.relPath);
            const parentFolderToken = remoteFolders.get(parentRel);
            if (!parentFolderToken) {
              throw new WorkspaceError("NOT_FOUND", `Remote parent folder does not exist for ${item.relPath}: ${parentRel}`);
            }
            uploadArgs = ["drive", "+upload", "--file", localFile, "--folder-token", parentFolderToken, "--name", path.posix.basename(item.relPath)];
          }
          const res = await runLarkBotJson<Record<string, unknown>>(this.runner, this.binding.profile, uploadArgs, "", { signal: opts?.signal });
          const fileToken = extractToken(res, existing?.token ?? "");
          const remoteModifiedTime = extractModifiedTime(res);
          const digest = sha256Bytes(fs.readFileSync(localFile));
          loaded.manifest.files[item.relPath] = {
            relPath: item.relPath,
            fileToken,
            lastSyncedSha256: digest,
            ...(remoteModifiedTime ? { remoteModifiedTime } : {}),
          };
          saveManifest(this.paths.manifestPath, loaded.manifest);
          this.scope.invalidateCache();
          this.journal("file.push", item.relPath, "committed", fileToken);
        } catch (error) {
          this.journal("file.push", item.relPath, "failed", error instanceof Error ? error.message : String(error));
          throw error;
        }
      }
      return { dryRun: false, action: "push", affected, skipped: skippedOnline, conflicts: [] };
    });
  }

  private assertDocKind(target: string, rawType: string, name?: string): "docx" | "markdown" {
    const kind = mapDriveType(rawType, name);
    if (kind !== "docx" && kind !== "markdown") {
      throw new WorkspaceError(
        "INVALID_REQUEST",
        `Target ${target} has Drive kind "${kind}" (raw type "${rawType}"); doc operations only support docx or markdown (.md) files`,
        { target, kind, rawType },
      );
    }
    return kind;
  }

  async docFetch(target: string, opts?: WorkspaceOpOptions): Promise<WorkspaceDocSnapshot> {
    const { rawType, name } = await this.scope.assertInFolderSubtree(target, opts?.signal);
    const kind = this.assertDocKind(target, rawType, name);
    if (kind === "docx") {
      const data = await runLarkBotJson<Record<string, unknown>>(
        this.runner,
        this.binding.profile,
        ["docs", "+fetch", "--doc", target, "--doc-format", "markdown", "--detail", "simple"],
        "",
        { signal: opts?.signal },
      );
      const content = extractContent(data);
      return {
        token: target,
        kind: "docx",
        ...(typeof data.title === "string" ? { title: data.title } : {}),
        content,
        revisionId: extractRevision(data),
        contentSha256: sha256Text(content),
        hasServerPrecondition: true,
      };
    }
    const data = await runLarkBotJson<Record<string, unknown>>(
      this.runner,
      this.binding.profile,
      ["markdown", "+fetch", "--file-token", target],
      "",
      { signal: opts?.signal },
    );
    const content = extractContent(data);
    return {
      token: target,
      kind: "markdown",
      ...(typeof data.name === "string" ? { title: data.name } : {}),
      content,
      contentSha256: sha256Text(content),
      hasServerPrecondition: false,
    };
  }

  async docCreate(
    input: { title: string; content: string; kind?: "docx" | "markdown" | "file" },
    opts?: WorkspaceOpOptions,
  ): Promise<WorkspaceDocSnapshot> {
    const kind = input.kind ?? "docx";
    if (kind === "file") {
      throw new WorkspaceError("INVALID_REQUEST", "Use ws push for type=file entries; doc create supports docx or markdown");
    }
    if (opts?.dryRun) {
      return {
        token: "dry-run",
        kind,
        title: input.title,
        content: input.content,
        contentSha256: sha256Text(input.content),
        hasServerPrecondition: kind === "docx",
      };
    }
    this.journal("doc.create", input.title, "pending", kind);
    try {
      const args =
        kind === "docx"
          ? ["docs", "+create", "--parent-token", this.binding.folderToken, "--title", input.title, "--doc-format", "markdown", "--content", "-"]
          : [
              "markdown",
              "+create",
              "--folder-token",
              this.binding.folderToken,
              "--name",
              input.title.endsWith(".md") ? input.title : `${input.title}.md`,
              "--content",
              "-",
            ];
      const data = await runLarkBotJson<Record<string, unknown>>(this.runner, this.binding.profile, args, input.content, { signal: opts?.signal });
      const token = extractToken(data);
      this.scope.invalidateCache();
      this.journal("doc.create", input.title, "committed", token);
      return {
        token,
        kind,
        title: input.title,
        content: input.content,
        ...(kind === "docx" ? { revisionId: extractRevision(data) } : {}),
        contentSha256: sha256Text(input.content),
        hasServerPrecondition: kind === "docx",
      };
    } catch (error) {
      this.journal("doc.create", input.title, "failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async docUpdate(
    input: { target: string; content: string; expectedRevisionId?: number; expectedSha256?: string },
    opts?: WorkspaceOpOptions,
  ): Promise<WorkspaceDocSnapshot> {
    const { rawType, name } = await this.scope.assertInFolderSubtree(input.target, opts?.signal);
    const kind = this.assertDocKind(input.target, rawType, name);
    if (kind === "docx") {
      const rev = assertExplicitDocxRevision(input.expectedRevisionId);
      if (opts?.dryRun) {
        return {
          token: input.target,
          kind: "docx",
          content: input.content,
          revisionId: rev,
          contentSha256: sha256Text(input.content),
          hasServerPrecondition: true,
        };
      }
      this.journal("doc.update", input.target, "pending", `rev=${rev}`);
      try {
        const data = await runLarkBotJson<Record<string, unknown>>(
          this.runner,
          this.binding.profile,
          ["docs", "+update", "--doc", input.target, "--command", "overwrite", "--doc-format", "markdown", "--revision-id", String(rev), "--content", "-"],
          input.content,
          { signal: opts?.signal },
        );
        const nextRev = extractRevision(data) ?? rev + 1;
        this.journal("doc.update", input.target, "committed", `rev=${nextRev}`);
        return {
          token: input.target,
          kind: "docx",
          content: input.content,
          revisionId: nextRev,
          contentSha256: sha256Text(input.content),
          hasServerPrecondition: true,
        };
      } catch (error) {
        this.journal("doc.update", input.target, "failed", error instanceof Error ? error.message : String(error));
        throw error;
      }
    }

    const current = await this.docFetch(input.target, opts);
    assertMarkdownNoDrift(input.target, input.expectedSha256, current.contentSha256);
    if (opts?.dryRun) {
      return {
        token: input.target,
        kind: "markdown",
        content: input.content,
        contentSha256: sha256Text(input.content),
        hasServerPrecondition: false,
      };
    }
    this.journal("doc.update", input.target, "pending", "markdown");
    try {
      await runLarkBotJson(
        this.runner,
        this.binding.profile,
        ["markdown", "+overwrite", "--file-token", input.target, "--content", "-"],
        input.content,
        { signal: opts?.signal },
      );
      this.journal("doc.update", input.target, "committed", "markdown");
      return {
        token: input.target,
        kind: "markdown",
        content: input.content,
        contentSha256: sha256Text(input.content),
        hasServerPrecondition: false,
      };
    } catch (error) {
      this.journal("doc.update", input.target, "failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async sheetGet(input: { token: string; sheet: string; range: string }, opts?: WorkspaceOpOptions): Promise<never> {
    await this.scope.assertStructuredTokenInScope("sheet", input.token, opts?.signal);
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Feishu Sheets operations land in Gate 2");
  }
  async sheetSet(input: { token: string; sheet: string; range: string; values: unknown[][]; allowOverwrite?: boolean }, opts?: WorkspaceOpOptions): Promise<never> {
    await this.scope.assertStructuredTokenInScope("sheet", input.token, opts?.signal);
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Feishu Sheets operations land in Gate 2");
  }
  async sheetSearch(input: { token: string; query: string }, opts?: WorkspaceOpOptions): Promise<never> {
    await this.scope.assertStructuredTokenInScope("sheet", input.token, opts?.signal);
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Feishu Sheets operations land in Gate 2");
  }
  async boardTables(token: string, opts?: WorkspaceOpOptions): Promise<never> {
    await this.scope.assertStructuredTokenInScope("base", token, opts?.signal);
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Feishu Bitable board operations land in Gate 2");
  }
  async boardFields(input: { token: string; table: string }, opts?: WorkspaceOpOptions): Promise<never> {
    await this.scope.assertStructuredTokenInScope("base", input.token, opts?.signal);
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Feishu Bitable board operations land in Gate 2");
  }
  async boardList(input: { token: string; table: string; limit?: number }, opts?: WorkspaceOpOptions): Promise<never> {
    await this.scope.assertStructuredTokenInScope("base", input.token, opts?.signal);
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Feishu Bitable board operations land in Gate 2");
  }
  async boardSearch(input: { token: string; table: string; filterJson: string; limit?: number }, opts?: WorkspaceOpOptions): Promise<never> {
    await this.scope.assertStructuredTokenInScope("base", input.token, opts?.signal);
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Feishu Bitable board operations land in Gate 2");
  }
  async boardCreate(input: { token: string; table: string; fields: Record<string, unknown> }, opts?: WorkspaceOpOptions): Promise<never> {
    await this.scope.assertStructuredTokenInScope("base", input.token, opts?.signal);
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Feishu Bitable board operations land in Gate 2");
  }
  async boardUpdate(input: { token: string; table: string; recordId: string; fields: Record<string, unknown>; expectedModifiedTime?: string }, opts?: WorkspaceOpOptions): Promise<never> {
    await this.scope.assertStructuredTokenInScope("base", input.token, opts?.signal);
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Feishu Bitable board operations land in Gate 2");
  }

  async deleteEntry(target: string, opts?: WorkspaceOpOptions & { approved?: boolean }): Promise<{ dryRun: boolean; deleted: string }> {
    if (!this.binding.allowDelete) {
      throw new WorkspaceError("PERMISSION_DENIED", "Workspace delete is disabled (allowDelete=false)");
    }
    const { rawType } = await this.scope.assertInFolderSubtree(target, opts?.signal);
    if (opts?.dryRun) return { dryRun: true, deleted: target };
    if (!opts?.approved) {
      throw new WorkspaceError("PERMISSION_DENIED", "Workspace delete requires explicit host approval");
    }
    this.journal("drive.delete", target, "pending", rawType);
    try {
      await runLarkBotJson(
        this.runner,
        this.binding.profile,
        ["drive", "+delete", "--file-token", target, "--type", rawType, "--yes"],
        "",
        { signal: opts?.signal },
      );
      this.scope.invalidateCache();
      this.journal("drive.delete", target, "committed", rawType);
      return { dryRun: false, deleted: target };
    } catch (error) {
      this.journal("drive.delete", target, "failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
}
