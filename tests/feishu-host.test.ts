import { currentText } from "./feishu-input.js";
import { createDelivery, upgradeContextModule, withUpgradeContext } from "../scripts/feishu-host/upgrade-notify.mjs";
import { finishUpgrade, outbox, readUpgrade, resultPath } from "../scripts/feishu-host/upgrade-state.mjs";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertValidVersionId,
  clearReloadSignal,
  commitCurrent,
  pruneReleases,
  readReloadSignal,
  requestReload,
  resolveCurrentRelease,
  rollbackCurrent,
  stageRelease,
} from "../scripts/feishu-host/release.mjs";
import { createReloadableWorker } from "../scripts/feishu-host/worker.mjs";
import { ApprovalGate, FeishuSessionBridge } from "../src/index.js";
import { TurnBoundaryReloader } from "../scripts/feishu-host/reloader.mjs";
import { runReloadCli } from "../scripts/feishu-host/reload-cli.mjs";
import { HOST_READY_MARKER, startSupervisor } from "../scripts/feishu-host/supervisor.mjs";

const tempDirs: string[] = [];
function makeTempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeRepo(marker: string) {
  const repo = makeTempDir("onlyloops-repo-");
  fs.mkdirSync(path.join(repo, "dist"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "onlyloops", type: "module" }));
  fs.writeFileSync(
    path.join(repo, "dist", "index.js"),
    `export const MARKER = ${JSON.stringify(marker)};
export class OnlyLoopsKernel {}
export class FeishuSessionBridge {}
export class LarkCliMessenger {}
`,
  );
  return repo;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("feishu-host release manager", () => {
  it("stages immutable releases, switches current/previous atomically, rolls back, and prunes old unpinned releases", () => {
    const hostHome = makeTempDir("onlyloops-host-");
    const repo = makeFakeRepo("v1");

    const r1 = stageRelease({ repoDir: repo, hostHome, versionId: "rel-1", skipBuild: true, keep: 2 });
    commitCurrent(hostHome, r1.id);
    expect(resolveCurrentRelease(hostHome)?.id).toBe("rel-1");

    fs.writeFileSync(path.join(repo, "dist", "index.js"), "export const v = 2;\n");
    const r2 = stageRelease({ repoDir: repo, hostHome, versionId: "rel-2", skipBuild: true, keep: 2 });
    commitCurrent(hostHome, r2.id);
    expect(resolveCurrentRelease(hostHome)?.id).toBe("rel-2");

    const r3 = stageRelease({ repoDir: repo, hostHome, versionId: "rel-3", skipBuild: true, keep: 2 });
    const r4 = stageRelease({ repoDir: repo, hostHome, versionId: "rel-4", skipBuild: true, keep: 2 });
    pruneReleases(hostHome, 2);

    // Pinned current (rel-2) and previous (rel-1) must survive pruning even when older than keep=2
    const remaining = fs.readdirSync(path.join(hostHome, "releases"));
    expect(remaining).toContain("rel-1");
    expect(remaining).toContain("rel-2");
    expect(remaining).toContain(r4.id);
    expect(remaining.length).toBeGreaterThanOrEqual(3);
    void r3;

    const rolled = rollbackCurrent(hostHome);
    expect(rolled?.id).toBe("rel-1");
    expect(resolveCurrentRelease(hostHome)?.id).toBe("rel-1");

    requestReload(hostHome, { version: "rel-4", entry: r4.entry, mode: "hot" });
    expect(readReloadSignal(hostHome)?.version).toBe("rel-4");
    clearReloadSignal(hostHome);
    expect(readReloadSignal(hostHome)).toBeUndefined();
  });

  it("supports reload-cli bootstrap (--init) and subsequent hot/cold reload signals", () => {
    const hostHome = makeTempDir("onlyloops-cli-host-");
    const repo = makeFakeRepo("cli-v1");

    const init = runReloadCli(["--repo", repo, "--host-home", hostHome, "--version", "v1", "--skip-build", "--init"]);
    expect(init.initialized).toBe(true);
    expect(init.signal).toBeUndefined();
    expect(resolveCurrentRelease(hostHome)?.id).toBe("v1");

    const hot = runReloadCli(["--repo", repo, "--host-home", hostHome, "--version", "v2", "--skip-build"]);
    expect(hot.initialized).toBe(false);
    expect(hot.signal?.mode).toBe("hot");
    expect(hot.signal?.version).toBe("v2");
    expect(readReloadSignal(hostHome)?.version).toBe("v2");
  });

  it("rejects path traversal and unsafe version IDs", () => {
    const hostHome = makeTempDir("onlyloops-sec-host-");
    const repo = makeFakeRepo("sec");
    for (const bad of ["../escape", "a/b", "a\\b", ".hidden", "-dash", ""]) {
      expect(() => assertValidVersionId(bad)).toThrow();
      expect(() => stageRelease({ repoDir: repo, hostHome, versionId: bad, skipBuild: true })).toThrow();
      expect(() => commitCurrent(hostHome, bad)).toThrow();
      expect(() => requestReload(hostHome, { version: bad, entry: "/tmp/x", mode: "hot" })).toThrow();
    }
  });
});

describe("reloadable Feishu worker", () => {
  it.each([0, 20])("cancels queued reloads and shares one shutdown with limit %i", async maxHotReloads => {
    const home = makeTempDir("worker-");
    const stage = (versionId: string) => stageRelease({ repoDir: makeFakeRepo(versionId), hostHome: home, versionId, skipBuild: true });
    commitCurrent(home, stage("old").id);
    const hot = stage("hot");
    const cold = stage("cold");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const close = vi.fn();
    const createRuntime = vi.fn(async () => ({ close, bridge: { async waitForBackgroundTasks() {},
      handleMessage() { started.resolve(); return finish.promise; } } }));
    const worker = await createReloadableWorker({ hostHome: home, initialModule: {}, initialVersion: "old", maxHotReloads, createRuntime });
    const turn = worker.handleMessage({});
    await started.promise;
    requestReload(home, { version: hot.id, entry: hot.entry });
    worker.poll();
    commitCurrent(home, cold.id);
    const closing = worker.close();
    expect(worker.close()).toBe(closing);
    expect(close).not.toHaveBeenCalled();
    finish.resolve();
    await Promise.all([turn, closing]);
    expect(close).toHaveBeenCalledOnce();
    expect(createRuntime).toHaveBeenCalledOnce();
    expect(resolveCurrentRelease(home)?.id).toBe("cold");
    expect(readReloadSignal(home)).toBeUndefined();
  });

  it("disposes an incompatible candidate and keeps the current bridge usable", async () => {
    const home = makeTempDir("worker-");
    const stage = (versionId: string) => stageRelease({ repoDir: makeFakeRepo(versionId), hostHome: home, versionId, skipBuild: true });
    commitCurrent(home, stage("good").id);
    const next = stage("bad");
    const closed: string[] = [];
    const onError = vi.fn();
    const worker = await createReloadableWorker({
      hostHome: home, initialModule: { MARKER: "good" }, initialVersion: "good", onError,
      async createRuntime({ MARKER }: { MARKER: string }) {
        return {
          bridge: MARKER === "bad" ? {} : { async waitForBackgroundTasks() {}, handleMessage: () => MARKER },
          close() { closed.push(MARKER); },
        };
      },
    });
    requestReload(home, { version: next.id, entry: next.entry });
    worker.poll();
    expect(await worker.handleMessage({})).toBe("good");
    expect(onError).toHaveBeenCalledOnce();
    expect(resolveCurrentRelease(home)?.id).toBe("good");
    expect(closed).toEqual(["bad"]);
    await worker.close();
  });

  it.each(["message", "button"])("waits for the final %s card before replacing the runtime", async kind => {
    const home = makeTempDir("worker-");
    const stage = (versionId: string) => stageRelease({ repoDir: makeFakeRepo(versionId), hostHome: home, versionId, skipBuild: true });
    commitCurrent(home, stage("old").id);
    const next = stage("new");
    const writing = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    const closed: string[] = [];
    let sessionId = "";
    let turnCount = 0;
    const worker = await createReloadableWorker({
      hostHome: home, initialModule: { MARKER: "old" }, initialVersion: "old",
      async createRuntime(mod: { MARKER: string }) {
        const bridge = new FeishuSessionBridge({
          gate: new ApprovalGate(), nativeCot: false, reactions: false,
          messenger: { async sendCard(_chat, card) {
            if (JSON.stringify(card).includes("onlyloops_final") && (kind !== "button" || turnCount >= 2)) {
              writing.resolve();
              await sent.promise;
            }
            return kind === "button" && turnCount === 1 ? "opt-card" : "card";
          }, replyCard: async () => "card", async patchCard() {} },
          createSession(id) {
            sessionId = id;
            return {
              subscribe: () => () => {},
              abort() {},
              run: async () => ({ text: kind === "button" && ++turnCount === 1 ? "**Pick**\nOptions: Deploy" : "done", stopReason: "completed" }),
            };
          },
        });
        return { bridge, close() { closed.push(mod.MARKER); } };
      },
    });
    let run;
    if (kind === "button") {
      await worker.handleMessage({ chatId: "chat", senderType: "user", text: "prepare" });
      const toast = await worker.handleCardCallback({ event: { context: { open_message_id: "opt-card" }, operator: { open_id: "user" },
        action: { value: { kind: "reply_option", sessionId, label: "Deploy" } } } });
      expect(toast.toast.type).toBe("info");
    } else run = worker.handleMessage({ chatId: "chat", text: "Deploy" });
    await writing.promise;
    requestReload(home, { version: next.id, entry: next.entry });
    worker.poll();
    expect(readReloadSignal(home)).toBeUndefined();
    expect(resolveCurrentRelease(home)?.id).toBe("old");
    expect(closed).toEqual([]);
    sent.resolve();
    await run;
    await vi.waitFor(() => expect(worker.version).toBe("new"));
    expect(resolveCurrentRelease(home)?.id).toBe("new");
    expect(closed).toEqual(["old"]);
    await worker.close();
    expect(closed).toEqual(["old", "new"]);
  });
});

describe("TurnBoundaryReloader", () => {
  const validMod = (tag: string) => ({
    tag,
    OnlyLoopsKernel: class {},
    FeishuSessionBridge: class {},
    LarkCliMessenger: class {},
  });

  it("makes concurrent turns wait for a second activation queued during cold escalation", async () => {
    const cold = Promise.withResolvers<void>();
    const loaded = Promise.withResolvers<void>();
    const activating = Promise.withResolvers<void>();
    const loader = new TurnBoundaryReloader({ initialVersion: "old", initialModule: validMod("old"),
      onColdRestartNeeded: () => cold.promise, loadModule: async () => validMod("next"),
      async onReloaded() { activating.resolve(); await loaded.promise; },
    });
    loader.scheduleReload({ mode: "cold", version: "cold", entry: "test" });
    const turns = Promise.all([loader.beginTurn(), loader.beginTurn()]);
    loader.scheduleReload({ version: "next", entry: "test" });
    cold.resolve();
    await activating.promise;
    expect(loader.activeTurns).toBe(0);
    loaded.resolve();
    const ready = await turns;
    expect(ready.map(t => t.version)).toEqual(["next", "next"]);
    for (const turn of ready) turn.release();
  });

  it("retains the previous runtime when activation fails after a successful import", async () => {
    const original = validMod("old");
    const reloader = new TurnBoundaryReloader({
      initialVersion: "old", initialModule: original, loadModule: async () => validMod("new"),
      onReloaded() { throw new Error("activation failed"); },
    });
    reloader.scheduleReload({ version: "new", entry: "test" });
    await reloader.applyPending();
    expect(reloader.currentModule).toBe(original);
    expect(reloader.currentVersion).toBe("old");
    expect(reloader.hotReloadCount).toBe(0);
  });

  it("defers reload while a turn is active and swaps cleanly before the next turn", async () => {
    const reloaded: string[] = [];
    const reloader = new TurnBoundaryReloader({
      initialVersion: "v1",
      initialModule: validMod("v1"),
      loadModule: async (_entry, ver) => validMod(ver),
      onReloaded: ({ version }) => { reloaded.push(version); },
    });

    const turn1 = await reloader.beginTurn();
    expect(turn1.version).toBe("v1");
    expect(reloader.activeTurns).toBe(1);

    // Mid-turn reload request must not interrupt turn1
    reloader.scheduleReload({ version: "v2", entry: "/fake/v2/index.js", mode: "hot" });
    expect(reloader.currentVersion).toBe("v1");
    expect(reloader.pendingVersion).toBe("v2");

    turn1.release();
    // Next turn awaits pending reload before starting
    const turn2 = await reloader.beginTurn();
    expect(turn2.version).toBe("v2");
    expect((turn2.module as { tag: string }).tag).toBe("v2");
    expect(reloaded).toEqual(["v2"]);
    turn2.release();
  });

  it("keeps the last working module if dynamic import or export validation fails", async () => {
    const errors: unknown[] = [];
    const reloader = new TurnBoundaryReloader({
      initialVersion: "v1",
      initialModule: validMod("v1"),
      loadModule: async (_entry, ver) => {
        if (ver === "bad-throw") throw new Error("syntax error");
        return { broken: true };
      },
      onError: (err) => { errors.push(err); },
    });

    reloader.scheduleReload({ version: "bad-throw", entry: "/bad/1", mode: "hot" });
    await reloader.applyPending();
    expect(reloader.currentVersion).toBe("v1");

    reloader.scheduleReload({ version: "bad-exports", entry: "/bad/2", mode: "hot" });
    await reloader.applyPending();
    expect(reloader.currentVersion).toBe("v1");
    expect(errors).toHaveLength(2);
  });

  it("escalates to cold restart on explicit cold mode or after maxHotReloads", async () => {
    const coldEvents: Array<{ version: string; reason: string }> = [];
    const reloader = new TurnBoundaryReloader({
      initialVersion: "v1",
      initialModule: validMod("v1"),
      maxHotReloads: 1,
      loadModule: async (_entry, ver) => validMod(ver),
      onColdRestartNeeded: (info) => { coldEvents.push({ version: info.version, reason: info.reason }); },
    });

    reloader.scheduleReload({ version: "v2", entry: "/v2", mode: "hot" });
    await reloader.applyPending();
    expect(reloader.currentVersion).toBe("v2");
    expect(reloader.hotReloadCount).toBe(1);

    reloader.scheduleReload({ version: "v3", entry: "/v3", mode: "hot" });
    await reloader.applyPending();
    expect(coldEvents).toEqual([{ version: "v3", reason: "max_hot_reloads_reached" }]);

    reloader.scheduleReload({ version: "v4", entry: "/v4", mode: "cold" });
    await reloader.applyPending();
    expect(coldEvents[1]).toEqual({ version: "v4", reason: "explicit_cold_request" });
  });
});

describe("feishu-host supervisor", () => {
  it("rolls back automatically to previous release when a candidate exits before ready", async () => {
    const hostHome = makeTempDir("onlyloops-sup-");
    const repo = makeFakeRepo("v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v1", skipBuild: true });
    commitCurrent(hostHome, "v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v2-bad", skipBuild: true });

    const events: Array<Record<string, unknown>> = [];
    const procs: Array<EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>; version: string }> = [];

    const spawnMock = vi.fn((_cmd: string, _args: string[], opts: { env: Record<string, string> }) => {
      const proc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn((sig?: string) => {
          if (sig === "SIGUSR1" || sig === "SIGTERM") {
            queueMicrotask(() => proc.emit("exit", 0, sig));
          }
        }),
        version: opts.env.ONLYLOOPS_RELEASE_VERSION!,
      });
      procs.push(proc);
      queueMicrotask(() => {
        if (proc.version === "v2-bad") {
          proc.emit("exit", 1, null);
        } else {
          proc.stdout.write(`${HOST_READY_MARKER} version=${proc.version}\n`);
        }
      });
      return proc;
    });

    const sup = startSupervisor({
      hostHome,
      workerScript: "/fake/worker.mjs",
      spawn: spawnMock as never,
      forwardOutput: false,
      pollIntervalMs: 50,
      minBackoffMs: 20,
      readyTimeoutMs: 500,
      log: () => {},
      onEvent: (ev) => { events.push(ev); },
    });

    try {
      // Wait for initial v1 worker to become ready
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === "ready" && e.version === "v1")).toBe(true);
      });

      // Trigger cold swap to bad candidate v2-bad
      sup.triggerColdSwap("v2-bad");

      // Supervisor should drain v1, spawn v2-bad, detect crash before ready, roll back to v1, and reach ready again
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === "rollback" && e.failedVersion === "v2-bad" && e.restoredVersion === "v1")).toBe(true);
        expect(events.filter((e) => e.type === "ready" && e.version === "v1").length).toBeGreaterThanOrEqual(2);
      });
      expect(resolveCurrentRelease(hostHome)?.id).toBe("v1");
    } finally {
      sup.stop();
    }
  });

  it("preserves last known-good previous across overlapping unready cold swaps, escalates SIGTERM to SIGKILL, and handles spawn errors", async () => {
    const hostHome = makeTempDir("onlyloops-sup-edge-");
    const repo = makeFakeRepo("v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v1", skipBuild: true });
    commitCurrent(hostHome, "v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v2-hang", skipBuild: true });
    stageRelease({ repoDir: repo, hostHome, versionId: "v3-enoent", skipBuild: true });

    const events: Array<Record<string, unknown>> = [];
    const signalsSent: Array<{ version: string; signal: string }> = [];

    const spawnMock = vi.fn((_cmd: string, _args: string[], opts: { env: Record<string, string> }) => {
      const version = opts.env.ONLYLOOPS_RELEASE_VERSION!;
      const proc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn((sig?: string) => {
          signalsSent.push({ version, signal: sig ?? "" });
          if (version === "v2-hang" && (sig === "SIGUSR1" || sig === "SIGTERM")) {
            // Ignore SIGUSR1 and SIGTERM to verify drain -> SIGTERM -> SIGKILL escalation
            return;
          }
          if (sig === "SIGUSR1" || sig === "SIGTERM" || sig === "SIGKILL") {
            queueMicrotask(() => proc.emit("exit", sig === "SIGKILL" ? null : 0, sig));
          }
        }),
      });
      queueMicrotask(() => {
        if (version === "v3-enoent") {
          proc.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
        } else if (version === "v1") {
          proc.stdout.write(`${HOST_READY_MARKER} version=v1\n`);
        }
        // v2-hang intentionally never prints ready
      });
      return proc;
    });

    const sup = startSupervisor({
      hostHome,
      workerScript: "/fake/worker.mjs",
      spawn: spawnMock as never,
      forwardOutput: false,
      pollIntervalMs: 50,
      minBackoffMs: 20,
      readyTimeoutMs: 60,
      drainTimeoutMs: 40,
      killGraceMs: 30,
      log: () => {},
      onEvent: (ev) => { events.push(ev); },
    });

    try {
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === "ready" && e.version === "v1")).toBe(true);
      });

      // Cold swap to v2-hang (never becomes ready), then overlap with v3-enoent (spawn error)
      sup.triggerColdSwap("v2-hang");
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === "spawn" && e.version === "v2-hang")).toBe(true);
      });
      sup.triggerColdSwap("v3-enoent");

      await vi.waitFor(() => {
        expect(signalsSent.some((s) => s.version === "v2-hang" && s.signal === "SIGKILL")).toBe(true);
        expect(events.some((e) => e.type === "spawn_error" && e.version === "v3-enoent")).toBe(true);
        expect(events.some((e) => e.type === "rollback" && e.failedVersion === "v3-enoent" && e.restoredVersion === "v1")).toBe(true);
        expect(events.filter((e) => e.type === "ready" && e.version === "v1").length).toBeGreaterThanOrEqual(2);
      });
      expect(resolveCurrentRelease(hostHome)?.id).toBe("v1");
    } finally {
      sup.stop();
    }
  });
});

describe("upgrade receipts", () => {
  function fixture() {
    const home = makeTempDir("upgrade-");
    const repo = makeFakeRepo("B");
    const args = ["--repo", repo, "--host-home", home, "--skip-build"];
    runReloadCli([...args, "--version", "A", "--init"]);
    const request = (...flags: string[]) => runReloadCli([...args, "--version", "B", "--chat", "oc_room", "--reply-to", "om_anchor", ...flags]);
    const messenger = { replyCard: vi.fn(async () => "reply"), sendCard: vi.fn(async () => "send") };
    const errors = vi.fn();
    const worker = (options = {}) => createReloadableWorker({ hostHome: home, initialModule: {}, initialVersion: "A",
      messenger, onError: errors, pollIntervalMs: 60_000,
      createRuntime: async () => ({ bridge: { async waitForBackgroundTasks() {} }, close() {} }), ...options });
    return { home, args, request, messenger, errors, worker };
  }

  it("routes CLI overrides independently and suppresses stale start cards", async () => {
    const { home, args, messenger, errors } = fixture();
    vi.stubEnv("ONLYLOOPS_CHAT_ID", "oc_origin");
    vi.stubEnv("ONLYLOOPS_REPLY_TO_MESSAGE_ID", "om_old");
    try {
      runReloadCli([...args, "--version", "B", "--chat", "oc_new", "--announce-start"]);
      const job = readUpgrade(home);
      expect(job.replyTo).toBeUndefined();
      finishUpgrade(home, job, "activated", "B");
      await createDelivery(home, messenger, errors, "zh-CN")();
      expect(messenger.sendCard).toHaveBeenCalledOnce();
      expect(messenger.sendCard).toHaveBeenCalledWith("oc_new", expect.anything(), { uuid: job.requestId });
      expect(messenger.replyCard).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("waits for another chat beyond the delivery lifetime and still sends once", async () => {
    const { home, request, worker, messenger, errors } = fixture();
    const busy = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const host = await worker({ createRuntime: async () => ({ close() {}, bridge: {
      async waitForBackgroundTasks() {}, handleMessage() { started.resolve(); return busy.promise; },
    } }) });
    const turn = host.handleMessage({ chatId: "oc_other" });
    await started.promise;
    try {
      request();
      const record = readUpgrade(home);
      fs.writeFileSync(path.join(home, "pending-notify.json"), JSON.stringify({ ...record, createdAt: Date.now() - 3_600_000 }));
      host.markReady();
      expect(errors).toHaveBeenCalledOnce();
      expect(host.version).toBe("A");
      expect(messenger.replyCard).not.toHaveBeenCalled();
      busy.resolve();
      await turn;
      await vi.waitFor(() => expect(messenger.replyCard).toHaveBeenCalledOnce());
      expect(host.version).toBe("B");
    } finally { busy.resolve(); await host.close(); }
  });

  it("recovers after clearing the signal and publishes only after updating worker.version", async () => {
    const { home, request, worker, messenger, errors } = fixture();
    const id = request().signal.requestId;
    clearReloadSignal(home);
    expect(() => request()).toThrow(/pending/);
    const seen: string[] = [];
    const host = await worker({ onActivated: () => seen.push(host.version) });
    try {
      host.markReady();
      host.poll();
      await vi.waitFor(() => expect(seen).toEqual(["B"]));
      expect(messenger.replyCard).toHaveBeenCalledWith("om_anchor", expect.anything(), { uuid: id, replyInThread: true });
      expect(messenger.replyCard).toHaveBeenCalledOnce();
      expect(errors).not.toHaveBeenCalled();
      expect(readUpgrade(home)).toBeUndefined();
    } finally { await host.close(); }
  });

  it("keeps the old version on import failure and reports exactly once", async () => {
    const { home, request, worker, messenger } = fixture();
    request();
    fs.rmSync(path.join(home, "releases/B/dist/index.js"));
    const host = await worker();
    try {
      host.markReady();
      await vi.waitFor(() => expect(messenger.replyCard).toHaveBeenCalledOnce());
      expect(host.version).toBe("A");
      expect(JSON.stringify(messenger.replyCard.mock.calls)).toContain("upgrade failed");
    } finally { await host.close(); }
  });

  it("retains the request ID across automatic cold escalation", async () => {
    const { home, worker, request, messenger } = fixture();
    const { requestId } = request().signal;
    const host = await worker({ maxHotReloads: 0 });
    try {
      host.markReady();
      expect(readReloadSignal(home)).toMatchObject({ requestId, mode: "cold" });
      expect(readUpgrade(home)).toMatchObject({ requestId, phase: "cold" });
      expect(messenger.replyCard).not.toHaveBeenCalled();
    } finally { await host.close(); }
  });

  it("preserves the original turn anchor across steering and isolates parallel chats", async () => {
    const entered = Promise.withResolvers<void>();
    const steered = Promise.withResolvers<void>();
    const contexts: Record<string, string>[] = [];
    const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(), nativeCot: false, reactions: false,
      withTurnContext: withUpgradeContext,
      messenger: { sendCard: async () => "card", replyCard: async () => "card", patchCard: async () => {} },
      createSession: () => ({ subscribe: () => () => {}, abort() {}, steer() { steered.resolve(); },
        async run(input) {
          if (currentText(input) === "first") { entered.resolve(); await steered.promise; }
          contexts.push(upgradeContextModule.beforeBash({ env: {} }).request.env);
          return { text: "done", stopReason: "completed" };
        } }),
    });
    const first = bridge.handleMessage({ chatId: "oc_one", messageId: "om_first", threadId: "t", text: "first" });
    await entered.promise;
    await bridge.handleMessage({ chatId: "oc_two", messageId: "om_other", text: "other" });
    await bridge.handleMessage({ chatId: "oc_one", messageId: "om_second", threadId: "t", text: "upgrade" });
    await first;
    expect(contexts).toEqual([
      { ONLYLOOPS_CHAT_ID: "oc_two", ONLYLOOPS_REPLY_TO_MESSAGE_ID: "om_other" },
      { ONLYLOOPS_CHAT_ID: "oc_one", ONLYLOOPS_REPLY_TO_MESSAGE_ID: "om_first" },
    ]);
  });

  it("starts TTL at completion, retries without blocking upgrades and only falls back on recall", async () => {
    const { home, request, messenger, errors, args } = fixture();
    const clock = vi.spyOn(Date, "now");
    try {
      const start = Date.now();
      const id = request().signal.requestId;
      clock.mockReturnValue(start + 3_600_000);
      finishUpgrade(home, readUpgrade(home), "failed", "A");
      const deliver = createDelivery(home, messenger, errors);
      messenger.replyCard
        .mockRejectedValueOnce(new Error("timeout; trace=230011"))
        .mockRejectedValueOnce(new Error("parent message not found in local cache"))
        .mockRejectedValueOnce(Object.assign(new Error("localized diagnostic"), { feishuReason: "message_recalled" }));
      await Promise.all([deliver(), deliver()]);
      expect(messenger.replyCard).toHaveBeenCalledOnce();
      expect(messenger.sendCard).not.toHaveBeenCalled();
      runReloadCli([...args, "--version", "C", "--chat", "oc_other"]);
      clock.mockReturnValue(start + 3_605_000);
      await deliver();
      expect(messenger.sendCard).not.toHaveBeenCalled();
      clock.mockReturnValue(start + 3_610_000);
      await deliver();
      expect(messenger.sendCard).toHaveBeenCalledWith("oc_room", expect.anything(), { uuid: id });
      finishUpgrade(home, readUpgrade(home), "activated", "C");
      clock.mockReturnValue(start + 7_200_000);
      await deliver();
      expect(messenger.sendCard).toHaveBeenCalledOnce();
      expect(fs.readdirSync(outbox(home))).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it.each([false, true])("waits for the source worker on restart before pinning rollback (older previous: %s)", async older => {
    const { home, args, request, messenger, errors } = fixture();
    if (older) {
      runReloadCli([...args, "--version", "P", "--init"]);
      commitCurrent(home, "A");
    }
    const id = request("--cold").signal.requestId;
    const processes: Array<EventEmitter & { stdout: PassThrough; kill: ReturnType<typeof vi.fn>; version: string }> = [];
    vi.useFakeTimers();
    const sup = startSupervisor({ hostHome: home, workerScript: "fake", pollIntervalMs: 10, log: vi.fn(), forwardOutput: false,
      spawn(_cmd, _args, { env }) {
        const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: vi.fn(), version: env.ONLYLOOPS_RELEASE_VERSION });
        processes.push(proc);
        return proc;
      },
    });
    try {
      const first = processes[0]!;
      await vi.advanceTimersByTimeAsync(50);
      expect(first.kill).not.toHaveBeenCalled();
      expect(resolveCurrentRelease(home)?.id).toBe("A");
      expect(readReloadSignal(home)?.requestId).toBe(id);
      first.stdout.write(`${HOST_READY_MARKER}\n`);
      await vi.advanceTimersByTimeAsync(20);
      expect(first.kill).toHaveBeenCalledWith("SIGUSR1");
      first.emit("exit", 0);
      await vi.advanceTimersByTimeAsync(110);
      expect(processes[1]?.version).toBe("B");
      processes[1]!.emit("exit", 1);
      await vi.advanceTimersByTimeAsync(210);
      expect(processes[2]?.version).toBe("A");
      expect(readUpgrade(home)?.phase).toBe("rolling_back");
      processes[2]!.stdout.write(`${HOST_READY_MARKER}\n`);
      const result = JSON.parse(fs.readFileSync(resultPath(home, id), "utf8"));
      expect(result).toMatchObject({ status: "rolled_back", runningVersion: "A" });
      await createDelivery(home, messenger, errors)();
      expect(messenger.replyCard).toHaveBeenCalledOnce();
    } finally { sup.stop(); vi.useRealTimers(); }
  });

  it("retries terminal archival without a restart or another activation", async () => {
    const { home, args, request, worker, messenger } = fixture();
    const id = request().signal.requestId;
    fs.writeFileSync(outbox(home), "temporarily unavailable");
    const activated = vi.fn();
    const host = await worker({ onActivated: activated });
    try {
      host.markReady();
      await vi.waitFor(() => expect(host.version).toBe("B"));
      expect(readUpgrade(home)).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(resultPath(home, id), "utf8"))).toMatchObject({ status: "activated", requestId: id });
      expect(messenger.replyCard).not.toHaveBeenCalled();
      const next = runReloadCli([...args, "--version", "C", "--chat", "oc_next"]);
      host.poll();
      await vi.waitFor(() => expect(host.version).toBe("C"));
      expect(activated).toHaveBeenCalledTimes(2);
      expect(readUpgrade(home)).toBeUndefined();
      expect(messenger.sendCard).not.toHaveBeenCalled();
      fs.unlinkSync(outbox(home));
      host.poll();
      await vi.waitFor(() => {
        expect(messenger.replyCard).toHaveBeenCalledOnce();
        expect(messenger.sendCard).toHaveBeenCalledOnce();
      });
      host.poll();
      expect(messenger.replyCard).toHaveBeenCalledWith("om_anchor", expect.anything(), { uuid: id, replyInThread: true });
      expect(messenger.sendCard).toHaveBeenCalledWith("oc_next", expect.anything(), { uuid: next.signal.requestId });
      expect(fs.readdirSync(outbox(home))).toEqual([]);
      expect(activated).toHaveBeenCalledTimes(2);
    } finally { await host.close(); }
  });

  it.each(["activated", "rolled_back", "rollback_failed", "commit_error"])("waits for supervised readiness: %s", async outcome => {
    const { home, request, messenger, errors } = fixture();
    const processes: Array<EventEmitter & { stdout: PassThrough; kill: ReturnType<typeof vi.fn> }> = [];
    const sup = startSupervisor({ hostHome: home, workerScript: "fake", pollIntervalMs: 10, log: vi.fn(), forwardOutput: false,
      spawn() {
        const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: vi.fn() });
        processes.push(proc);
        return proc;
      },
    });
    const ready = (i: number) => processes[i]!.stdout.write(`${HOST_READY_MARKER}\n`);
    try {
      ready(0);
      const id = request("--cold").signal.requestId;
      if (outcome === "commit_error") {
        fs.rmSync(path.join(home, "releases/B/dist/index.js"));
        await vi.waitFor(() => expect(readUpgrade(home)).toBeUndefined());
        expect(processes[0]!.kill).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(processes[0]!.kill).toHaveBeenCalledWith("SIGUSR1"));
        processes[0]!.emit("exit", 0);
        await vi.waitFor(() => expect(processes).toHaveLength(2));
        ready(0);
        expect(readUpgrade(home)?.phase).toBe("starting");
        if (outcome === "activated") ready(1);
        else {
          processes[1]!.emit("exit", 1);
          await vi.waitFor(() => expect(processes).toHaveLength(3));
          expect(readUpgrade(home)?.phase).toBe("rolling_back");
          if (outcome === "rolled_back") ready(2);
          else processes[2]!.emit("exit", 1);
        }
      }
      const result = JSON.parse(fs.readFileSync(resultPath(home, id), "utf8"));
      expect(result.status).toBe(outcome === "commit_error" ? "failed" : outcome);
      expect(resolveCurrentRelease(home)?.id).toBe(outcome === "activated" ? "B" : "A");
      const deliver = createDelivery(home, messenger, errors);
      await deliver(); await deliver();
      expect(messenger.replyCard).toHaveBeenCalledOnce();
    } finally { sup.stop(); }
  });
});
