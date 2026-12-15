import { createDelivery } from "./upgrade-notify.mjs";
import { finishUpgrade, readUpgrade, signalFor, transition } from "./upgrade-state.mjs";
import path from "node:path";
import { TurnBoundaryReloader } from "./reloader.mjs";
import {
  assertValidVersionId, clearReloadSignal, commitCurrent, releasesDir, requestReload,
} from "./release.mjs";

/** Keep the event consumers outside the replaceable runtime. Each runtime owns its
 * bridge, kernels and RPC resources. createRuntime must clean up failed starts. */
export async function createReloadableWorker({
  hostHome, initialModule, initialVersion, createRuntime, onError = console.error,
  messenger, locale, onActivated = () => {}, pollIntervalMs = 1000, maxHotReloads,
}) {
  let closing = false;
  let ready = false;
  let scheduled;
  let warned;
  const deliver = createDelivery(hostHome, messenger, onError, locale);
  function complete(next, status) {
    if (!next?.requestId) return;
    const job = readUpgrade(hostHome);
    if (job?.requestId !== next.requestId || job.phase !== "hot") return;
    finishUpgrade(hostHome, job, status, loader.currentVersion);
    if (ready) void deliver();
  }
  let closePromise;
  let pending = 0;
  let drained;
  function release() {
    if (--pending === 0) drained?.();
  }
  const dispose = async runtime => {
    try { await runtime.close(); } catch (error) { onError(error); }
  };
  async function prepare(mod) {
    const runtime = await createRuntime(mod);
    if (typeof runtime.bridge?.waitForBackgroundTasks !== "function") {
      await dispose(runtime);
      throw new Error("Feishu bridge cannot wait for background card delivery");
    }
    return runtime;
  }
  let current = await prepare(initialModule);
  const loader = new TurnBoundaryReloader({
    initialModule, initialVersion, maxHotReloads,
    onError(error, next) {
      onError(error);
      try { complete(next, "failed"); } catch (failure) { onError(failure); }
    },
    onActivated(next) {
      try { complete(next, "activated"); } catch (error) { onError(error); }
      onActivated(next.version);
    },
    async onReloaded({ module, version }) {
      const next = await prepare(module);
      try {
        // A cold successor may already own the current symlink.
        if (closing) throw new Error("Worker shutting down during activation");
        commitCurrent(hostHome, version);
      } catch (error) {
        await dispose(next);
        throw error;
      }
      const previous = current;
      current = next;
      await dispose(previous);
    },
    onColdRestartNeeded({ version, entry, requestId }) {
      if (requestId) {
        const job = readUpgrade(hostHome);
        if (job?.requestId !== requestId) return;
        transition(hostHome, job, { phase: "cold", mode: "cold" });
      }
      requestReload(hostHome, { version, entry, mode: "cold", requestId });
    },
  });

  function poll() {
    if (closing) return;
    if (ready) void deliver();
    try {
      const signal = signalFor(hostHome, "hot");
      if (!signal) return;
      if (signal.requestId) {
        if (warned !== signal.requestId && Date.now() - signal.createdAt >= 30 * 60_000) {
          warned = signal.requestId;
          onError(new Error(`Still waiting for turn boundary: ${signal.requestId}`));
        }
        if (!ready || scheduled === signal.requestId || signal.version === initialVersion) return;
      }
      scheduled = signal.requestId;
      clearReloadSignal(hostHome);
      const version = assertValidVersionId(signal.version);
      const entry = path.join(releasesDir(hostHome), version, "dist", "index.js");
      loader.scheduleReload({ version, entry, requestId: signal.requestId });
    } catch (error) { onError(error); }
  }
  const timer = setInterval(poll, pollIntervalMs);
  timer.unref();

  async function dispatch(method, input) {
    if (closing) throw new Error("Worker shutting down");
    pending++;
    let turn, bridge;
    try {
      turn = await loader.beginTurn();
      bridge = current.bridge;
      return await bridge[method](input);
    } finally {
      // A button's toast must return promptly, even when its answer takes minutes.
      if (turn) {
        void bridge.waitForBackgroundTasks().finally(() => {
          turn.release();
          release();
        }).catch(onError);
      } else release();
    }
  }

  return {
    get runtime() { return current; },
    get version() { return loader.currentVersion; },
    poll,
    markReady() { ready = true; poll(); },
    handleMessage: msg => dispatch("handleMessage", msg),
    handleCardCallback: payload => dispatch("handleCardCallback", payload),
    close() {
      if (closePromise) return closePromise;
      closing = true;
      clearInterval(timer);
      const activation = loader.cancelPending();
      const idle = pending ? new Promise(resolve => { drained = resolve; }) : Promise.resolve();
      closePromise = Promise.all([activation, idle]).then(() => dispose(current));
      return closePromise;
    },
  };
}
