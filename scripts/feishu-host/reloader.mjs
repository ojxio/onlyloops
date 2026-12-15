import { pathToFileURL } from "node:url";

const REQUIRED_EXPORTS = ["OnlyLoopsKernel", "FeishuSessionBridge", "LarkCliMessenger"];

export async function defaultLoadModule(entryPath, version) {
  const url = `${pathToFileURL(entryPath).href}?v=${encodeURIComponent(version)}`;
  return import(url);
}

export function validateRuntimeModule(mod) {
  if (!mod || typeof mod !== "object") {
    throw new Error("Loaded OnlyLoops module is not an object");
  }
  for (const key of REQUIRED_EXPORTS) {
    if (typeof mod[key] !== "function") {
      throw new Error(`Loaded OnlyLoops module missing required export: ${key}`);
    }
  }
  return mod;
}

/**
 * Turn-boundary hot reloader for a thin Feishu host.
 *
 * - Never interrupts an active turn: reload requests arriving mid-turn are deferred until
 *   all active turns complete, and applied before the next turn begins.
 * - Fails closed to the previous working module if dynamic import or validation throws.
 * - Escalates to a graceful cold restart once `maxHotReloads` is reached (to bound Node's
 *   ESM module cache) or when a caller explicitly requests `mode: "cold"`.
 */
export class TurnBoundaryReloader {
  #version;
  #module;
  #activeTurns = 0;
  #hotReloadCount = 0;
  #pending = undefined;
  #applying = undefined;
  #loadModule;
  #validateModule;
  #maxHotReloads;
  #onReloaded;
  #onActivated;
  #onError;
  #onColdRestartNeeded;

  constructor({
    initialVersion,
    initialModule,
    loadModule = defaultLoadModule,
    validateModule = validateRuntimeModule,
    maxHotReloads = 20,
    onReloaded,
    onActivated,
    onError,
    onColdRestartNeeded,
  }) {
    this.#version = initialVersion;
    this.#module = initialModule;
    this.#loadModule = loadModule;
    this.#validateModule = validateModule;
    this.#maxHotReloads = maxHotReloads;
    this.#onActivated = onActivated;
    this.#onReloaded = onReloaded;
    this.#onError = onError;
    this.#onColdRestartNeeded = onColdRestartNeeded;
  }

  get currentVersion() {
    return this.#version;
  }

  get currentModule() {
    return this.#module;
  }

  get pendingVersion() {
    return this.#pending?.version;
  }

  get activeTurns() {
    return this.#activeTurns;
  }

  get hotReloadCount() {
    return this.#hotReloadCount;
  }

  scheduleReload({ version, entry, mode = "hot", requestId }) {
    if (!version || !entry) return false;
    if (version === this.#version && mode === "hot") return false;
    this.#pending = { version, entry, mode, requestId };
    if (this.#activeTurns === 0) {
      void this.applyPending();
    }
    return true;
  }

  cancelPending() {
    this.#pending = undefined;
    return this.#applying;
  }

  async beginTurn() {
    // Another waiter may have started the next activation while we were asleep.
    while (this.#activeTurns === 0 && (this.#applying || this.#pending)) {
      await (this.#applying ?? this.applyPending());
    }
    this.#activeTurns += 1;
    let released = false;
    const mod = this.#module;
    const version = this.#version;
    return {
      version,
      module: mod,
      release: () => {
        if (released) return;
        released = true;
        this.#activeTurns = Math.max(0, this.#activeTurns - 1);
        if (this.#activeTurns === 0 && this.#pending) {
          void this.applyPending();
        }
      },
    };
  }

  async applyPending() {
    if (this.#applying) return this.#applying;
    if (!this.#pending || this.#activeTurns > 0) return false;

    const task = (async () => {
      let applied = false;
      while (this.#pending && this.#activeTurns === 0) {
        const next = this.#pending;
        this.#pending = undefined;

        if (next.mode === "cold" || this.#hotReloadCount >= this.#maxHotReloads) {
          const reason = next.mode === "cold" ? "explicit_cold_request" : "max_hot_reloads_reached";
          try { await this.#onColdRestartNeeded?.({ ...next, reason }); }
          catch (err) { await this.#onError?.(err, next); }
          return applied;
        }

        try {
          const loaded = await this.#loadModule(next.entry, next.version);
          const validated = this.#validateModule(loaded);
          const previousVersion = this.#version;
          // Activation (including durable commit) may fail after import succeeds.
          await this.#onReloaded?.({
            module: validated,
            previousVersion,
            version: next.version,
            entry: next.entry,
            hotReloadCount: this.#hotReloadCount + 1,
          });
          this.#module = validated;
          this.#version = next.version;
          this.#hotReloadCount += 1;
          applied = true;
          // An observer failure cannot undo an already committed activation.
          try { this.#onActivated?.(next); }
          catch (error) { await this.#onError?.(error); }
        } catch (err) {
          await this.#onError?.(err, next);
        }
      }
      return applied;
    })();

    this.#applying = task;
    try {
      return await task;
    } finally {
      this.#applying = undefined;
    }
  }
}
