import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";
import { servicePaths } from "../../src/feishu-service.js";
import { protect } from "./setup.js";

export function workspace(linked = false) {
  const root = mkdtempSync(path.join(tmpdir(), "ol fixture-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  function directory(name: string, alias = false) {
    const dir = path.join(root, name);
    mkdirSync(dir);
    if (!alias) return dir;
    symlinkSync(dir, `${dir}-link`, "junction");
    return `${dir}-link`;
  }
  const home = directory("home");
  const cwd = directory("cwd", linked);
  const env = { HOME: home, ONLYLOOPS_HOME: directory("state"), TMPDIR: directory("tmp", linked), PATH: process.env.PATH };
  return { root, cwd, env };
}

export function servicePair(platform: "darwin" | "linux") {
  const { env } = workspace();
  const a = servicePaths("one", platform, env.HOME);
  const b = servicePaths("two", platform, env.HOME);
  return { a, b, protectOther() { protect(b.file); protect(b.log); } };
}
