import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { sideEffects } from "./fixtures/guard.js";
import { nodePty } from "./fixtures/pty.js";
import { workspace } from "./fixtures/workspace.js";

it.runIf(process.platform === "linux").each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("delivers %s to a real PTY", async signal => {
  const { root, cwd, env } = workspace(true);
  const pty = nodePty(["-e", `
    if (!process.stdin.isTTY) process.exit(1);
    console.log(process.cwd(), require('os').tmpdir());
    process.stdin.resume();
  `], cwd, env);
  await once(pty.child.stdout, "data");
  pty.signal(signal);
  expect(await pty.closed).toEqual([128 + constants.signals[signal], null]);
  expect(pty.output).toContain(`${realpathSync(cwd)} ${env.TMPDIR}`);
  expect(realpathSync(env.TMPDIR)).toBe(realpathSync(path.join(root, "tmp")));
});

it("detects a write through a symlink, a timer and an unreferenced child", async () => {
  const { cwd, root } = workspace(true);
  const guard = sideEffects([path.join(root, "cwd", "other")]);
  writeFileSync(path.join(cwd, "other"), "changed");
  const timer = setInterval(() => {}, 1000);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const closed = once(child, "close");
  child.unref();
  try {
    await expect(guard.check()).rejects.toThrow(/Timeout.*child pid.*modified/);
  } finally {
    clearInterval(timer);
    child.kill("SIGKILL");
    await closed;
  }
});

it("detects an interval created while teardown drains timers", async () => {
  const guard = sideEffects([]);
  let interval: NodeJS.Timeout | undefined;
  const start = setTimeout(() => { interval = setInterval(() => {}, 2000); }, 25);
  try {
    await expect(guard.check()).rejects.toThrow("Timeout");
    expect(interval).toBeDefined();
  } finally {
    clearTimeout(start);
    clearInterval(interval);
  }
});

it("spots in-place edits to another service without flagging unrelated units", async () => {
  const { cwd } = workspace();
  const unit = path.join(cwd, "onlyloops-feishu-other.service");
  writeFileSync(unit, "before");
  const clean = sideEffects([], [cwd]);
  writeFileSync(path.join(cwd, "unrelated.service"), "new");
  await clean.check();
  const guard = sideEffects([], [cwd]);
  writeFileSync(unit, "after");
  await expect(guard.check()).rejects.toThrow("modified service");
});
