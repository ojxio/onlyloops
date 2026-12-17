import { afterEach, beforeEach, inject } from "vitest";
import { sideEffects } from "./guard.js";

declare module "vitest" {
  interface ProvidedContext { protectedPaths: string[]; serviceDirs: string[] }
}

// Node lazily creates these worker-owned pipes on first access.
void process.stdin;
void process.stdout;
void process.stderr;

// Concurrent tests in one worker share process resources. Take one baseline
// for each overlapping group and inspect it after its last teardown.
let active = 0;
let guard: ReturnType<typeof sideEffects>;
beforeEach(() => {
  if (active++ === 0) guard = sideEffects(inject("protectedPaths"), inject("serviceDirs"));
});
afterEach(async () => {
  if (--active === 0) await guard.check();
});

export function protect(file: string) { guard.protect(file); }
