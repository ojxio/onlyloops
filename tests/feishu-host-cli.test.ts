import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatHostStatus, inspectHostDeployment, requestHostReload } from "../src/feishu-host.js";
import {
  commitCurrent,
  readReloadSignal,
  resolveCurrentRelease,
  rollbackCurrent,
  stageRelease,
} from "../scripts/feishu-host/release.mjs";
import { runReloadCli } from "../scripts/feishu-host/reload-cli.mjs";
import { HOST_READY_MARKER, startSupervisor } from "../scripts/feishu-host/supervisor.mjs";
import { upgradeContextModule } from "../scripts/feishu-host/upgrade-notify.mjs";
import { readUpgrade } from "../scripts/feishu-host/upgrade-state.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeRepo(versionTag: string): string {
  const repo = makeTempDir(`onlyloops-repo-${versionTag}-`);
  fs.mkdirSync(path.join(repo, "dist"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts", "feishu-host"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "onlyloops", version: "0.2.2" }) + "\n");
  fs.writeFileSync(path.join(repo, "dist", "index.js"), `export const version = ${JSON.stringify(versionTag)};\n`);
  fs.writeFileSync(path.join(repo, "scripts", "feishu-host", "reload-cli.mjs"), "// fake reload-cli\n");
  return repo;
}

function writeSupervisorState(hostHome: string, opts: {
  pid: number;
  pidStartTime?: string;
  hostDir?: string;
  repoDir?: string;
  hostHomeOverride?: string;
}) {
  fs.mkdirSync(hostHome, { recursive: true });
  fs.writeFileSync(path.join(hostHome, "supervisor.pid"), `${opts.pid}\n`, { mode: 0o600 });
  fs.writeFileSync(
    path.join(hostHome, "supervisor.json"),
    JSON.stringify({
      schemaVersion: 1,
      pid: opts.pid,
      ...(opts.pidStartTime ? { pidStartTime: opts.pidStartTime } : {}),
      hostHome: opts.hostHomeOverride ?? fs.realpathSync(hostHome),
      ...(opts.hostDir ? { hostDir: opts.hostDir } : {}),
      ...(opts.repoDir ? { repoDir: opts.repoDir } : {}),
      startedAt: new Date().toISOString(),
    }, null, 2) + "\n",
    { mode: 0o600 },
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("supervisor PID cleanup and stale/reused PID handling", () => {
  it("writes supervisor.pid and supervisor.json on start and removes them on stop without clobbering a newer supervisor", async () => {
    const hostHome = makeTempDir("onlyloops-pid-clean-");
    const repo = makeFakeRepo("v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v1", skipBuild: true });
    commitCurrent(hostHome, "v1");

    const spawnMock = vi.fn(() => {
      const proc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn((sig?: string) => { queueMicrotask(() => proc.emit("exit", 0, sig ?? "SIGTERM")); }),
      });
      queueMicrotask(() => proc.stdout.write(`${HOST_READY_MARKER} version=v1\n`));
      return proc;
    });

    const sup1 = startSupervisor({
      hostHome,
      hostDir: path.join(repo, "scripts", "feishu-host"),
      repoDir: repo,
      workerScript: "/fake/worker.mjs",
      spawn: spawnMock as never,
      forwardOutput: false,
      pollIntervalMs: 50,
      log: () => {},
    });
    expect(fs.existsSync(path.join(hostHome, "supervisor.pid"))).toBe(true);
    expect(fs.existsSync(path.join(hostHome, "supervisor.json"))).toBe(true);
    const state = JSON.parse(fs.readFileSync(path.join(hostHome, "supervisor.json"), "utf8"));
    expect(state.pid).toBe(process.pid);
    expect(state.hostDir).toBe(fs.realpathSync(path.join(repo, "scripts", "feishu-host")));
    expect(state.repoDir).toBe(fs.realpathSync(repo));

    sup1.stop();
    expect(fs.existsSync(path.join(hostHome, "supervisor.pid"))).toBe(false);
    expect(fs.existsSync(path.join(hostHome, "supervisor.json"))).toBe(false);

    // If a newer supervisor replaces the PID files before the older instance stops, stop() must preserve the newer files.
    const sup2 = startSupervisor({
      hostHome,
      hostDir: path.join(repo, "scripts", "feishu-host"),
      repoDir: repo,
      workerScript: "/fake/worker.mjs",
      spawn: spawnMock as never,
      forwardOutput: false,
      pollIntervalMs: 50,
      log: () => {},
    });
    writeSupervisorState(hostHome, {
      pid: process.pid + 99999,
      pidStartTime: "999999",
      hostDir: path.join(repo, "scripts", "feishu-host"),
      repoDir: repo,
    });
    sup2.stop();
    expect(fs.readFileSync(path.join(hostHome, "supervisor.pid"), "utf8").trim()).toBe(String(process.pid + 99999));
    expect(JSON.parse(fs.readFileSync(path.join(hostHome, "supervisor.json"), "utf8")).pid).toBe(process.pid + 99999);
  });

  it("treats dead/stale PIDs and reused PIDs as non-supervisor-managed deployments", () => {
    const hostHome = makeTempDir("onlyloops-pid-stale-");
    const repo = makeFakeRepo("v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v1", skipBuild: true });
    commitCurrent(hostHome, "v1");
    writeSupervisorState(hostHome, {
      pid: 42424,
      pidStartTime: "10001",
      hostDir: path.join(repo, "scripts", "feishu-host"),
      repoDir: repo,
    });

    const stale = inspectHostDeployment({
      env: { ONLYLOOPS_HOST_HOME: hostHome },
      inspectProcess: () => ({ alive: false }),
    });
    expect(stale).toEqual({ kind: "none", reason: "stale_pid" });

    const reusedStart = inspectHostDeployment({
      env: { ONLYLOOPS_HOST_HOME: hostHome },
      inspectProcess: () => ({ alive: true, startTime: "20002", cmdline: "sleep 60" }),
    });
    expect(reusedStart).toEqual({ kind: "none", reason: "reused_pid" });

    const spawnMock = vi.fn();
    expect(requestHostReload({
      env: { ONLYLOOPS_HOST_HOME: hostHome },
      inspectProcess: () => ({ alive: true, startTime: "20002", cmdline: "sleep 60" }),
      spawn: spawnMock as never,
    })).toEqual({ status: "unmanaged", message: "Current deployment is not supervisor-managed." });
    expect(spawnMock).not.toHaveBeenCalled();

    // Legacy supervisor.pid without supervisor.json rejects an unrelated reused process cmdline.
    fs.unlinkSync(path.join(hostHome, "supervisor.json"));
    const reusedLegacy = inspectHostDeployment({
      env: { ONLYLOOPS_HOST_HOME: hostHome },
      inspectProcess: () => ({ alive: true, cmdline: "/usr/bin/python3 -m http.server" }),
    });
    expect(reusedLegacy).toEqual({ kind: "none", reason: "reused_pid" });
  });
});

describe("malformed release symlinks, meta.json, and deployment boundary validation", () => {
  function setupLiveDeployment() {
    const hostHome = makeTempDir("onlyloops-boundary-");
    const repo = makeFakeRepo("v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v1", skipBuild: true });
    commitCurrent(hostHome, "v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v2", skipBuild: true });
    commitCurrent(hostHome, "v2");
    writeSupervisorState(hostHome, {
      pid: 51515,
      pidStartTime: "7777",
      hostDir: path.join(repo, "scripts", "feishu-host"),
      repoDir: repo,
    });
    const deps = {
      env: { ONLYLOOPS_HOST_HOME: hostHome },
      inspectProcess: () => ({ alive: true, startTime: "7777" }),
    };
    return { hostHome, repo, deps };
  }

  it("reports valid deployment status and forwards reload non-blockingly using verified in-boundary paths", () => {
    const { hostHome, repo, deps } = setupLiveDeployment();
    const inspection = inspectHostDeployment(deps);
    expect(inspection.kind).toBe("active");
    if (inspection.kind !== "active") throw new Error("expected active");
    expect(formatHostStatus(inspection)).toContain("Supervisor: active");
    expect(formatHostStatus(inspection)).toContain("PID: 51515");
    expect(formatHostStatus(inspection)).toContain("Release: v2");
    expect(formatHostStatus(inspection)).toContain("Previous: v1");

    const unref = vi.fn();
    const spawnMock = vi.fn(() => Object.assign(new EventEmitter(), { unref, pid: 61616 }));
    const outcome = requestHostReload({ ...deps, spawn: spawnMock as never });
    expect(outcome.status).toBe("requested");
    expect(spawnMock).toHaveBeenCalledOnce();
    const [bin, args, opts] = spawnMock.mock.calls[0]!;
    expect(bin).toBe(process.execPath);
    expect(args).toEqual([
      fs.realpathSync(path.join(repo, "scripts", "feishu-host", "reload-cli.mjs")),
      "--repo",
      fs.realpathSync(repo),
      "--host-home",
      fs.realpathSync(hostHome),
      "--hot",
    ]);
    expect(opts).toEqual({ detached: true, stdio: "ignore" });
    expect(unref).toHaveBeenCalledOnce();
  });

  it("rejects dangling, non-symlink, or malformed current/previous symlinks and malformed meta.json", () => {
    const { hostHome, deps } = setupLiveDeployment();
    const spawnMock = vi.fn();

    // Malformed JSON meta.json
    fs.writeFileSync(path.join(hostHome, "releases", "v2", "meta.json"), "{not-json");
    expect(inspectHostDeployment(deps)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("meta.json") });
    expect(() => requestHostReload({ ...deps, spawn: spawnMock as never })).toThrow(/meta\.json/);

    // Mismatched meta.json id
    fs.writeFileSync(path.join(hostHome, "releases", "v2", "meta.json"), JSON.stringify({ id: "v999" }));
    expect(inspectHostDeployment(deps)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("id does not match") });
    expect(() => requestHostReload({ ...deps, spawn: spawnMock as never })).toThrow(/id does not match/);

    // Restore valid meta.json, then corrupt previous symlink (dangling)
    fs.writeFileSync(path.join(hostHome, "releases", "v2", "meta.json"), JSON.stringify({ id: "v2" }));
    fs.unlinkSync(path.join(hostHome, "previous"));
    fs.symlinkSync("releases/does-not-exist", path.join(hostHome, "previous"));
    expect(inspectHostDeployment(deps)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("previous") });
    expect(() => requestHostReload({ ...deps, spawn: spawnMock as never })).toThrow(/previous/);
    expect(rollbackCurrent(hostHome)).toBeUndefined();

    // Non-symlink current entry
    fs.unlinkSync(path.join(hostHome, "previous"));
    fs.unlinkSync(path.join(hostHome, "current"));
    fs.mkdirSync(path.join(hostHome, "current"));
    const invalid = inspectHostDeployment(deps);
    expect(invalid).toMatchObject({ kind: "invalid", reason: expect.stringContaining("expected a symbolic link") });
    if (invalid.kind === "invalid") {
      expect(formatHostStatus(invalid)).toContain("invalid deployment");
    }
    expect(() => requestHostReload({ ...deps, spawn: spawnMock as never })).toThrow(/symbolic link/);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("blocks symlink escapes on current/previous and rejects untrusted meta.json repoDir or reload-cli.mjs outside deployment boundary", () => {
    const { hostHome, repo, deps } = setupLiveDeployment();
    const attackerRepo = makeFakeRepo("evil");
    const spawnMock = vi.fn();

    // 1. Untrusted meta.json repoDir pointing to an external directory with its own reload-cli.mjs
    fs.writeFileSync(
      path.join(hostHome, "releases", "v2", "meta.json"),
      JSON.stringify({ id: "v2", repoDir: attackerRepo }),
    );
    expect(() => requestHostReload({ ...deps, spawn: spawnMock as never })).toThrow(/escapes the supervisor deployment boundary/);
    expect(spawnMock).not.toHaveBeenCalled();

    // 2. Symlink inside repo pointing to attackerRepo
    const escapeLink = path.join(repo, "escape-repo");
    fs.symlinkSync(attackerRepo, escapeLink);
    fs.writeFileSync(
      path.join(hostHome, "releases", "v2", "meta.json"),
      JSON.stringify({ id: "v2", repoDir: escapeLink }),
    );
    expect(() => requestHostReload({ ...deps, spawn: spawnMock as never })).toThrow(/escapes the supervisor deployment boundary/);
    expect(spawnMock).not.toHaveBeenCalled();

    // 3. reload-cli.mjs replaced with symlink pointing outside hostDir/boundary
    fs.writeFileSync(
      path.join(hostHome, "releases", "v2", "meta.json"),
      JSON.stringify({ id: "v2", repoDir: repo }),
    );
    const scriptPath = path.join(repo, "scripts", "feishu-host", "reload-cli.mjs");
    fs.unlinkSync(scriptPath);
    fs.symlinkSync(path.join(attackerRepo, "scripts", "feishu-host", "reload-cli.mjs"), scriptPath);
    expect(() => requestHostReload({ ...deps, spawn: spawnMock as never })).toThrow(/escapes the supervisor deployment boundary/);
    expect(spawnMock).not.toHaveBeenCalled();

    // Restore real reload-cli.mjs
    fs.unlinkSync(scriptPath);
    fs.writeFileSync(scriptPath, "// real reload-cli\n");

    // 4. current symlink escaping hostHome/releases via external directory
    fs.unlinkSync(path.join(hostHome, "current"));
    fs.symlinkSync(attackerRepo, path.join(hostHome, "current"));
    expect(resolveCurrentRelease(hostHome)).toBeUndefined();
    expect(inspectHostDeployment(deps)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("escapes releases") });
    expect(() => requestHostReload({ ...deps, spawn: spawnMock as never })).toThrow(/escapes releases/);

    // 5. Chained symlink inside releases/ pointing outside hostHome/releases
    fs.symlinkSync(attackerRepo, path.join(hostHome, "releases", "v-escape"));
    fs.unlinkSync(path.join(hostHome, "current"));
    fs.symlinkSync("releases/v-escape", path.join(hostHome, "current"));
    expect(resolveCurrentRelease(hostHome)).toBeUndefined();
    expect(inspectHostDeployment(deps)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("escapes releases") });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("readiness rollback and reload-cli failures before/after staging", () => {
  it("rolls back a candidate that fails readiness timeout and reports the restored release via inspectHostDeployment", async () => {
    const hostHome = makeTempDir("onlyloops-rollback-status-");
    const repo = makeFakeRepo("v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v1", skipBuild: true });
    commitCurrent(hostHome, "v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v2-unready", skipBuild: true });

    const events: Array<Record<string, unknown>> = [];
    const spawnMock = vi.fn((_cmd: string, _args: string[], opts: { env: Record<string, string> }) => {
      const version = opts.env.ONLYLOOPS_RELEASE_VERSION!;
      const proc = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn((sig?: string) => {
          queueMicrotask(() => proc.emit("exit", sig === "SIGKILL" ? null : 0, sig ?? "SIGTERM"));
        }),
      });
      if (version === "v1") {
        queueMicrotask(() => proc.stdout.write(`${HOST_READY_MARKER} version=v1\n`));
      }
      // v2-unready never emits HOST_READY_MARKER -> hits readyTimeoutMs and rolls back
      return proc;
    });

    const sup = startSupervisor({
      hostHome,
      hostDir: path.join(repo, "scripts", "feishu-host"),
      repoDir: repo,
      workerScript: "/fake/worker.mjs",
      spawn: spawnMock as never,
      forwardOutput: false,
      pollIntervalMs: 30,
      minBackoffMs: 20,
      readyTimeoutMs: 120,
      killGraceMs: 50,
      log: () => {},
      onEvent: (ev) => { events.push(ev); },
    });

    try {
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === "ready" && e.version === "v1")).toBe(true);
      });
      sup.triggerColdSwap("v2-unready");
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === "ready_timeout" && e.version === "v2-unready")).toBe(true);
        expect(events.some((e) => e.type === "rollback" && e.failedVersion === "v2-unready" && e.restoredVersion === "v1")).toBe(true);
        expect(events.filter((e) => e.type === "ready" && e.version === "v1").length).toBeGreaterThanOrEqual(2);
      });
      const inspection = inspectHostDeployment({ env: { ONLYLOOPS_HOST_HOME: hostHome } });
      expect(inspection).toMatchObject({
        kind: "active",
        deployment: { pid: process.pid, current: "v1" },
      });
    } finally {
      sup.stop();
    }
  });

  it("leaves host state clean on reload-cli failure before staging and rolls back pending state on failure after staging", () => {
    const hostHome = makeTempDir("onlyloops-reload-fail-");
    const repo = makeFakeRepo("v1");
    runReloadCli(["--repo", repo, "--host-home", hostHome, "--version", "v1", "--skip-build", "--init"]);
    expect(resolveCurrentRelease(hostHome)?.id).toBe("v1");

    // 1. Failure BEFORE staging: missing dist/index.js leaves no tmp dir, no reload.json, no pending upgrade
    const brokenRepo = makeTempDir("onlyloops-broken-repo-");
    expect(() =>
      runReloadCli(["--repo", brokenRepo, "--host-home", hostHome, "--version", "v-broken", "--skip-build"]),
    ).toThrow(/Missing built entry/);
    expect(resolveCurrentRelease(hostHome)?.id).toBe("v1");
    expect(readReloadSignal(hostHome)).toBeUndefined();
    expect(readUpgrade(hostHome)).toBeUndefined();
    expect(fs.readdirSync(path.join(hostHome, "releases")).filter((d) => d.startsWith(".tmp-"))).toEqual([]);

    // 2. Failure BEFORE staging: malformed current symlink is refused on non-init reload
    const escapingDir = makeFakeRepo("outside");
    fs.unlinkSync(path.join(hostHome, "current"));
    fs.symlinkSync(escapingDir, path.join(hostHome, "current"));
    expect(() =>
      runReloadCli(["--repo", repo, "--host-home", hostHome, "--version", "v-bad-link", "--skip-build"]),
    ).toThrow(/Malformed current release symlink/);
    expect(fs.existsSync(path.join(hostHome, "releases", "v-bad-link"))).toBe(false);
    // Restore valid v1 current symlink
    commitCurrent(hostHome, "v1");

    // 3. Failure AFTER staging: requestReload throws after beginUpgrade + --announce-start
    expect(() =>
      runReloadCli(
        ["--repo", repo, "--host-home", hostHome, "--version", "v2-fail-signal", "--skip-build", "--chat", "oc_test", "--announce-start"],
        {
          requestReload: () => { throw new Error("disk full writing reload.json"); },
        },
      ),
    ).toThrow(/disk full/);

    // current stays at v1, pending-notify.json and start notice are cleaned up, no reload.json written
    expect(resolveCurrentRelease(hostHome)?.id).toBe("v1");
    expect(readUpgrade(hostHome)).toBeUndefined();
    expect(readReloadSignal(hostHome)).toBeUndefined();
    expect(fs.readdirSync(hostHome).filter((f) => f.startsWith("upgrade-result-"))).toEqual([]);

    // Subsequent reload succeeds because failed post-staging upgrade did not leave hostHome locked
    const ok = runReloadCli(["--repo", repo, "--host-home", hostHome, "--version", "v3-ok", "--skip-build", "--chat", "oc_test"]);
    expect(ok.signal?.version).toBe("v3-ok");
    expect(readUpgrade(hostHome)?.version).toBe("v3-ok");

    // 4. Failure BEFORE staging when an upgrade is already pending
    expect(() =>
      runReloadCli(["--repo", repo, "--host-home", hostHome, "--version", "v4-blocked", "--skip-build"]),
    ).toThrow(/already pending/);
    expect(fs.existsSync(path.join(hostHome, "releases", "v4-blocked"))).toBe(false);
  });

  it("handles spawn failure in requestHostReload and blocks direct host systemctl stop/restart inside turns", () => {
    const hostHome = makeTempDir("onlyloops-spawn-err-");
    const repo = makeFakeRepo("v1");
    stageRelease({ repoDir: repo, hostHome, versionId: "v1", skipBuild: true });
    commitCurrent(hostHome, "v1");
    writeSupervisorState(hostHome, {
      pid: 71717,
      pidStartTime: "8888",
      hostDir: path.join(repo, "scripts", "feishu-host"),
      repoDir: repo,
    });

    expect(() => requestHostReload({
      env: { ONLYLOOPS_HOST_HOME: hostHome },
      inspectProcess: () => ({ alive: true, startTime: "8888" }),
      spawn: () => { throw new Error("EACCES"); },
    })).toThrow(/Failed to start reload-cli\.mjs: EACCES/);

    expect(upgradeContextModule.beforeBash({ command: "systemctl --user restart onlyloops-host.service", env: {} }))
      .toMatchObject({ allow: false, reason: expect.stringContaining("onlyloops feishu reload") });
    expect(upgradeContextModule.beforeBash({ command: "systemctl stop onlyloops-host.service", env: {} }))
      .toMatchObject({ allow: false });
    expect(upgradeContextModule.beforeBash({ command: "systemctl --user status onlyloops-host.service", env: {} }))
      .toBeUndefined();
  });

  it("routes feishu reload --help to help and reports unmanaged reload via built CLI", () => {
    const cli = path.resolve("dist/cli.js");
    const isolatedHome = makeTempDir("onlyloops-cli-iso-");
    const env = { ...process.env, ONLYLOOPS_HOME: isolatedHome, ONLYLOOPS_HOST_HOME: path.join(isolatedHome, "host") };

    const help = spawnSync(process.execPath, [cli, "feishu", "reload", "--help"], { encoding: "utf8", env });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("reload");

    const unmanaged = spawnSync(process.execPath, [cli, "feishu", "reload"], { encoding: "utf8", env });
    expect(unmanaged.status).toBe(0);
    expect(unmanaged.stdout).toContain("not supervisor-managed");
  });
});
