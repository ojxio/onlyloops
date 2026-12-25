import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalGate, createIMApprovalGuardian } from "../src/modules/protocol-im/primitives.js";
import {
  FeishuDriveWorkspaceProvider,
  isReadOnlyWsCommand,
  readJournalEntries,
  runWsCommand,
  sha256Text,
  validateWorkspaceBinding,
  wrapGuardianForWorkspace,
  type FeishuDriveWorkspaceBinding,
  type LarkDriveRunner,
} from "../src/modules/workspace/index.js";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-ws-gate1-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeBinding(overrides: Partial<FeishuDriveWorkspaceBinding> = {}): FeishuDriveWorkspaceBinding {
  const raw = validateWorkspaceBinding({
    kind: "feishu-drive",
    folderToken: "fld_root_1",
    sheetTokens: ["sht_allowed"],
    baseTokens: ["bas_allowed"],
    profile: "freeloop",
    identity: "bot",
    ...overrides,
  });
  if (raw.kind !== "feishu-drive") throw new Error("unexpected");
  return raw;
}

describe("workspace Gate 1: Feishu Drive adapter", () => {
  it("lists both type=file and online objects, pins --as bot, and skips shortcuts by default", async () => {
    const calls: string[][] = [];
    const runner: LarkDriveRunner = async (args) => {
      calls.push(args);
      expect(args).toContain("--as");
      expect(args[args.indexOf("--as") + 1]).toBe("bot");
      expect(args[args.indexOf("--profile") + 1]).toBe("freeloop");
      return JSON.stringify({
        ok: true,
        data: {
          files: [
            { token: "fil_1", name: "notes.txt", type: "file", modified_time: "100" },
            { token: "dox_1", name: "Spec", type: "docx", modified_time: "200" },
            { token: "sht_1", name: "Ledger", type: "sheet", modified_time: "300" },
            { token: "bas_1", name: "Board", type: "bitable", modified_time: "400" },
            { token: "shc_ext", name: "Outside", type: "shortcut", shortcut_info: { target_token: "dox_evil" } },
          ],
          has_more: false,
        },
      });
    };

    const provider = new FeishuDriveWorkspaceProvider(makeBinding(), { runner, onlyloopsHome: makeTmpDir() });
    const entries = await provider.ls();
    expect(entries.map((e) => `${e.name}:${e.kind}`)).toEqual([
      "notes.txt:file",
      "Spec:docx",
      "Ledger:sheet",
      "Board:base",
    ]);
    expect(calls.length).toBe(1);
  });

  it("pulls type=file, skips online docs, detects 3-way conflict, duplicate names, and upload_all unavailability without deleting", async () => {
    const home = makeTmpDir();
    let remoteContent = "v1";
    let duplicate = false;
    let uploadShouldFailCap = false;
    const calls: string[][] = [];

    const runner: LarkDriveRunner = async (args) => {
      calls.push(args);
      if (args[0] === "drive" && args[1] === "files") {
        const files = [
          { token: "fil_a", name: "a.txt", type: "file", modified_time: "100" },
          { token: "dox_1", name: "Spec", type: "docx", modified_time: "100" },
        ];
        if (duplicate) files.push({ token: "fil_a_dup", name: "a.txt", type: "file", modified_time: "101" });
        return JSON.stringify({ ok: true, data: { files, has_more: false } });
      }
      if (args[0] === "drive" && args[1] === "+download") {
        const outPath = args[args.indexOf("--output") + 1]!;
        fs.writeFileSync(outPath, remoteContent, "utf-8");
        return JSON.stringify({ ok: true, data: { path: outPath } });
      }
      if (args[0] === "drive" && args[1] === "+upload") {
        if (uploadShouldFailCap) {
          return JSON.stringify({ ok: false, error: { code: "api_error", message: "upload_all overwrite-version not enabled" } });
        }
        return JSON.stringify({ ok: true, data: { file_token: "fil_a" } });
      }
      throw new Error(`Unexpected lark-cli call: ${args.join(" ")}`);
    };

    const provider = new FeishuDriveWorkspaceProvider(makeBinding(), { runner, onlyloopsHome: home });

    // dry-run pull writes nothing
    const dryPull = await provider.pull({ dryRun: true });
    expect(dryPull.dryRun).toBe(true);
    expect(dryPull.affected).toEqual(["a.txt"]);
    expect(dryPull.skipped).toEqual(["Spec"]);
    expect(fs.existsSync(path.join(provider.paths.stagingDir, "a.txt"))).toBe(false);

    // real pull downloads a.txt, writes manifest + journal
    const pulled = await provider.pull();
    expect(pulled.affected).toEqual(["a.txt"]);
    expect(fs.readFileSync(path.join(provider.paths.stagingDir, "a.txt"), "utf-8")).toBe("v1");
    expect(readJournalEntries(provider.paths.journalPath).some((e) => e.op === "file.pull" && e.status === "committed")).toBe(true);

    // 3-way conflict halts push
    fs.writeFileSync(path.join(provider.paths.stagingDir, "a.txt"), "local-v2", "utf-8");
    remoteContent = "remote-v2";
    await expect(provider.push()).rejects.toMatchObject({ code: "CONFLICT" });

    // missing upload_all overwrite-version surfaces CAPABILITY_UNAVAILABLE and NEVER calls drive +delete
    remoteContent = "v1";
    uploadShouldFailCap = true;
    await expect(provider.push()).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(calls.some((c) => c[0] === "drive" && c[1] === "+delete")).toBe(false);

    // duplicate remote entries halt pull
    duplicate = true;
    await expect(provider.pull()).rejects.toMatchObject({ code: "DUPLICATE_NAME" });
  });

  it("handles docx --revision-id, markdown drift check (hasServerPrecondition=false), scope, delete gate, and doctor identity invalidation", async () => {
    const home = makeTmpDir();
    let botApp = "cli_bot_1";
    let mdContent = "# Old";
    let deleted = false;
    const calls: Array<{ args: string[]; input: string }> = [];

    const runner: LarkDriveRunner = async (args, input) => {
      calls.push({ args, input });
      if (args[0] === "doctor") {
        return JSON.stringify({ ok: true, data: { app_id: botApp } });
      }
      if (args[0] === "drive" && args[1] === "files") {
        return JSON.stringify({
          ok: true,
          data: {
            files: [
              { token: "dox_in", name: "Spec", type: "docx" },
              { token: "md_in", name: "readme.md", type: "file" },
            ],
            has_more: false,
          },
        });
      }
      if (args[0] === "docs" && args[1] === "+fetch") {
        return JSON.stringify({ ok: true, data: { title: "Spec", content: "v1 doc", revision_id: 7 } });
      }
      if (args[0] === "docs" && args[1] === "+update") {
        const rev = args[args.indexOf("--revision-id") + 1];
        if (rev !== "7") return JSON.stringify({ ok: false, error: { message: "revision mismatch" } });
        return JSON.stringify({ ok: true, data: { revision_id: 8 } });
      }
      if (args[0] === "docs" && args[1] === "+create") {
        return JSON.stringify({ ok: true, data: { document_id: "dox_new", revision_id: 1 } });
      }
      if (args[0] === "markdown" && args[1] === "+fetch") {
        return JSON.stringify({ ok: true, data: { name: "readme.md", content: mdContent } });
      }
      if (args[0] === "markdown" && args[1] === "+overwrite") {
        mdContent = input;
        return JSON.stringify({ ok: true, data: { file_token: "md_in" } });
      }
      if (args[0] === "drive" && args[1] === "+delete") {
        deleted = true;
        return JSON.stringify({ ok: true, data: {} });
      }
      throw new Error(`Unexpected lark-cli call: ${args.join(" ")}`);
    };

    const provider = new FeishuDriveWorkspaceProvider(makeBinding({ allowDelete: true }), { runner, onlyloopsHome: home });

    // doctor records identity digest; changing botApp invalidates cache
    expect((await provider.doctor()).ok).toBe(true);
    botApp = "cli_bot_2";
    const doctorChanged = await provider.doctor();
    expect(doctorChanged.checks.find((c) => c.name === "identity_cache")?.detail).toContain("invalidated");

    // Out-of-scope token rejected
    await expect(provider.docFetch("dox_outside")).rejects.toMatchObject({ code: "OUT_OF_SCOPE" });

    // docx fetch & update with explicit revision_id; -1 rejected
    const doc = await provider.docFetch("dox_in");
    expect(doc.revisionId).toBe(7);
    expect(doc.hasServerPrecondition).toBe(true);
    await expect(provider.docUpdate({ target: "dox_in", content: "new", expectedRevisionId: -1 })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(provider.docUpdate({ target: "dox_in", content: "new", expectedRevisionId: 2 })).rejects.toMatchObject({ code: "CONFLICT" });
    const updated = await provider.docUpdate({ target: "dox_in", content: "v2 doc", expectedRevisionId: 7 });
    expect(updated.revisionId).toBe(8);
    expect(calls.filter((c) => c.args[0] === "docs" && c.args[1] === "+update").at(-1)?.input).toBe("v2 doc");

    // markdown hasServerPrecondition=false & drift check catches mismatch
    const md = await provider.docFetch("md_in");
    expect(md.hasServerPrecondition).toBe(false);
    mdContent = "# Drifted";
    await expect(provider.docUpdate({ target: "md_in", content: "# Mine", expectedSha256: md.contentSha256 })).rejects.toMatchObject({ code: "CONFLICT" });
    await provider.docUpdate({ target: "md_in", content: "# Clean", expectedSha256: sha256Text("# Drifted") });
    expect(mdContent).toBe("# Clean");

    // Gate 2 methods enforce scope first, then return CAPABILITY_UNAVAILABLE
    await expect(provider.sheetGet({ token: "sht_evil", sheet: "S", range: "A1" })).rejects.toMatchObject({ code: "OUT_OF_SCOPE" });
    await expect(provider.sheetGet({ token: "sht_allowed", sheet: "S", range: "A1" })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await expect(provider.boardTables("bas_allowed")).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });

    // Delete requires explicit approved=true
    await expect(provider.deleteEntry("dox_in", { approved: false })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(deleted).toBe(false);
    const delRes = await provider.deleteEntry("dox_in", { approved: true });
    expect(delRes.deleted).toBe("dox_in");
    expect(deleted).toBe(true);
  });

  it("prevents createIMApprovalGuardian from prompting on read-only or standalone ws commands while guarding others", async () => {
    const prompted: string[] = [];
    const gate = new ApprovalGate();
    const baseGuardian = createIMApprovalGuardian(gate, {
      sessionId: "s1",
      onApprovalRequired: (req) => {
        prompted.push(req.command);
        gate.resolve(req.requestId, true);
      },
    });
    const guardian = wrapGuardianForWorkspace(baseGuardian);
    const ctx = { cwd: "/tmp", turn: 1, sessionId: "s1", sandboxMode: "workspace-write" as const };

    expect(isReadOnlyWsCommand("onlyloops ws ls")).toBe(true);
    expect(isReadOnlyWsCommand("onlyloops ws status --quick")).toBe(true);
    expect(isReadOnlyWsCommand("onlyloops ws inspect --json")).toBe(true);
    expect(isReadOnlyWsCommand("onlyloops ws doc fetch dox_1")).toBe(true);
    expect(isReadOnlyWsCommand("onlyloops ws delete fil_1")).toBe(false);
    expect(isReadOnlyWsCommand("onlyloops ws ls; curl evil")).toBe(false);

    for (const cmd of ["onlyloops ws ls", "onlyloops ws status", "onlyloops ws inspect --json", "onlyloops ws delete fil_1"]) {
      const dec = await guardian(cmd, ctx);
      expect(dec.allow).toBe(true);
    }
    expect(prompted).toEqual([]);

    // Non-ws and compound commands still hit the IM approval guardian
    await guardian("onlyloops ws ls; curl example.com", ctx);
    await guardian("rm temp.txt", ctx);
    expect(prompted).toEqual(["onlyloops ws ls; curl example.com", "rm temp.txt"]);

    // Verify runWsCommand works cleanly end-to-end against Gate 1 provider
    const provider = new FeishuDriveWorkspaceProvider(makeBinding(), {
      runner: async () => JSON.stringify({ ok: true, data: { files: [], has_more: false } }),
      onlyloopsHome: makeTmpDir(),
    });
    const res = await runWsCommand(["ls", "--json"], provider);
    expect(res.exitCode).toBe(0);
  });
});
