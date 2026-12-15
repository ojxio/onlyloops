import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { AcpServer, OnlyLoopsKernel, SessionTree, createTreeSessionModule, findSessionToResume } from "../src/index.js";

it("renames live and unloaded ACP sessions using the native session tree without prompting", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-title-"));
  try {
    let tree: SessionTree | undefined;
    const connect = () => {
      const output = new PassThrough();
      const server = new AcpServer({ sessionsRoot: root, output, factory: {
        openStoredTitles: (dir, id) => new SessionTree(dir, id),
        createSession({ sessionId, cwd, sessionDir }) {
          tree = new SessionTree(sessionDir, sessionId);
          return { kernel: new OnlyLoopsKernel({ cwd, sessionId, sessionDir }), titles: tree };
        },
      } });
      return async (method: string, params = {}) => {
        await server.handleMessage({ id: 1, method, params });
        return JSON.parse(output.read().toString());
      };
    };
    const rpc = connect();
    expect((await rpc("initialize")).result.agentCapabilities.sessionCapabilities.title).toEqual({});
    const { sessionId } = (await rpc("session/new", { cwd: root })).result;
    const rename = (title: unknown) => rpc("session/set_title", { sessionId, title });
    for (const title of [null, " ", "a\nb", "a".repeat(257)]) expect((await rename(title)).error.code).toBe(-32602);
    expect((await rename("  测试 title ")).result).toEqual({ title: "测试 title" });
    const head = tree!.getHeadId();
    await rename("测试 title");
    expect(tree!.getHeadId()).toBe(head);
    expect(tree!.getName()).toBe("测试 title");
    expect(tree!.rebuildTranscript()).toEqual([]);
    const original = tree!;
    const fresh = connect();
    expect((await fresh("session/set_title", { sessionId: "missing", title: "X" })).error.code).toBe(-32002);
    expect(fs.existsSync(path.join(root, "missing"))).toBe(false);
    expect((await fresh("session/set_title", { sessionId, title: "Later" })).result.title).toBe("Later");
    expect((await fresh("session/load", { sessionId, cwd: root })).result.title).toBe("Later");
    expect(tree!.getName()).toBe("Later");
    expect(original.getName()).toBe("Later");
    await rename("测试 title");
    expect(tree!.getName()).toBe("测试 title");
    const titleHead = original.getHeadId();
    const next = tree!.append("user_message", { text: "next" });
    expect(next.parentId).toBe(titleHead);
    expect(original.getHeadId()).toBe(next.id);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it.each(["appendFileSync", "renameSync"] as const)("retries a failed %s without a phantom parent", method => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "title-write-"));
  try {
    const tree = new SessionTree(dir);
    const before = tree.setName("before");
    const fault = vi.spyOn(fs, method).mockImplementationOnce(() => { throw new Error("write failed"); });
    try { expect(() => tree.setName("after")).toThrow("write failed"); } finally { fault.mockRestore(); }
    expect(tree.getHeadId()).toBe(before.id);
    expect(tree.getName()).toBe("before");
    expect(new SessionTree(dir).getName()).toBe("before");
    if (tree.getName() !== "after") tree.setName("after");
    tree.append("user_message", { text: "hello" });
    const reopened = new SessionTree(dir);
    expect(reopened.getName()).toBe("after");
    expect(reopened.getBranch()).toEqual(reopened.allEntries());
    expect(reopened.allEntries()).toHaveLength(3);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it.each([true, false])("preserves cwd after a pre-prompt rename (live=%s)", async live => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "title-resume-"));
  try {
    const sessionDir = path.join(root, "s");
    const mod = createTreeSessionModule(sessionDir);
    (live ? mod.tree : new SessionTree(sessionDir)).setName("early");
    const kernel = new OnlyLoopsKernel({ cwd: root, sessionDir, modules: [mod],
      defaultTarget: { provider: { id: "mock", name: "mock", source: "custom", api: "openai-responses", baseUrl: "", authMode: "none", models: [], priority: 0 }, model: "m" },
      transport: { async complete() { return { text: "ok", toolCalls: [], stopReason: "stop", providerId: "mock", model: "m",
        usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } }; } },
    });
    await kernel.run("hello");
    const saved = new SessionTree(sessionDir);
    expect(saved.getName()).toBe("early");
    expect(saved.getCwd()).toBe(root);
    expect(findSessionToResume(root, { cwd: root, continueLatest: true })?.sessionId).toBe("s");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
