import { createHook } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import path from "node:path";
import { lstatSync, readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// Compare metadata only. Never load credentials or traverse a live state tree.
function stamp(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.dev}/${stat.ino}/${stat.ctimeNs}/${stat.size}`;
}

// Other applications can install units concurrently. Watch only our entries,
// including content changes that do not update the parent directory mtime.
function serviceStamp(dir: string) {
  if (!lstatSync(dir, { throwIfNoEntry: false })) return "[]";
  return JSON.stringify(readdirSync(dir).filter(name =>
    name.startsWith("onlyloops") || name.startsWith("com.onlyloops.")
  ).sort().map(name => [name, stamp(path.join(dir, name))]));
}

function resources() {
  const counts = new Map<string, number>();
  for (const kind of process.getActiveResourcesInfo()) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return counts;
}

export function sideEffects(paths: string[], serviceDirs: string[] = []) {
  const services = new Map(serviceDirs.map(dir => [dir, serviceStamp(dir)]));
  const files = new Map(paths.map(file => [file, stamp(file)]));
  const before = resources();
  // A worker timer can expire during a test, hiding a leaked timer in a count delta.
  const timers = new Map<number, NodeJS.Timeout>();
  const hook = createHook({
    init(id, kind, _trigger, resource) {
      if (kind === "Timeout") timers.set(id, resource as NodeJS.Timeout);
    },
    destroy(id) { timers.delete(id); },
  }).enable();
  const children = new Set<ChildProcess>();
  const spawned = channel("child_process");
  const track = (message: unknown) => children.add((message as { process: ChildProcess }).process);
  spawned.subscribe(track);
  const alive = () => [...children].filter(c => c.pid && c.exitCode === null && c.signalCode === null);
  const extra = () => {
    const kinds = [...resources()].filter(([kind, n]) => kind !== "Timeout" && n > (before.get(kind) ?? 0)).map(([kind]) => kind);
    if ([...timers.values()].some(timer => timer.hasRef())) kinds.push("Timeout");
    return kinds;
  };
  return {
    protect(file: string) { files.set(file, stamp(file)); },
    async check() {
      try {
        // Allow close callbacks and Vitest’s 100 ms progress timer to drain.
        // Keep tracking new timers without counting our own wait as a leak.
        for (let i = 0; i < 20 && (alive().length || extra().length); i++) await delay(10, undefined, { ref: false });
        const leaks = extra();
        for (const timer of timers.values()) if (timer.hasRef()) clearTimeout(timer);
        for (const child of alive()) {
          leaks.push(`child pid ${child.pid}`);
          child.kill("SIGKILL");
        }
        for (const [file, old] of files) if (stamp(file) !== old) leaks.push(`modified ${file}`);
        for (const [dir, old] of services) if (serviceStamp(dir) !== old) leaks.push(`modified service in ${dir}`);
        if (leaks.length) throw new Error(`Test side effects: ${leaks.join(", ")}`);
      } finally {
        hook.disable();
        spawned.unsubscribe(track);
      }
    },
  };
}
