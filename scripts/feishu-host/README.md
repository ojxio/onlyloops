# OnlyLoops Feishu Host: Auto-Start & Turn-Boundary Reload

This directory provides a host-side supervisor and turn-boundary hot-reload toolkit for long-running Feishu OnlyLoops deployments without touching `src/core/`.

## Architecture

1. **Versioned Releases (`release.mjs`)**
   - Builds are staged into immutable release directories (`$ONLYLOOPS_HOST_HOME/releases/<id>/dist/`) rather than overwriting a running `dist/` in place.
   - `current` and `previous` symlinks are updated atomically via temp-symlink rename.
   - Old unpinned releases are pruned automatically (retaining the latest 5 plus `current` and `previous`).

2. **Turn-Boundary Hot Reload (`reloader.mjs`)**
   - A thin host process keeps the Feishu long-connection event consumers and message queue alive while wrapping each turn in `reloader.beginTurn()`.
   - When `reload-cli.mjs` stages a new build and writes `reload.json` (`mode: "hot"`), active turns are **never interrupted**: they finish normally (final card, CoT completion, `OK` reaction), and the new ESM module (`releases/<id>/dist/index.js?v=<id>`) is dynamically imported and validated before the next turn begins.
   - Because session transcripts are persisted on disk (`sessions/<sid>/transcript.json`), conversations continue seamlessly on the new code.
   - If the new build fails to import or misses required exports, the host stays on the last working module and reports the error.
   - After a hot reload succeeds, call `commitCurrent(hostHome, version)` inside `onReloaded` so a later process restart or reboot boots directly into the hot-reloaded release instead of reverting to the previous `current` symlink.
   - After `maxHotReloads` (default 20) or on explicit `--cold`, the reloader escalates to a graceful cold swap to release accumulated Node ESM cache.

3. **Thin Supervisor with Readiness Gate & Automatic Rollback (`supervisor.mjs`)**
   - Launches the worker against `current/dist/index.js` and waits for the `[host] ready` line on stdout/stderr (emitted only after Feishu event consumers and local RPC are ready).
   - If a newly committed candidate release exits before becoming ready or times out (`ONLYLOOPS_READY_TIMEOUT_MS`, default 25s), the supervisor automatically rolls `current` back to `previous` and restarts the last known-good release.
   - On `SIGHUP` or `reload.json` (`mode: "cold"`), sends `SIGUSR1` (drain) to the worker so in-flight turns complete cleanly before restarting.

## Usage

### 1. Bootstrap the initial release

```sh
node scripts/feishu-host/reload-cli.mjs --repo /path/to/onlyloops --init
```

### 2. Run under the supervisor (or OS auto-start)

```sh
ONLYLOOPS_WORKER_SCRIPT=/path/to/worker.mjs \
  node scripts/feishu-host/supervisor.mjs
```

- **Linux (`systemd --user`)**: adapt [systemd/onlyloops-host.service](systemd/onlyloops-host.service) to `~/.config/systemd/user/onlyloops-host.service`, then `systemctl --user enable --now onlyloops-host`.
- **macOS (`launchd`)**: adapt [launchd/com.onlyloops.host.plist](launchd/com.onlyloops.host.plist) to `~/Library/LaunchAgents/com.onlyloops.host.plist`, then `launchctl load -w ~/Library/LaunchAgents/com.onlyloops.host.plist`.

### 3. Connect the worker to the event source

Keep a single `LarkCliEventSource` running across hot upgrades. Pass both event types through `createReloadableWorker` from `worker.mjs`. The runtime factory creates a fresh bridge and its kernels from the supplied module, reuses the session directory and anchor path, and returns `{ bridge, close }`. The factory must clean up resources if initialization throws. For example, inside the supervised worker script you can use the following wiring.

```js
import { pathToFileURL } from "node:url";
import { createReloadableWorker } from "./worker.mjs";

const worker = await createReloadableWorker({
  hostHome: process.env.ONLYLOOPS_HOST_HOME,
  initialVersion: process.env.ONLYLOOPS_RELEASE_VERSION,
  initialModule: await import(pathToFileURL(process.env.ONLYLOOPS_ENTRY_PATH)),
  createRuntime,
  onActivated: version => console.log("Activated", version),
});
eventSource.start(worker);
process.once("SIGUSR1", async () => {
  eventSource.stop();
  await worker.close();
  process.exit(0);
});
```

Emit `[host] ready` only after both subscriptions and RPC are ready. Set `ONLYLOOPS_DRAIN_TIMEOUT_MS` to cover the longest expected cold drain. After this timeout the supervisor can force termination.

### 4. Request a self-reload

A successful CLI invocation means the release is staged. When a running turn requests its own upgrade, let it send the final answer before checking activation from outside that turn. Waiting for activation inside the turn would block the upgrade. The worker tracks final card delivery, including answers triggered by button callbacks, before switching runtimes. Keep the existing worker and its subscriptions running during a hot upgrade.

```sh
# Hot turn-boundary reload (default, zero disconnect)
node scripts/feishu-host/reload-cli.mjs --repo /path/to/onlyloops

# Graceful cold process swap with readiness gate + rollback
node scripts/feishu-host/reload-cli.mjs --repo /path/to/onlyloops --cold
```

### 5. Opt into upgrade result cards

Update the supervisor and worker scripts together and restart the host once. A hot reload only swaps the runtime module. Existing workers need the following wiring before submitting tracked requests. Keep the messenger outside the disposable runtime and use the same bot identity as the chat bridge.

```js
import { upgradeContextModule, withUpgradeContext } from "./upgrade-notify.mjs";

// In createRuntime, set withTurnContext: withUpgradeContext on FeishuSessionBridge.
// Pass upgradeContextModule in assembleKernel({ preSandboxModules: [upgradeContextModule], ... }) so it runs before sandboxGuard.
const messenger = new initialModule.LarkCliMessenger({ profile });
const worker = await createReloadableWorker({
  hostHome: process.env.ONLYLOOPS_HOST_HOME,
  initialVersion: process.env.ONLYLOOPS_RELEASE_VERSION,
  initialModule, createRuntime, messenger,
});
// Invoke this after both subscriptions and RPC are ready.
function onReady() {
  console.log("[host] ready");
  worker.markReady();
}
```

`withTurnContext` scopes `ONLYLOOPS_CHAT_ID` and `ONLYLOOPS_REPLY_TO_MESSAGE_ID` to the originating turn. A steer during that turn keeps the same thread anchor. An explicit `--chat` overrides the turn chat and drops an inherited reply anchor from another chat. `--reply-to` overrides the anchor. Terminal invocations without a turn can use `ONLYLOOPS_NOTIFY_CHAT_ID` or the following flags.

```sh
node scripts/feishu-host/reload-cli.mjs --chat oc_example --reply-to om_example --cold
```

Bootstrap and invocations without a destination are silent. `--announce-start` opts into a best-effort start card while a request is pending. By default only the result is sent. Set `locale` on the worker for an explicit language. The default follows `ONLYLOOPS_LOCALE` and the system locale.

For tracked upgrades, `pending-notify.json` is the durable source of truth. The CLI publishes it exclusively before writing the wake signal. One upgrade may be active at a time. A worker can resume waiting for a turn boundary after losing the signal. A hot reload that escalates to cold keeps its ID. Only the current child can confirm a cold start or rollback. Recovery reports an unknown result if the persisted phase cannot be reconciled with the boot release. Observe supervisor error logs externally if no worker can start.

A pending cold upgrade waits for the source worker to become ready before switching releases. The state machine releases the upgrade slot by renaming the terminal record to `upgrade-result-<requestId>.json` within the host directory. A worker retries archival on each poll with the original UUID and completion time, even if another upgrade has since completed.

Custom messengers must bound each `replyCard` and `sendCard` call with a transport timeout and release pending I/O on failure. The built-in CLI transport enforces a 30-second subprocess timeout. Delivery is sequential, so an unbounded custom call would block later cards.

The worker moves each result to `upgrade-outbox/<requestId>.json` before delivery. The worker attempts delivery up to three times over a 30-minute lifetime measured from completion. It reuses the request UUID on retry. Ambiguous errors stay on the original thread. Only a structured Feishu recall error (`feishuReason: "message_recalled"`, API code 230011) allows delivery to the originating chat. Plain diagnostics never change routing. Delivery is best effort across crashes and subject to the platform's deduplication window. A failed build before staging is reported directly to the CLI caller.

### Discover and request a host reload

A supervisor writes `supervisor.pid` and `supervisor.json` (PID, process start time, host directory, and repository boundary) beside the `current` and `previous` release links, and cleans them up on exit. `onlyloops feishu status` verifies the supervisor process and release symlinks before reporting the active release, and `onlyloops feishu reload` validates that the release symlinks, repository path, and `reload-cli.mjs` all stay within the supervisor deployment boundary before forwarding a non-blocking turn-boundary reload.

### Custom workers

Custom `ONLYLOOPS_WORKER_SCRIPT` deployments should build each session kernel through the loaded release module's `assembleKernel(...)` and `resolveFeishuMemorySearchParams(...)` (both exported from `dist/index.js`, alongside `createMemorySearchModule`), passing guard modules that must reject commands before approval prompts (such as `upgradeContextModule`) via `preSandboxModules`, other extra modules via `extraModules`, and extra environment variables via `extraEnv`. Avoid hand-rolling `new OnlyLoopsKernel({ modules: [...] })`, which silently skips default modules such as scoped `memory-search` and detached jobs across releases.
