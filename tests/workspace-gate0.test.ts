import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildBashToolSpecs, buildSystemPrompt } from "../src/core/prompt.js";
import { ChatBindingStore } from "../src/modules/protocol-im/feishu-wiring.js";
import {
  LocalWorkspaceProvider,
  WorkspaceError,
  WorkspaceRegistry,
  appendJournalEntry,
  buildFeishuWorkspaceKernelOptions,
  canonicalWorkspaceUri,
  computeBindingId,
  createWorkspaceModule,
  loadManifest,
  parseStandaloneWsInvocation,
  readJournalEntries,
  resolveSafeStagingPath,
  resolveWorkspacePaths,
  runWsCommand,
  saveManifest,
  withWorkspaceLock,
  validateWorkspaceBinding,
  type FeishuDriveWorkspaceBinding,
  type WorkspaceDocSnapshot,
  type WorkspaceProvider,
  type WorkspaceStatusItem,
} from "../src/modules/workspace/index.js";

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function makeFakeFeishuDriveProvider(
  binding: FeishuDriveWorkspaceBinding,
  opts: { overwriteCapable?: boolean } = {},
): WorkspaceProvider & {
  deletedTargets: string[];
  remoteDocs: Map<string, WorkspaceDocSnapshot>;
  duplicateFiles: Set<string>;
  files: Map<string, { token: string; content: string; baseSha: string; localContent: string }>;
  sheetCells: Map<string, unknown[][]>;
  boardRows: Map<string, { recordId: string; fields: Record<string, unknown>; modifiedTime: string }>;
} {
  const deletedTargets: string[] = [];
  const remoteDocs = new Map<string, WorkspaceDocSnapshot>([
    ["dox_in_scope", { token: "dox_in_scope", kind: "docx", title: "Spec", content: "v1 spec", revisionId: 3, contentSha256: sha256("v1 spec"), hasServerPrecondition: true }],
  ]);
  const duplicateFiles = new Set<string>();
  const files = new Map<string, { token: string; content: string; baseSha: string; localContent: string }>();
  const sheetCells = new Map<string, unknown[][]>([["sht_allowed:Sheet1:A1:B1", [["k", "v"]]]]);
  const boardRows = new Map<string, { recordId: string; fields: Record<string, unknown>; modifiedTime: string }>([
    ["rec_1", { recordId: "rec_1", fields: { Title: "Alpha", Done: false }, modifiedTime: "2026-12-25T00:00:00Z" }],
  ]);
  const allowedSheets = new Set(binding.sheetTokens ?? []);
  const allowedBases = new Set(binding.baseTokens ?? []);
  const uri = canonicalWorkspaceUri(binding);
  const bindingId = computeBindingId(binding);

  const assertDocInScope = (token: string) => {
    if (!remoteDocs.has(token)) {
      throw new WorkspaceError("OUT_OF_SCOPE", `Document token is outside bound folder: ${token}`);
    }
  };
  const assertSheetInScope = (token: string) => {
    if (!allowedSheets.has(token)) {
      throw new WorkspaceError("OUT_OF_SCOPE", `Sheet token is not allowlisted: ${token}`);
    }
  };
  const assertBaseInScope = (token: string) => {
    if (!allowedBases.has(token)) {
      throw new WorkspaceError("OUT_OF_SCOPE", `Base token is not allowlisted: ${token}`);
    }
  };

  return {
    kind: "feishu-drive",
    binding,
    uri,
    bindingId,
    capabilities: { files: true, docs: true, tables: true, blackboard: true, sync: true },
    deletedTargets,
    remoteDocs,
    duplicateFiles,
    files,
    sheetCells,
    boardRows,
    async inspect() {
      return {
        kind: "feishu-drive",
        uri,
        bindingId,
        profile: binding.profile,
        identity: "bot",
        capabilities: { files: true, docs: true, tables: true, blackboard: true, sync: true },
        scopeSummary: { folderToken: binding.folderToken, sheetCount: allowedSheets.size, baseCount: allowedBases.size },
      };
    },
    async doctor() {
      const overwriteCapable = opts.overwriteCapable !== false;
      return {
        ok: overwriteCapable,
        kind: "feishu-drive",
        uri,
        checks: [{ name: "upload_all_overwrite", ok: overwriteCapable, detail: overwriteCapable ? "Supported" : "Unavailable" }],
      };
    },
    async ls() {
      return [
        { name: "Spec", relPath: "Spec", kind: "docx", token: "dox_in_scope" },
        ...[...files.entries()].map(([relPath, f]) => ({ name: path.basename(relPath), relPath, kind: "file" as const, token: f.token })),
      ];
    },
    async status() {
      const out: WorkspaceStatusItem[] = [];
      for (const [relPath, f] of files.entries()) {
        if (duplicateFiles.has(relPath)) {
          out.push({ relPath, state: "duplicate", token: f.token });
          continue;
        }
        const localSha = sha256(f.localContent);
        const remoteSha = sha256(f.content);
        if (localSha !== f.baseSha && remoteSha !== f.baseSha) {
          out.push({ relPath, state: "conflict", token: f.token, localSha256: localSha, remoteSha256: remoteSha });
        } else if (localSha !== f.baseSha) {
          out.push({ relPath, state: "local-modified", token: f.token, localSha256: localSha, remoteSha256: remoteSha });
        } else if (remoteSha !== f.baseSha) {
          out.push({ relPath, state: "remote-modified", token: f.token, localSha256: localSha, remoteSha256: remoteSha });
        } else {
          out.push({ relPath, state: "clean", token: f.token, localSha256: localSha, remoteSha256: remoteSha });
        }
      }
      return out;
    },
    async pull(callOpts) {
      for (const relPath of duplicateFiles) {
        if (!callOpts?.relPath || callOpts.relPath === relPath) {
          throw new WorkspaceError("DUPLICATE_NAME", `Duplicate remote entries for ${relPath}`);
        }
      }
      const affected: string[] = [];
      for (const [relPath, f] of files.entries()) {
        if (callOpts?.relPath && callOpts.relPath !== relPath) continue;
        affected.push(relPath);
        if (!callOpts?.dryRun) {
          f.localContent = f.content;
          f.baseSha = sha256(f.content);
        }
      }
      return { dryRun: Boolean(callOpts?.dryRun), action: "pull", affected, skipped: [], conflicts: [] };
    },
    async push(callOpts) {
      if (opts.overwriteCapable === false) {
        throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Tenant lacks upload_all overwrite-version support");
      }
      const conflicts = (await this.status()).filter((i) => i.state === "conflict" && (!callOpts?.relPath || i.relPath === callOpts.relPath));
      if (conflicts.length > 0) {
        throw new WorkspaceError("CONFLICT", `Remote and local both changed: ${conflicts.map((c) => c.relPath).join(", ")}`, { conflicts });
      }
      const affected: string[] = [];
      for (const [relPath, f] of files.entries()) {
        if (callOpts?.relPath && callOpts.relPath !== relPath) continue;
        if (duplicateFiles.has(relPath)) throw new WorkspaceError("DUPLICATE_NAME", `Duplicate remote entries for ${relPath}`);
        if (sha256(f.localContent) !== f.baseSha) {
          affected.push(relPath);
          if (!callOpts?.dryRun) {
            f.content = f.localContent;
            f.baseSha = sha256(f.content);
          }
        }
      }
      return { dryRun: Boolean(callOpts?.dryRun), action: "push", affected, skipped: [], conflicts: [] };
    },
    async docFetch(target) {
      assertDocInScope(target);
      return { ...remoteDocs.get(target)! };
    },
    async docCreate(input, callOpts) {
      const token = `dox_${input.title.replace(/[^a-zA-Z0-9]/g, "_")}`;
      const snap: WorkspaceDocSnapshot = {
        token,
        kind: input.kind ?? "docx",
        title: input.title,
        content: input.content,
        revisionId: 1,
        contentSha256: sha256(input.content),
        hasServerPrecondition: (input.kind ?? "docx") === "docx",
      };
      if (!callOpts?.dryRun) remoteDocs.set(token, snap);
      return snap;
    },
    async docUpdate(input, callOpts) {
      assertDocInScope(input.target);
      const current = remoteDocs.get(input.target)!;
      if (input.expectedRevisionId !== undefined && input.expectedRevisionId !== current.revisionId) {
        throw new WorkspaceError("CONFLICT", `Revision mismatch for ${input.target}`, {
          expectedRevisionId: input.expectedRevisionId,
          actualRevisionId: current.revisionId,
        });
      }
      const next: WorkspaceDocSnapshot = {
        ...current,
        content: input.content,
        revisionId: (current.revisionId ?? 0) + 1,
        contentSha256: sha256(input.content),
      };
      if (!callOpts?.dryRun) remoteDocs.set(input.target, next);
      return next;
    },
    async sheetGet(input) {
      assertSheetInScope(input.token);
      return {
        token: input.token,
        sheet: input.sheet,
        range: input.range,
        values: sheetCells.get(`${input.token}:${input.sheet}:${input.range}`) ?? [],
      };
    },
    async sheetSet(input, callOpts) {
      assertSheetInScope(input.token);
      const key = `${input.token}:${input.sheet}:${input.range}`;
      if (!input.allowOverwrite && sheetCells.has(key)) {
        throw new WorkspaceError("CONFLICT", `Target range already has data: ${input.range}`);
      }
      if (!callOpts?.dryRun) sheetCells.set(key, input.values);
      return { dryRun: Boolean(callOpts?.dryRun), updatedRange: input.range };
    },
    async sheetSearch(input) {
      assertSheetInScope(input.token);
      return [];
    },
    async boardTables(token) {
      assertBaseInScope(token);
      return [{ id: "tbl_custom", name: "ArbitrarySchemaTable" }];
    },
    async boardFields(input) {
      assertBaseInScope(input.token);
      return [{ id: "fld_1", name: "Title", type: "text" }];
    },
    async boardList(input) {
      assertBaseInScope(input.token);
      return [...boardRows.values()].slice(0, input.limit ?? 10);
    },
    async boardSearch(input) {
      assertBaseInScope(input.token);
      return [...boardRows.values()].slice(0, input.limit ?? 10);
    },
    async boardCreate(input, callOpts) {
      assertBaseInScope(input.token);
      const record = { recordId: `rec_${boardRows.size + 1}`, fields: input.fields, modifiedTime: "2026-12-25T01:00:00Z" };
      if (!callOpts?.dryRun) boardRows.set(record.recordId, record);
      return { dryRun: Boolean(callOpts?.dryRun), record };
    },
    async boardUpdate(input, callOpts) {
      assertBaseInScope(input.token);
      const existing = boardRows.get(input.recordId);
      if (!existing) throw new WorkspaceError("NOT_FOUND", `Record not found: ${input.recordId}`);
      if (input.expectedModifiedTime && input.expectedModifiedTime !== existing.modifiedTime) {
        throw new WorkspaceError("CONFLICT", `Record modified since baseline: ${input.recordId}`);
      }
      const next = { ...existing, fields: { ...existing.fields, ...input.fields }, modifiedTime: "2026-12-25T02:00:00Z" };
      if (!callOpts?.dryRun) boardRows.set(input.recordId, next);
      return { dryRun: Boolean(callOpts?.dryRun), record: next };
    },
    async deleteEntry(target, callOpts) {
      if (!binding.allowDelete) throw new WorkspaceError("PERMISSION_DENIED", "allowDelete is false");
      if (!callOpts?.dryRun && !callOpts?.approved) throw new WorkspaceError("PERMISSION_DENIED", "Approval required");
      if (!callOpts?.dryRun) deletedTargets.push(target);
      return { dryRun: Boolean(callOpts?.dryRun), deleted: target };
    },
  };
}

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-ws-gate0-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace Gate 0: binding validation and paths", () => {
  it("accepts valid local and bot-pinned feishu-drive bindings and rejects user identity", () => {
    const local = validateWorkspaceBinding({ kind: "local", rootPath: "." });
    expect(local.kind).toBe("local");

    const drive = validateWorkspaceBinding({
      kind: "feishu-drive",
      folderToken: "fldcn12345",
      sheetTokens: ["sht_b", "sht_a", "sht_a"],
      baseTokens: ["bas_1"],
      profile: "default",
      identity: "bot",
    });
    expect(drive).toEqual({
      kind: "feishu-drive",
      folderToken: "fldcn12345",
      sheetTokens: ["sht_a", "sht_b"],
      baseTokens: ["bas_1"],
      profile: "default",
      identity: "bot",
    });
    expect(canonicalWorkspaceUri(drive)).toBe("feishu-drive://folder/fldcn12345");
    expect(computeBindingId(drive)).toBe(
      computeBindingId(validateWorkspaceBinding({ ...drive, sheetTokens: ["sht_other"], baseTokens: ["bas_other"], allowDelete: true, allowExternalLinks: true })),
    );
    expect(() =>
      validateWorkspaceBinding({ kind: "feishu-drive", folderToken: "fldcn12345", profile: ".", identity: "bot" }),
    ).toThrow(WorkspaceError);

    expect(() =>
      validateWorkspaceBinding({ kind: "feishu-drive", folderToken: "fldcn12345", profile: "default", identity: "user" }),
    ).toThrow(/sendAsMe/);
    expect(() =>
      validateWorkspaceBinding({ kind: "feishu-drive", folderToken: "../bad", profile: "default", identity: "bot" }),
    ).toThrow(WorkspaceError);
    expect(() =>
      validateWorkspaceBinding({ kind: "feishu-drive", folderToken: "fldcn12345", profile: "default", identity: "bot", allowDelete: "yes" }),
    ).toThrow(WorkspaceError);
  });

  it("keeps .onlyloops-ws metadata outside staging for both local and feishu-drive", () => {
    const home = makeTmpDir();
    const drive = validateWorkspaceBinding({ kind: "feishu-drive", folderToken: "fldcn12345", profile: "default", identity: "bot" });
    const drivePaths = resolveWorkspacePaths(drive, { onlyloopsHome: home });
    expect(path.relative(drivePaths.stagingDir, drivePaths.metaDir).startsWith("..")).toBe(true);

    const localDir = path.join(home, "repo");
    const localPaths = resolveWorkspacePaths({ kind: "local", rootPath: localDir }, { onlyloopsHome: home });
    expect(path.relative(localPaths.stagingDir, localPaths.metaDir).startsWith("..")).toBe(true);
  });

  it("blocks path traversal, absolute paths, symlink escapes, and dangling symlinks", () => {
    const base = makeTmpDir();
    const staging = path.join(base, "staging");
    const outside = path.join(base, "outside");
    fs.mkdirSync(staging, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(staging, "escape"));
    fs.symlinkSync(path.join(outside, "missing.txt"), path.join(staging, "dangling"));

    expect(resolveSafeStagingPath(staging, "docs/note.md")).toBe(path.join(staging, "docs/note.md"));
    expect(() => resolveSafeStagingPath(staging, "../outside/secret")).toThrow(/escapes workspace/);
    expect(() => resolveSafeStagingPath(staging, "/etc/passwd")).toThrow(/Absolute path/);
    expect(() => resolveSafeStagingPath(staging, "a\0b")).toThrow(WorkspaceError);
    expect(() => resolveSafeStagingPath(staging, "escape/secret.txt")).toThrow(/escapes workspace/);
    expect(() => resolveSafeStagingPath(staging, "dangling")).toThrow(/Dangling symlink/);
  });

  it("invalidates manifest on profile identity change and appends journal lines atomically", () => {
    const home = makeTmpDir();
    const manifestPath = path.join(home, ".onlyloops-ws", "manifest.json");
    const journalPath = path.join(home, ".onlyloops-ws", "journal.jsonl");
    saveManifest(manifestPath, {
      version: 1,
      bindingId: "bind_1",
      profileIdentityDigest: "digest_v1",
      updatedAt: new Date().toISOString(),
      files: { "a.txt": { relPath: "a.txt", fileToken: "fil_1", lastSyncedSha256: "abc" } },
      ancestry: { dox_1: { allowed: true, checkedAt: new Date().toISOString() } },
    });

    const ok = loadManifest(manifestPath, "bind_1", "digest_v1");
    expect(ok.invalidated).toBe(false);
    expect(Object.keys(ok.manifest.files)).toEqual(["a.txt"]);

    const changed = loadManifest(manifestPath, "bind_1", "digest_v2");
    expect(changed.invalidated).toBe(true);
    expect(changed.reason).toBe("identity_changed");
    expect(changed.manifest.files).toEqual({});
    expect(changed.manifest.ancestry).toEqual({});

    appendJournalEntry(journalPath, { id: "j1", ts: "2026-12-25T00:00:00Z", op: "doc.create", target: "Spec", status: "pending" });
    expect(readJournalEntries(journalPath)).toHaveLength(1);
  });
});

describe("workspace Gate 0: ChatBindingStore compatibility", () => {
  it("loads legacy bindings without workspace and drops malformed workspace bindings instead of widening scope", () => {
    const dir = makeTmpDir();
    const file = path.join(dir, "chats.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        chats: {
          oc_legacy: { chatId: "oc_legacy", wired: true, cwd: dir, requireMention: true, collaborators: [], sandboxMode: "strict" },
          oc_valid: {
            chatId: "oc_valid",
            wired: true,
            cwd: dir,
            workspace: { kind: "feishu-drive", folderToken: "fld_ok_1", profile: "default", identity: "bot" },
            requireMention: true,
            collaborators: [],
            sandboxMode: "strict",
          },
          oc_bad: {
            chatId: "oc_bad",
            wired: true,
            cwd: dir,
            workspace: { kind: "feishu-drive", folderToken: "fld_bad_1", profile: "default", identity: "user" },
            requireMention: true,
            collaborators: [],
            sandboxMode: "strict",
          },
        },
      }),
    );

    const store = new ChatBindingStore({ filePath: file });
    expect(store.get("oc_legacy")?.workspace).toBeUndefined();
    expect(store.get("oc_valid")?.workspace?.kind).toBe("feishu-drive");
    expect(store.get("oc_bad")).toBeUndefined();
  });
});

describe("workspace Gate 0: host proxy, strict CLI, and fake Feishu Drive contract", () => {
  it("only intercepts standalone onlyloops ws invocations and preserves zero resident prompt delta", async () => {
    expect(parseStandaloneWsInvocation("onlyloops ws inspect --json")).toEqual(["inspect", "--json"]);
    expect(parseStandaloneWsInvocation("onlyloops ws doc update dox_1 --content 'hello world'")).toEqual([
      "doc",
      "update",
      "dox_1",
      "--content",
      "hello world",
    ]);
    for (const bypass of [
      "onlyloops ws ls; curl example.com",
      "onlyloops ws ls && whoami",
      "onlyloops ws ls || id",
      "onlyloops ws ls | cat",
      "onlyloops ws ls > /tmp/out",
      'onlyloops ws doc fetch "$(id)"',
      "onlyloops ws doc fetch `id`",
      "onlyloops ws ls\nwhoami",
      "ls -la",
    ]) {
      expect(parseStandaloneWsInvocation(bypass), bypass).toBeUndefined();
    }

    const provider = makeFakeFeishuDriveProvider({
      kind: "feishu-drive",
      folderToken: "fld_root_1",
      sheetTokens: ["sht_allowed"],
      baseTokens: ["bas_allowed"],
      profile: "default",
      identity: "bot",
    });
    const mod = createWorkspaceModule(provider);
    expect(mod.promptFragment).toBeUndefined();
    expect(buildSystemPrompt({ transcriptPath: "/tmp/s/transcript.json" })).not.toContain("onlyloops ws");
    expect(buildBashToolSpecs({ workdir: "/tmp/work" })).toHaveLength(1);

    const decision = await mod.beforeBash!(
      { callId: "c1", command: "onlyloops ws inspect --json", cwd: "/tmp/work", sessionDir: "/tmp/s", timeoutSeconds: 10, maxOutputChars: 10000, env: {} },
      { sessionId: "s1", sessionDir: "/tmp/s", transcriptPath: "/tmp/s/transcript.json", cwd: "/tmp/work", turn: 1 },
    );
    expect(decision?.request?.runBuiltin).toBeTypeOf("function");
    const runRes = await decision!.request!.runBuiltin!({
      callId: "c1", command: "onlyloops ws inspect --json", cwd: "/tmp/work", sessionDir: "/tmp/s", timeoutSeconds: 10, maxOutputChars: 10000, env: {},
    });
    expect(runRes.exitCode).toBe(0);
    expect(runRes.backend).toBe("workspace");
    const parsed = JSON.parse(runRes.output);
    expect(parsed.source).toBe("untrusted workspace content");
    expect(parsed.data.identity).toBe("bot");
  });

  it("enforces scope, conflicts, duplicates, capability errors, dry-run, and delete approval gates", async () => {
    const provider = makeFakeFeishuDriveProvider({
      kind: "feishu-drive",
      folderToken: "fld_root_1",
      sheetTokens: ["sht_allowed"],
      baseTokens: ["bas_allowed"],
      profile: "default",
      identity: "bot",
      allowDelete: false,
    });

    // Strict unknown flag rejection before dispatch
    const badFlag = await runWsCommand(["ls", "--bogus"], provider);
    expect(badFlag.exitCode).toBe(2);
    expect(JSON.parse(badFlag.output).error.code).toBe("INVALID_REQUEST");

    // Help works
    expect((await runWsCommand(["--help"], provider)).exitCode).toBe(0);
    expect((await runWsCommand(["doc", "--help"], provider)).exitCode).toBe(0);

    // Scope isolation
    const outDoc = await runWsCommand(["doc", "fetch", "dox_other"], provider);
    expect(JSON.parse(outDoc.output).error.code).toBe("OUT_OF_SCOPE");
    const outSheet = await runWsCommand(["sheet", "get", "--token", "sht_other", "--sheet", "Sheet1", "--range", "A1:B1"], provider);
    expect(JSON.parse(outSheet.output).error.code).toBe("OUT_OF_SCOPE");

    // docx revision conflict + dry-run immutability
    const dryUpdate = await runWsCommand(["doc", "update", "dox_in_scope", "--content", "draft", "--revision-id", "3", "--dry-run"], provider);
    expect(dryUpdate.exitCode).toBe(0);
    expect(provider.remoteDocs.get("dox_in_scope")?.revisionId).toBe(3);

    const stale = await runWsCommand(["doc", "update", "dox_in_scope", "--content", "v2", "--revision-id", "1"], provider);
    expect(JSON.parse(stale.output).error.code).toBe("CONFLICT");

    // Sheet default allowOverwrite=false
    const overwriteDenied = await runWsCommand([
      "sheet", "set", "--token", "sht_allowed", "--sheet", "Sheet1", "--range", "A1:B1", "--values", '[["x","y"]]',
    ], provider);
    expect(JSON.parse(overwriteDenied.output).error.code).toBe("CONFLICT");

    // Board schema-agnostic + explicit record-id update
    const tables = await runWsCommand(["board", "tables", "--token", "bas_allowed"], provider);
    expect(JSON.parse(tables.output).data[0].name).toBe("ArbitrarySchemaTable");
    const boardDry = await runWsCommand([
      "board", "create", "--token", "bas_allowed", "--table", "tbl_custom", "--fields", '{"Title":"B"}', "--dry-run",
    ], provider);
    expect(boardDry.exitCode).toBe(0);
    expect(provider.boardRows.size).toBe(1);
    const boardMissingId = await runWsCommand([
      "board", "update", "--token", "bas_allowed", "--table", "tbl_custom", "--fields", '{"Done":true}',
    ], provider);
    expect(JSON.parse(boardMissingId.output).error.code).toBe("INVALID_REQUEST");

    // 3-way file conflict & duplicate names
    provider.files.set("spec.bin", { token: "fil_1", content: "remote-v2", baseSha: sha256("base"), localContent: "local-v2" });
    const conflictPush = await runWsCommand(["push"], provider);
    expect(JSON.parse(conflictPush.output).error.code).toBe("CONFLICT");

    provider.duplicateFiles.add("spec.bin");
    const dupPull = await runWsCommand(["pull"], provider);
    expect(JSON.parse(dupPull.output).error.code).toBe("DUPLICATE_NAME");

    // Missing upload_all capability surfaces CAPABILITY_UNAVAILABLE
    const limited = makeFakeFeishuDriveProvider(
      { kind: "feishu-drive", folderToken: "fld_root_1", profile: "default", identity: "bot" },
      { overwriteCapable: false },
    );
    const capErr = await runWsCommand(["push"], limited);
    expect(JSON.parse(capErr.output).error.code).toBe("CAPABILITY_UNAVAILABLE");

    // Delete blocked when allowDelete=false, and blocked without explicit approval even when allowDelete=true
    const delDenied = await runWsCommand(["delete", "spec.bin"], provider);
    expect(JSON.parse(delDenied.output).error.code).toBe("PERMISSION_DENIED");

    const deletable = makeFakeFeishuDriveProvider({
      kind: "feishu-drive",
      folderToken: "fld_root_1",
      profile: "default",
      identity: "bot",
      allowDelete: true,
    });
    const noApproval = await runWsCommand(["delete", "spec.bin"], deletable, { confirmDelete: async () => false });
    expect(JSON.parse(noApproval.output).error.code).toBe("PERMISSION_DENIED");
    expect(deletable.deletedTargets).toEqual([]);
    const approved = await runWsCommand(["delete", "spec.bin"], deletable, { confirmDelete: async () => true });
    expect(approved.exitCode).toBe(0);
    expect(deletable.deletedTargets).toEqual(["spec.bin"]);
  });

  it("supports local workspace registry defaults and dry-run file operations", async () => {
    const dir = makeTmpDir();
    const reg = new WorkspaceRegistry();
    reg.register("local", (b) => new LocalWorkspaceProvider(b.kind === "local" ? b.rootPath : dir));
    const provider = reg.create({ kind: "local", rootPath: dir });

    expect((await runWsCommand(["doc", "create", "--title", "a.md", "--content", "hello", "--dry-run"], provider)).exitCode).toBe(0);
    expect(fs.existsSync(path.join(dir, "a.md"))).toBe(false);

    const created = await runWsCommand(["doc", "create", "--title", "a.md", "--content", "hello"], provider);
    const hash = JSON.parse(created.output).data.contentSha256;
    const conflict = await runWsCommand(["doc", "update", "a.md", "--content", "v2", "--sha256", "wrong"], provider);
    expect(JSON.parse(conflict.output).error.code).toBe("CONFLICT");
    const updated = await runWsCommand(["doc", "update", "a.md", "--content", "v2", "--sha256", hash], provider);
    expect(updated.exitCode).toBe(0);
    expect(fs.readFileSync(path.join(dir, "a.md"), "utf-8")).toBe("v2");

    const sheetErr = await runWsCommand(["sheet", "search", "--token", "sht_1", "--query", "x"], provider);
    expect(JSON.parse(sheetErr.output).error.code).toBe("CAPABILITY_UNAVAILABLE");
  });
});

describe("workspace Gate 0: PR #22 review hardening", () => {
  it("forces loadProjectInstructions=false and exposes discovery env for feishu-drive bindings", () => {
    const home = makeTmpDir();
    const binding = validateWorkspaceBinding({ kind: "feishu-drive", folderToken: "fld_sec_1", profile: "default", identity: "bot" });
    if (binding.kind !== "feishu-drive") throw new Error("unexpected");
    const opts = buildFeishuWorkspaceKernelOptions(binding, { onlyloopsHome: home });
    expect(opts.loadProjectInstructions).toBe(false);
    expect(opts.extraEnv.ONLYLOOPS_WORKSPACE_URI).toBe("feishu-drive://folder/fld_sec_1");
    expect(opts.extraEnv.ONLYLOOPS_WORKSPACE_COMMAND).toBe("onlyloops ws");
    expect(opts.cwd).toBe(resolveWorkspacePaths(binding, { onlyloopsHome: home }).stagingDir);
  });

  it("rejects --revision-id -1 and loads --body-file strictly from staging", async () => {
    const staging = makeTmpDir();
    const outside = makeTmpDir();
    fs.writeFileSync(path.join(staging, "draft.md"), "large body with spaces");
    fs.writeFileSync(path.join(outside, "secret.md"), "nope");
    fs.symlinkSync(path.join(outside, "secret.md"), path.join(staging, "link.md"));

    const provider = makeFakeFeishuDriveProvider({
      kind: "feishu-drive",
      folderToken: "fld_root_1",
      sheetTokens: ["sht_allowed"],
      baseTokens: ["bas_allowed"],
      profile: "default",
      identity: "bot",
    });

    const minusOne = await runWsCommand(["doc", "update", "dox_in_scope", "--content", "x", "--revision-id", "-1"], provider);
    expect(minusOne.exitCode).toBe(2);
    expect(JSON.parse(minusOne.output).error.code).toBe("INVALID_REQUEST");

    const fromFile = await runWsCommand(
      ["doc", "update", "dox_in_scope", "--body-file", "draft.md", "--revision-id", "3"],
      provider,
      { stagingDir: staging },
    );
    expect(fromFile.exitCode).toBe(0);
    expect(provider.remoteDocs.get("dox_in_scope")?.content).toBe("large body with spaces");

    const escapeBody = await runWsCommand(
      ["doc", "update", "dox_in_scope", "--body-file", "link.md", "--revision-id", "4"],
      provider,
      { stagingDir: staging },
    );
    expect(JSON.parse(escapeBody.output).error.code).toBe("OUT_OF_SCOPE");

    const both = await runWsCommand(
      ["doc", "update", "dox_in_scope", "--content", "a", "--body-file", "draft.md", "--revision-id", "4"],
      provider,
      { stagingDir: staging },
    );
    expect(both.exitCode).toBe(2);
  });

  it("gates sheet_overwrite and multi-file bulk_push via structured confirmAction without prompting reads", async () => {
    const provider = makeFakeFeishuDriveProvider({
      kind: "feishu-drive",
      folderToken: "fld_root_1",
      sheetTokens: ["sht_allowed"],
      profile: "default",
      identity: "bot",
    });
    const prompts: string[] = [];
    const deny = async (req: { action: string }) => {
      prompts.push(req.action);
      return false;
    };

    expect((await runWsCommand(["ls"], provider, { confirmAction: deny })).exitCode).toBe(0);
    expect((await runWsCommand(["doc", "fetch", "dox_in_scope"], provider, { confirmAction: deny })).exitCode).toBe(0);
    expect(prompts).toEqual([]);

    const owDenied = await runWsCommand(
      ["sheet", "set", "--token", "sht_allowed", "--sheet", "Sheet1", "--range", "A1:B1", "--values", '[["x","y"]]', "--allow-overwrite"],
      provider,
      { confirmAction: deny },
    );
    expect(JSON.parse(owDenied.output).error.code).toBe("PERMISSION_DENIED");
    expect(prompts).toEqual(["sheet_overwrite"]);

    provider.files.set("a.txt", { token: "fil_a", content: "v1", baseSha: sha256("v1"), localContent: "v2" });
    provider.files.set("b.txt", { token: "fil_b", content: "v1", baseSha: sha256("v1"), localContent: "v2" });
    const bulkDenied = await runWsCommand(["push"], provider, { confirmAction: deny });
    expect(JSON.parse(bulkDenied.output).error.code).toBe("PERMISSION_DENIED");
    expect(prompts).toEqual(["sheet_overwrite", "bulk_push"]);
  });

  it("serializes concurrent operations with per-bindingId lockfile and rejects timed-out contention", async () => {
    const metaDir = path.join(makeTmpDir(), ".onlyloops-ws");
    const order: string[] = [];
    await Promise.all([
      withWorkspaceLock(metaDir, async () => {
        order.push("a:start");
        await new Promise((r) => setTimeout(r, 40));
        order.push("a:end");
      }),
      withWorkspaceLock(metaDir, async () => {
        order.push("b:start");
        order.push("b:end");
      }),
    ]);
    expect(order[0] === "a:start" ? order[1] === "a:end" : order[1] === "b:end").toBe(true);

    // Active lock timeout returns CONFLICT
    fs.mkdirSync(metaDir, { recursive: true });
    fs.writeFileSync(path.join(metaDir, "workspace.lock"), JSON.stringify({ token: "held", pid: process.pid, createdAtMs: Date.now() }));
    await expect(withWorkspaceLock(metaDir, () => "never", { timeoutMs: 60, pollMs: 15 })).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("workspace Gate 0: PR #23 CR regression fixes", () => {
  it("reclaims empty/corrupt stale lockfiles safely and avoids leaving workspace: undefined on reset", async () => {
    const dir = makeTmpDir();
    const metaDir = path.join(dir, ".onlyloops-ws");
    fs.mkdirSync(metaDir, { recursive: true });
    const lockPath = path.join(metaDir, "workspace.lock");
    // Simulate crash leaving 0-byte lockfile older than staleMs
    fs.writeFileSync(lockPath, "");
    const past = new Date(Date.now() - 120_000);
    fs.utimesSync(lockPath, past, past);

    const ran = await withWorkspaceLock(metaDir, () => "recovered", { staleMs: 60_000, timeoutMs: 200 });
    expect(ran).toBe("recovered");
    expect(fs.existsSync(lockPath)).toBe(false);

    // ChatBindingStore.set omits own workspace key when undefined
    const file = path.join(dir, "chats.json");
    const store = new ChatBindingStore({ filePath: file });
    const saved = store.set({
      chatId: "oc_reset",
      wired: true,
      cwd: dir,
      workspace: undefined,
      requireMention: true,
      collaborators: [],
      sandboxMode: "strict",
    });
    expect("workspace" in saved).toBe(false);
  });

  it("enforces strict integers, subcommand --help, --help --json, --values-file, --fields-file, and bounded truncation", async () => {
    const staging = makeTmpDir();
    fs.writeFileSync(path.join(staging, "values.json"), '[["k","v"]]');
    fs.writeFileSync(path.join(staging, "fields.json"), '{"Title":"FromFile"}');

    const provider = makeFakeFeishuDriveProvider({
      kind: "feishu-drive",
      folderToken: "fld_root_1",
      sheetTokens: ["sht_allowed"],
      baseTokens: ["bas_allowed"],
      profile: "default",
      identity: "bot",
    });

    // Strict integer validation
    for (const bad of [
      ["doc", "update", "dox_in_scope", "--content", "x", "--revision-id", "1.5"],
      ["doc", "update", "dox_in_scope", "--content", "x", "--revision-id", "2abc"],
      ["board", "list", "--token", "bas_allowed", "--table", "tbl_custom", "--limit", "10abc"],
      ["board", "list", "--token", "bas_allowed", "--table", "tbl_custom", "--limit", "0"],
    ]) {
      expect((await runWsCommand(bad, provider)).exitCode, bad.join(" ")).toBe(2);
    }

    // Subcommand --help and --help --json
    for (const h of [
      ["doc", "update", "--help"],
      ["sheet", "set", "--help"],
      ["board", "create", "--help"],
      ["delete", "--help"],
    ]) {
      expect((await runWsCommand(h, provider)).exitCode, h.join(" ")).toBe(0);
    }
    const helpJson = await runWsCommand(["--help", "--json"], provider);
    expect(helpJson.exitCode).toBe(0);
    expect(JSON.parse(helpJson.output).command).toBe("ws");

    // --values-file and --fields-file inside staging
    const setRes = await runWsCommand(
      ["sheet", "set", "--token", "sht_allowed", "--sheet", "Sheet1", "--range", "A2:B2", "--values-file", "values.json"],
      provider,
      { stagingDir: staging },
    );
    expect(setRes.exitCode).toBe(0);
    const boardRes = await runWsCommand(
      ["board", "create", "--token", "bas_allowed", "--table", "tbl_custom", "--fields-file", "fields.json"],
      provider,
      { stagingDir: staging },
    );
    expect(boardRes.exitCode).toBe(0);
    expect(JSON.parse(boardRes.output).data.record.fields.Title).toBe("FromFile");

    // Bounded truncation even when JSON contains many quotes to escape
    const hugeDoc = await provider.docCreate({ title: "quoted", content: '"'.repeat(400) });
    const trunc = await runWsCommand(["doc", "fetch", hugeDoc.token], provider, { maxOutputChars: 180 });
    expect(trunc.truncated).toBe(true);
    expect(trunc.output.length).toBeLessThanOrEqual(180);
    expect(JSON.parse(trunc.output).truncated).toBe(true);
  });

  it("halts on bulk_push conflicts before prompting and forwards approvalSignal without 30s hard cap", async () => {
    const provider = makeFakeFeishuDriveProvider({
      kind: "feishu-drive",
      folderToken: "fld_root_1",
      profile: "default",
      identity: "bot",
    });
    provider.files.set("a.txt", { token: "fil_a", content: "remote-v2", baseSha: sha256("base"), localContent: "local-v2" });
    provider.files.set("b.txt", { token: "fil_b", content: "v1", baseSha: sha256("v1"), localContent: "v2" });

    let prompted = false;
    const bulkConflict = await runWsCommand(["push"], provider, {
      confirmAction: async () => {
        prompted = true;
        return true;
      },
    });
    expect(JSON.parse(bulkConflict.output).error.code).toBe("CONFLICT");
    expect(prompted).toBe(false);

    // Confirm module forwards approvalSignal to confirmAction and respects >30s timeoutSeconds
    let receivedSignal: AbortSignal | undefined;
    const deletable = makeFakeFeishuDriveProvider({
      kind: "feishu-drive",
      folderToken: "fld_root_1",
      profile: "default",
      identity: "bot",
      allowDelete: true,
    });
    const mod = createWorkspaceModule(deletable, {
      confirmAction: async (_req, opts) => {
        receivedSignal = opts?.signal;
        return true;
      },
    });
    const ac = new AbortController();
    const dec = await mod.beforeBash!(
      { callId: "c2", command: "onlyloops ws delete a.txt", cwd: "/tmp", sessionDir: "/tmp/s", timeoutSeconds: 120, maxOutputChars: 10000, env: {}, signal: ac.signal },
      { sessionId: "s1", sessionDir: "/tmp/s", transcriptPath: "/tmp/s/transcript.json", cwd: "/tmp", turn: 1 },
    );
    const res = await dec!.request!.runBuiltin!({
      callId: "c2", command: "onlyloops ws delete a.txt", cwd: "/tmp", sessionDir: "/tmp/s", timeoutSeconds: 120, maxOutputChars: 10000, env: {}, signal: ac.signal,
    });
    expect(res.exitCode).toBe(0);
    expect(receivedSignal).toBeDefined();
    expect(res.timedOut).toBe(false);
  });
});
