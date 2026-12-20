import { releaseUpgrade, finishUpgrade, readUpgrade, signalFor, transition } from "./upgrade-state.mjs";
import { spawn as defaultSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertValidVersionId,
  atomicWriteJson,
  clearReloadSignal,
  commitCurrent,
  defaultHostHome,
  resolveCurrentRelease,
  rollbackCurrent,
} from "./release.mjs";

export const HOST_READY_MARKER = "[host] ready";

export function readPidStartTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return undefined;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    // Field 22 in /proc/<pid>/stat is index 19 after comm (field 2).
    return fields[19] && /^\d+$/.test(fields[19]) ? fields[19] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Thin process supervisor for a Feishu OnlyLoops host.
 *
 * - Launches the worker pointing at the active release (`current/dist/index.js`).
 * - Watches stdout/stderr for `HOST_READY_MARKER`.
 * - If a newly switched release exits before becoming ready or times out past `readyTimeoutMs`,
 *   automatically rolls back `current` to `previous` and restarts the last known-good version.
 * - Supports graceful cold swaps: watches `reload.json` (when `mode === "cold"`) or `SIGHUP`,
 *   sends `SIGUSR1` (drain) to the worker so active turns finish before restart.
 */
export function startSupervisor(options = {}) {
  const hostHome = options.hostHome ?? defaultHostHome();
  const workerScript = options.workerScript ?? process.env.ONLYLOOPS_WORKER_SCRIPT;
  if (!workerScript) {
    throw new Error("Supervisor requires workerScript (or ONLYLOOPS_WORKER_SCRIPT)");
  }
  const nodeBin = options.nodeBin ?? process.execPath;
  const spawnFn = options.spawn ?? defaultSpawn;
  const readyTimeoutMs = options.readyTimeoutMs ?? Number(process.env.ONLYLOOPS_READY_TIMEOUT_MS || 25_000);
  const drainTimeoutMs = options.drainTimeoutMs ?? Number(process.env.ONLYLOOPS_DRAIN_TIMEOUT_MS || 60_000);
  const killGraceMs = options.killGraceMs ?? Number(process.env.ONLYLOOPS_KILL_GRACE_MS || 5_000);
  const pollIntervalMs = options.pollIntervalMs ?? 1_000;
  const minBackoffMs = options.minBackoffMs ?? 1_000;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const log = options.log ?? ((level, msg, extra) => {
    const line = `[${new Date().toISOString()}] [supervisor:${level}] ${msg}`;
    if (extra !== undefined) console.error(line, extra);
    else console.error(line);
  });
  const onEvent = options.onEvent ?? (() => {});

  let stopped = false;
  let child;
  let readyTimer;
  let drainTimer;
  let killTimer;
  let restartTimer;
  let pollTimer;
  let backoffMs = minBackoffMs;
  let pendingColdSwap = false;
  let candidateVersion;
  let workerReady = false;
  const pidFile = path.join(hostHome, "supervisor.pid");
  const stateFile = path.join(hostHome, "supervisor.json");
  fs.mkdirSync(hostHome, { recursive: true });
  const realHostHome = fs.realpathSync(hostHome);
  const hostDir = fs.realpathSync(options.hostDir ?? path.dirname(fileURLToPath(import.meta.url)));
  const inferredRepoDir =
    path.basename(hostDir) === "feishu-host" && path.basename(path.dirname(hostDir)) === "scripts"
      ? path.dirname(path.dirname(hostDir))
      : undefined;
  const repoDir = options.repoDir ? fs.realpathSync(options.repoDir) : inferredRepoDir;
  const pidStartTime = readPidStartTime(process.pid);
  fs.writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
  atomicWriteJson(stateFile, {
    schemaVersion: 1,
    pid: process.pid,
    ...(pidStartTime ? { pidStartTime } : {}),
    hostHome: realHostHome,
    hostDir,
    ...(repoDir ? { repoDir } : {}),
    startedAt: new Date().toISOString(),
  });
  let pidFileRemoved = false;
  const removePidFile = () => {
    if (pidFileRemoved) return;
    pidFileRemoved = true;
    try {
      if (fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) fs.unlinkSync(pidFile);
    } catch { /* already gone */ }
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (state?.pid === process.pid && (!pidStartTime || !state.pidStartTime || state.pidStartTime === pidStartTime)) {
        fs.unlinkSync(stateFile);
      }
    } catch { /* already gone or replaced */ }
  };

  const clearTimers = () => {
    clearTimeout(readyTimer); readyTimer = undefined;
    clearTimeout(drainTimer); drainTimer = undefined;
    clearTimeout(killTimer); killTimer = undefined;
    clearTimeout(restartTimer); restartTimer = undefined;
  };

  function terminateProcess(proc) {
    try { proc.kill("SIGTERM"); } catch { /* ignore */ }
    clearTimeout(killTimer);
    killTimer = setTimeout(() => {
      if (child === proc) {
        log("WARN", `Worker did not exit within ${killGraceMs}ms after SIGTERM; sending SIGKILL`);
        onEvent({ type: "sigkill" });
        try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      }
    }, killGraceMs);
  }

  function resolveEntry() {
    const rel = resolveCurrentRelease(hostHome);
    if (rel) return { version: rel.id, entry: rel.entry };
    if (options.fallbackEntry && fs.existsSync(options.fallbackEntry)) {
      return { version: "fallback", entry: options.fallbackEntry };
    }
    return undefined;
  }

  function record(action) {
    try { return action(); }
    catch (error) { log("ERROR", "Upgrade state error", error.message); }
  }

  function recover(version) {
    const job = readUpgrade(hostHome);
    if (!job) return;
    if (job.phase === "terminal") return releaseUpgrade(hostHome, job);
    if (job.phase === "rolling_back" && version === job.restoredVersion) return job;
    if (version === job.version) {
      // Also covers a crash after committing current but before recording success.
      candidateVersion = version;
      return transition(hostHome, job, { phase: "starting" });
    }
    if (version !== job.fromVersion || !["hot", "cold"].includes(job.phase)) {
      finishUpgrade(hostHome, job, "unknown");
    }
  }

  function launchWorker() {
    if (stopped) return;
    clearTimers();
    workerReady = false;

    const target = resolveEntry();
    if (!target) {
      log("ERROR", `No valid release found under ${hostHome}; retrying in ${backoffMs}ms`);
      onEvent({ type: "missing_release", hostHome });
      restartTimer = setTimeout(launchWorker, backoffMs);
      backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
      return;
    }

    const boot = record(() => recover(target.version));
    log("INFO", `Starting worker version=${target.version} entry=${target.entry}`);
    onEvent({ type: "spawn", version: target.version, entry: target.entry });

    const env = {
      ...process.env,
      ...(options.env ?? {}),
      ONLYLOOPS_HOST_HOME: hostHome,
      ONLYLOOPS_RELEASE_VERSION: target.version,
      ONLYLOOPS_ENTRY_PATH: target.entry,
    };

    const proc = spawnFn(nodeBin, [workerScript], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = proc;

    let timedOut = false;
    const handleLine = (stream, line) => {
      if (options.forwardOutput !== false) {
        (stream === "stdout" ? process.stdout : process.stderr).write(`${line}\n`);
      }
      if (child === proc && !stopped && !timedOut && !workerReady &&
          (line === HOST_READY_MARKER || line === `${HOST_READY_MARKER} version=${target.version}`)) {
        workerReady = true;
        if (candidateVersion === target.version) candidateVersion = undefined;
        if (boot) record(() => finishUpgrade(hostHome, boot,
          boot.phase === "rolling_back" ? "rolled_back" : "activated", target.version));
        backoffMs = minBackoffMs;
        clearTimeout(readyTimer);
        readyTimer = undefined;
        log("INFO", `Worker ready version=${target.version}`);
        onEvent({ type: "ready", version: target.version });
      }
    };

    if (proc.stdout) {
      createInterface({ input: proc.stdout }).on("line", (line) => handleLine("stdout", line));
    }
    if (proc.stderr) {
      createInterface({ input: proc.stderr }).on("line", (line) => handleLine("stderr", line));
    }

    readyTimer = setTimeout(() => {
      if (workerReady || stopped || child !== proc) return;
      timedOut = true;
      log("ERROR", `Worker version=${target.version} failed to become ready within ${readyTimeoutMs}ms`);
      onEvent({ type: "ready_timeout", version: target.version });
      terminateProcess(proc);
    }, readyTimeoutMs);

    let settled = false;
    const handleFinish = (code, signal, spawnError) => {
      if (settled) return;
      settled = true;
      if (child === proc) child = undefined;
      clearTimers();
      if (spawnError) {
        log("ERROR", `Failed to spawn worker version=${target.version}:`, spawnError instanceof Error ? spawnError.message : String(spawnError));
        onEvent({ type: "spawn_error", version: target.version, error: spawnError instanceof Error ? spawnError.message : String(spawnError) });
      }
      if (stopped) {
        onEvent({ type: "stopped", code, signal });
        return;
      }

      if (!workerReady && boot?.phase === "rolling_back") {
        log("ERROR", `Recovery worker failed request=${boot.requestId}`);
        record(() => finishUpgrade(hostHome, boot, "rollback_failed"));
      }
      if (!workerReady && candidateVersion && candidateVersion === target.version) {
        log("WARN", `Candidate release ${target.version} exited before ready (code=${code}, signal=${signal}); rolling back`);
        const rolled = record(() => rollbackCurrent(hostHome));
        candidateVersion = undefined;
        if (rolled) {
          if (boot) record(() => transition(hostHome, boot, { phase: "rolling_back", restoredVersion: rolled.id }));
          log("WARN", `Rolled back to previous release ${rolled.id}`);
          onEvent({ type: "rollback", failedVersion: target.version, restoredVersion: rolled.id });
          restartTimer = setTimeout(launchWorker, 200);
          return;
        }
        if (boot) record(() => finishUpgrade(hostHome, boot, "rollback_failed"));
        log("ERROR", `No rollback available for ${target.version}`);
        onEvent({ type: "rollback_unavailable", failedVersion: target.version });
      }

      if (pendingColdSwap) {
        pendingColdSwap = false;
        onEvent({ type: "cold_swap_restart", previousVersion: target.version });
        restartTimer = setTimeout(launchWorker, 100);
        return;
      }

      const delay = workerReady ? minBackoffMs : backoffMs;
      backoffMs = workerReady ? minBackoffMs : Math.min(maxBackoffMs, backoffMs * 2);
      log("WARN", `Worker exited (code=${code}, signal=${signal}, ready=${workerReady}); restarting in ${delay}ms`);
      onEvent({ type: "exit", version: target.version, code, signal, ready: workerReady, delay });
      restartTimer = setTimeout(launchWorker, delay);
    };

    proc.once("error", (err) => handleFinish(null, null, err));
    proc.once("exit", (code, signal) => handleFinish(code, signal, undefined));
  }

  function triggerColdSwap(nextVersion, job) {
    if (stopped) return;
    if (nextVersion) {
      try {
        assertValidVersionId(nextVersion);
        // Only advance `previous` when the currently running release has proven ready;
        // otherwise keep `previous` pinned to the last known-good version.
        commitCurrent(hostHome, nextVersion, { updatePrevious: workerReady });
        candidateVersion = nextVersion;
        if (job) record(() => transition(hostHome, job, { phase: "starting" }));
        log("INFO", `Committed candidate release ${nextVersion} for cold swap (updatePrevious=${workerReady})`);
      } catch (err) {
        log("ERROR", `Failed to commit candidate release ${nextVersion}:`, err instanceof Error ? err.message : String(err));
        if (job) record(() => finishUpgrade(hostHome, job, "failed", job.fromVersion));
        onEvent({ type: "commit_error", version: nextVersion, error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    if (!child) {
      launchWorker();
      return;
    }
    pendingColdSwap = true;
    log("INFO", "Sending SIGUSR1 (drain) to active worker for graceful cold swap");
    onEvent({ type: "drain", nextVersion });
    try { child.kill("SIGUSR1"); } catch { /* ignore */ }
    clearTimeout(drainTimer);
    drainTimer = setTimeout(() => {
      if (child && pendingColdSwap) {
        log("WARN", `Drain exceeded ${drainTimeoutMs}ms; sending SIGTERM`);
        terminateProcess(child);
      }
    }, drainTimeoutMs);
  }

  function checkColdReloadSignal() {
    if (stopped || pendingColdSwap) return;
    const sig = record(() => signalFor(hostHome, "cold"));
    if (!sig || sig.mode !== "cold" || !sig.version) return;
    // A tracked cold upgrade must pin its proven source as the rollback target.
    // During supervisor recovery, previous can still point to an older release.
    if (sig.requestId && (!child || !workerReady)) return;
    clearReloadSignal(hostHome);
    triggerColdSwap(sig.version, sig.requestId ? sig : undefined);
  }

  pollTimer = setInterval(checkColdReloadSignal, pollIntervalMs);
  pollTimer.unref?.();

  launchWorker();

  return {
    triggerColdSwap,
    stop() {
      if (stopped) return;
      stopped = true;
      removePidFile();
      clearInterval(pollTimer);
      clearTimers();
      if (child) {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      }
    },
  };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const sup = startSupervisor({
    fallbackEntry: process.env.ONLYLOOPS_FALLBACK_ENTRY,
  });
  process.on("SIGHUP", () => sup.triggerColdSwap());
  process.once("SIGTERM", () => sup.stop());
  process.once("SIGINT", () => sup.stop());
  process.once("exit", () => sup.stop());
}
