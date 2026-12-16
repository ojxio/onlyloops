import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runBashProcess } from "../src/core/kernel.js";
import { version } from "../src/version.js";
import { environmentProfile } from "../src/feishu-profile.js";

test("built CLI identifies the build even outside the repository", () => {
  const build = JSON.parse(fs.readFileSync("dist/build.json", "utf8"));
  const output = execFileSync(process.execPath, [path.resolve("dist/cli.js"), "--version"], { cwd: os.tmpdir(), encoding: "utf8" });
  expect(output.trim()).toBe(build.version);
  expect(build.version.split("+")).toEqual([version, expect.stringMatching(/^[a-f0-9]{10}(-dirty)?$/)]);
});

test("workers share an isolated root without inherited service settings", () => {
  const root = path.dirname(os.tmpdir());
  expect(os.homedir()).toBe(path.join(root, "home"));
  expect(environmentProfile()).toBeUndefined();
  expect(process.env.ONLYLOOPS_HOME).toBe(path.join(root, "state"));
  expect(Object.keys(process.env).filter(key => /^(ONLYLOOPS|LARK|LARKSUITE|FEISHU)_/.test(key))).toEqual(["ONLYLOOPS_HOME"]);
});

test("login shell restores the parent Node after startup changes PATH", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bash-"));
  const startup = path.join(dir, "startup");
  fs.writeFileSync(startup, "export PATH=/missing\n");
  const result = await runBashProcess({
    callId: "node-path", cwd: dir, sessionDir: dir, env: { PATH: "/usr/bin:/bin", HOME: dir, BASH_ENV: startup },
    command: "node -p process.execPath", timeoutSeconds: 5, maxOutputChars: 1024,
  });
  expect(result.exitCode).toBe(0);
  expect(result.output).toContain(process.execPath);
});
