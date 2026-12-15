import { sessionCommand } from "../src/modules/session-mesh/cli.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnlyLoopsDaemon, SessionMesh, type OnlyLoopsKernel, type RunResult, type SessionMeshOptions } from "../src/index.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) fn(); vi.useRealTimers(); });
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesh-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function harness(options: SessionMeshOptions = {}) {
  const dir = temp();
  const kernels = new Map<string, ReturnType<typeof kernel>>();
  function registration(sessionId: string, cwd: string, name?: string) {
    const k = kernel(sessionId, dir);
    kernels.set(sessionId, k);
    return { sessionId, cwd, name, sessionDir: dir, kernel: k };
  }
  const mesh = new SessionMesh({ createSession: ({ cwd, name }) => registration(`child-${kernels.size}`, cwd, name), ...options });
  cleanups.push(() => mesh.close());
  function add(id: string, name?: string, parentId?: string) {
    const r = registration(id, dir, name);
    mesh.registerSession({ ...r, parentId });
    return r.kernel;
  }
  return { mesh, add, dir, kernels };
}
function kernel(sessionId: string, sessionDir: string) {
  let turns = 0;
  const result = (text: string): RunResult => ({ sessionId, sessionDir, text, stopReason: "completed", turns: ++turns });
  const run = vi.fn(async (prompt: string) => result(`reply to ${prompt}`));
  function hold() {
    let finish!: () => void;
    run.mockImplementationOnce(prompt => new Promise(resolve => { finish = () => resolve(result(prompt)); }));
    return () => finish();
  }
  return { run, hold, abort: vi.fn(), steer: vi.fn(), subscribe: () => () => {} };
}

describe("session mesh", () => {
  it("resolves references, clamps history and combines overlapping disk and live turns", async () => {
    const { mesh, add, dir } = harness();
    add("session-a", "alpha"); add("session-b", "beta");
    expect(mesh.listSessions()[0]).toMatchObject({ cwd: dir, turns: 0, status: "idle", name: "alpha" });
    expect(() => mesh.peekSession("session-")).toThrow(/Ambiguous/);
    expect(() => mesh.peekSession("missing")).toThrow(/not found/);
    await mesh.runTurn("alpha", "live");
    const prompts = [...Array.from({ length: 10 }, (_, i) => `old ${i}`), "live"];
    fs.writeFileSync(path.join(dir, "transcript.json"), JSON.stringify({ items: prompts.flatMap(prompt => [
      { type: "message", role: "user", content: prompt }, { type: "message", role: "assistant", content: `reply to ${prompt}` },
    ]) }));
    expect(mesh.peekSession("session-a").turns.map(t => t.prompt)).toEqual(prompts.slice(-3));
    expect(mesh.peekSession("alpha", { turns: 0 }).turns).toHaveLength(1);
    expect(mesh.peekSession("alpha", { turns: 12 }).turns).toHaveLength(8);
    add("other", "beta");
    expect(() => mesh.peekSession("beta")).toThrow(/Ambiguous/);
    expect(mesh.peekSession("oth").session.sessionId).toBe("other");
  });

  it("wakes idle callers and merges replies delivered during a busy turn", async () => {
    const { mesh, add } = harness();
    const caller = add("caller"); add("a"); add("b");
    const ask = (to: string, question: string) => mesh.askSession({ fromSessionId: "caller", to, question });
    expect(await ask("a", "first")).toMatchObject({ status: "queued", targetSessionId: "a" });
    await nextTick();
    expect(caller.run).toHaveBeenCalledWith(expect.stringContaining("reply to first"));
    const release = caller.hold();
    const busy = mesh.runTurn("caller", "busy");
    await Promise.all([ask("a", "second"), ask("b", "third")]);
    await nextTick();
    expect(mesh.peekSession("caller").activePrompt).toBe("busy");
    expect(caller.run).toHaveBeenCalledTimes(2);
    const queued = mesh.runTurn("caller", "later");
    release(); await Promise.all([busy, queued]);
    expect(caller.run.mock.calls[2]![0]).toMatch(/reply to second[\s\S]*reply to third/);
    expect(caller.run.mock.lastCall![0]).toBe("later");
  });

  it("returns sync answers or timeouts without a late wake and clears timers on close", async () => {
    vi.useFakeTimers();
    const { mesh, add } = harness();
    const caller = add("caller"), target = add("target");
    const ask = () => mesh.askSession({ fromSessionId: "caller", to: "target", question: "question", waitMs: 100 });
    expect(await ask()).toMatchObject({ status: "answered", answer: "reply to question" });
    expect(vi.getTimerCount()).toBe(0);
    const release = target.hold();
    const pending = ask();
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({ status: "timeout" });
    release(); await nextTick();
    expect(caller.run).not.toHaveBeenCalled();
    const releaseLast = target.hold();
    const waiting = ask(); const closing = mesh.close();
    expect(target.abort).toHaveBeenCalledOnce();
    expect(await waiting).toMatchObject({ status: "timeout" });
    expect(vi.getTimerCount()).toBe(0);
    releaseLast(); await closing;
    await expect(ask()).rejects.toThrow(/use peek/);
  });

  it("only interrupts a direct child and runs the urgent consult ahead of queued work", async () => {
    const { mesh, add } = harness();
    add("parent"); const child = add("child", undefined, "parent"); add("peer");
    const ask = (fromSessionId: string) => mesh.askSession({ fromSessionId, to: "child", question: "urgent", urgent: true, waitMs: 2000 });
    await expect(ask("peer")).rejects.toThrow(/direct parent/);
    const release = child.hold();
    const first = mesh.runTurn("child", "first");
    const later = mesh.runTurn("child", "later");
    const urgent = ask("parent");
    expect(child.abort).toHaveBeenCalledOnce();
    release(); await Promise.all([first, later, urgent]);
    expect(child.run.mock.calls.flat()).toEqual(["first", "urgent", "later"]);
  });

  it.each([true, false])("delivers a child question to its busy parent (steer supported: %s)", async supported => {
    const { mesh, add } = harness();
    const parent = add("parent"); const child = add("child", undefined, "parent");
    if (!supported) Reflect.deleteProperty(parent, "steer");
    const release = parent.hold(); const busy = mesh.runTurn("parent", "busy");
    expect(await mesh.askSession({ fromSessionId: "child", to: "parent", question: "help" })).toMatchObject({ status: supported ? "steered" : "queued" });
    if (supported) expect(parent.steer).toHaveBeenCalledWith(expect.stringContaining("help"));
    release(); await busy;
    expect(parent.run).toHaveBeenCalledTimes(supported ? 1 : 2);
    expect(child.run).toHaveBeenCalledWith(expect.stringContaining("[consult_reply from parent (parent)]\n" + (supported ? "busy" : "reply to [child_question")));

    const finish = parent.hold();
    const active = mesh.runTurn("parent", "working");
    const answer = mesh.askSession({ fromSessionId: "child", to: "parent", question: "sync", waitMs: 1000 });
    finish(); await active;
    expect(await answer).toMatchObject({ status: "answered", answer: "reply to sync" });
    expect(child.run).toHaveBeenCalledTimes(1);
  });

  it("rejects self and nested consults", async () => {
    const { mesh, add } = harness();
    add("a"); const b = add("b"); add("c");
    const ask = (fromSessionId: string, to: string) => mesh.askSession({ fromSessionId, to, question: "work" });
    await expect(ask("a", "a")).rejects.toThrow(/self/);
    const release = b.hold(); await ask("a", "b");
    await expect(ask("b", "c")).rejects.toThrow(/Nested/);
    release();
  });

  it("enforces rolling hourly quotas per caller", async () => {
    vi.useFakeTimers();
    const { mesh, add } = harness({ consultsPerHour: 1, spawnsPerHour: 1 }); add("a"); add("b");
    const spawn = () => mesh.spawnSession({ parentSessionId: "a", prompt: "task", reportBack: false });
    const ask = () => mesh.askSession({ fromSessionId: "a", to: "b", question: "task", waitMs: 100 });
    spawn(); await ask();
    expect(spawn).toThrow(/quota/); await expect(ask()).rejects.toThrow(/quota/);
    vi.setSystemTime(Date.now() + 3600000);
    expect(spawn().status).toBe("started"); expect((await ask()).status).toBe("answered");
  });

  it("reports only requested children, prevents grandchildren, and deduplicates only the parent's peek", async () => {
    const { mesh, add, dir } = harness(); const parent = add("parent");
    const release = parent.hold(); const busy = mesh.runTurn("parent", "busy");
    const spawn = (name: string, reportBack?: boolean) => mesh.spawnSession({ parentSessionId: "parent", name, prompt: name, reportBack });
    const seen = spawn("seen"); spawn("unseen"); spawn("silent", false);
    expect(() => mesh.spawnSession({ parentSessionId: seen.sessionId, prompt: "more" })).toThrow(/cannot spawn/);
    await nextTick();
    expect(mesh.peekSession("seen", { viewerSessionId: "parent" }).session).toMatchObject({ cwd: dir, parentId: "parent", reportBack: true });
    mesh.peekSession("unseen", { viewerSessionId: seen.sessionId });
    release(); await busy;
    expect(parent.run).toHaveBeenCalledTimes(2);
    expect(parent.run.mock.lastCall![0]).toContain("reply to unseen");
    expect(parent.run.mock.lastCall![0]).not.toMatch(/reply to (seen|silent)/);
  });

  it("bounds queued jobs and keeps the newest wakes, reporting wake failures", async () => {
    const onError = vi.fn();
    const failure = new Error("wake failed");
    const dispatchTurn = vi.fn().mockRejectedValue(failure);
    const { mesh, add } = harness({ maxQueueSize: 1, maxWakeBufferSize: 1, dispatchTurn, onError });
    const caller = add("caller"); add("peer");
    const finish = caller.hold();
    const active = mesh.runTurn("caller", "first");
    const queued = mesh.runTurn("caller", "second");
    await expect(mesh.runTurn("caller", "overflow")).rejects.toThrow("queue is full");
    for (const question of ["older", "newer"]) {
      await mesh.askSession({ fromSessionId: "caller", to: "peer", question });
    }
    await nextTick();
    finish(); await Promise.all([active, queued]);
    expect(dispatchTurn.mock.calls[0]?.[2].items.map((i: { text: string }) => i.text)).toEqual(["reply to newer"]);
    expect(onError).toHaveBeenCalledWith(failure, { sessionId: "caller", kind: "wake" });
  });

  it("scopes daemon routes and RPC actors to the factory credential", async () => {
    const dir = temp();
    const tokens = new Map<string, string>();
    const daemon = new OnlyLoopsDaemon({ sessionsRoot: dir, factory: { createSession(spec) {
      tokens.set(spec.sessionId, spec.sessionToken!);
      return kernel(spec.sessionId, dir) as unknown as OnlyLoopsKernel;
    } } });
    try {
      const { url } = await daemon.listenTcp();
      const post = (path: string, token: string, body: object) => fetch(url + path, {
        method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
      });
      const rpc = async (token: string, method: string, params: object = {}) =>
        (await post("/rpc", token, { method: `sessions.${method}`, params })).json();
      expect((await post("/sessions", daemon.authToken, { sandboxMode: false })).status).toBe(400);
      expect((await rpc(daemon.authToken, "create", { sandboxMode: "invalid" })).error.code).toBe(-32602);
      const parent = daemon.createManagedSession({ cwd: dir }).sessionId;
      const parentToken = tokens.get(parent)!;
      const child = (await rpc(parentToken, "spawn", { prompt: "start", reportBack: false })).result.sessionId;
      const token = tokens.get(child)!;
      expect(new Set([token, parentToken, daemon.authToken]).size).toBe(3);
      expect((await rpc(token, "list")).result.sessions).toHaveLength(2);
      expect((await rpc(token, "peek", { sessionRef: parent })).result.session.sessionId).toBe(parent);
      expect((await rpc(token, "ask", { to: parent, question: "hello", waitMs: 500 })).result.answer).toBe("reply to hello");
      expect((await rpc(token, "spawn", { prompt: "more" })).error.message).toMatch(/cannot spawn/);
      for (const [method, params] of [
        ["ask", { fromSessionId: parent, question: "hello", to: parent }],
        ["peek", { viewerSessionId: parent, sessionRef: child }],
        ["spawn", { parentSessionId: parent, prompt: "more" }],
      ] as const) expect((await rpc(token, method, params)).error.message).toBe("Cannot act as another session");
      for (const path of ["/sessions", `/sessions/${parent}/abort`, `/sessions/${parent}/prompt`, "/rpc"]) {
        expect((await post(path, token, { method: "sessions.create" })).status).toBe(403);
      }
      await daemon.mesh.close();
      expect(() => daemon.createManagedSession({ cwd: dir })).toThrow(/closed/);
      const [failedId, failedToken] = [...tokens.entries()].at(-1)!;
      expect((await post(`/sessions/${failedId}/abort`, daemon.authToken, {})).status).toBe(404);
      expect((await post("/rpc", failedToken, { method: "sessions.list" })).status).toBe(401);
    } finally { await daemon.close(); }
  });

  it.each(["true", "false"])("parses explicit boolean CLI flags (%s)", async value => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ result: {} }));
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const flags = { url: "http://localhost", token: "example" };
      await sessionCommand(["ask", "peer", "question"], { ...flags, urgent: value });
      await sessionCommand(["spawn", "task"], { ...flags, "no-report-back": value });
      const params = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).params);
      expect(params[0].urgent).toBe(value === "true");
      expect(params[1].reportBack).toBe(value === "false");
      await expect(sessionCommand(["ask"], { urgent: "maybe" })).rejects.toThrow("--urgent expects true or false");
    } finally { fetchSpy.mockRestore(); output.mockRestore(); }
  });

  it("inherits parent sandboxMode and blocks sandbox weakening or cwd escape via scoped token", async () => {
    const dir = temp();
    const childDir = path.join(dir, "sub");
    fs.mkdirSync(childDir, { recursive: true });
    const outsideDir = temp();
    const escapeLink = path.join(dir, "escape");
    fs.symlinkSync(outsideDir, escapeLink);
    const fileInDir = path.join(dir, "file.txt");
    fs.writeFileSync(fileInDir, "x");
    const linkParentRoot = temp();
    const symlinkedParentDir = path.join(linkParentRoot, "ws-link");
    fs.symlinkSync(dir, symlinkedParentDir);
    const tokens = new Map<string, string>();
    const seenModes = new Map<string, string | undefined>();
    const seenCwds = new Map<string, string>();
    const daemon = new OnlyLoopsDaemon({
      sessionsRoot: temp(),
      defaultSandboxMode: "workspace-write",
      factory: {
        createSession: spec => {
          if (spec.sessionToken) tokens.set(spec.sessionId, spec.sessionToken);
          seenModes.set(spec.sessionId, spec.sandboxMode);
          seenCwds.set(spec.sessionId, spec.cwd);
          return kernel(spec.sessionId, spec.sessionDir) as unknown as OnlyLoopsKernel;
        },
      },
    });
    try {
      const { url } = await daemon.listenTcp();
      const rpc = (token: string, params: object) =>
        fetch(`${url}/rpc`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "sessions.spawn", params }),
        }).then(r => r.json());

      // Parent inherits daemon default ("workspace-write")
      const parent = daemon.createManagedSession({ cwd: dir }).sessionId;
      const parentToken = tokens.get(parent)!;
      expect(seenModes.get(parent)).toBe("workspace-write");

      // Scoped token cannot weaken sandboxMode or escape parent cwd (including via symlink)
      expect((await rpc(parentToken, { prompt: "x", sandboxMode: "off" })).error.message).toMatch(/weaken sandboxMode/);
      expect((await rpc(parentToken, { prompt: "x", cwd: outsideDir })).error.message).toMatch(/outside its cwd/);
      expect((await rpc(parentToken, { prompt: "x", cwd: "./escape" })).error.message).toMatch(/outside its cwd/);
      expect((await rpc(parentToken, { prompt: "x", cwd: "./missing" })).error.message).toMatch(/existing directory/);
      expect((await rpc(parentToken, { prompt: "x", cwd: "./file.txt" })).error.message).toMatch(/existing directory/);

      // Tightening to read-only and spawning inside a subdir is allowed
      const strictChild = (await rpc(parentToken, { prompt: "x", cwd: childDir, sandboxMode: "read-only", reportBack: false })).result.sessionId;
      expect(seenModes.get(strictChild)).toBe("read-only");
      expect(seenCwds.get(strictChild)).toBe(fs.realpathSync(childDir));

      // Symlinked parent cwd still accepts canonical subdirectory path
      const symParent = daemon.createManagedSession({ cwd: symlinkedParentDir }).sessionId;
      const symParentToken = tokens.get(symParent)!;
      const symChild = (await rpc(symParentToken, { prompt: "x", cwd: fs.realpathSync(childDir), reportBack: false })).result.sessionId;
      expect(seenCwds.get(symChild)).toBe(fs.realpathSync(childDir));

      // Explicit stricter parent ("read-only") is inherited by child when omitted
      const roParent = daemon.createManagedSession({ cwd: dir, sandboxMode: "read-only" }).sessionId;
      const roParentToken = tokens.get(roParent)!;
      expect((await rpc(roParentToken, { prompt: "x", sandboxMode: "workspace-write" })).error.message).toMatch(/weaken sandboxMode/);
      const roChild = (await rpc(roParentToken, { prompt: "x", reportBack: false })).result.sessionId;
      expect(seenModes.get(roChild)).toBe("read-only");
    } finally {
      await daemon.close();
    }
  });

  it("routes daemon RPCs and dispatches the child report through the host", async () => {
    const dir = temp();
    const host = kernel("host", dir);
    const daemon = new OnlyLoopsDaemon({ sessionsRoot: dir,
      factory: { createSession: spec => kernel(spec.sessionId, spec.sessionDir) as unknown as OnlyLoopsKernel },
      meshOptions: { dispatchTurn: (_id, prompt) => host.run(prompt) },
    });
    try {
      const { url } = await daemon.listenTcp();
      async function rpc(method: string, params: object = {}) {
        const response = await fetch(`${url}/rpc`, { method: "POST", headers: { authorization: `Bearer ${daemon.authToken}` },
          body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: `sessions.${method}`, params }) });
        const envelope = await response.json(); expect(envelope.error).toBeUndefined(); return envelope.result;
      }
      const { sessionId } = await rpc("create", { cwd: dir });
      const child = await rpc("spawn", { parentSessionId: sessionId, name: "worker", prompt: "start" });
      expect(host.run).toHaveBeenCalledWith(expect.stringContaining("reply to start"));
      expect((await rpc("list")).sessions[1]).toMatchObject({ sessionId: child.sessionId, name: "worker", parentId: sessionId });
      expect(await rpc("ask", { fromSessionId: sessionId, to: "worker", question: "hello", waitMs: 100 })).toMatchObject({ status: "answered", answer: "reply to hello" });
      expect((await rpc("peek", { sessionRef: "worker", turns: 1 })).turns).toEqual([{ prompt: "hello", answer: "reply to hello" }]);
    } finally { await daemon.close(); }
  });
});
