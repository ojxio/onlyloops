import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

// Exercise the actual runner and its exit status without touching the parent build.
test.each(["check", "vitest"])("%s rejects a competing build and fails on drift", runner => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "build-race-"));
  for (const file of ["package.json", "pnpm-lock.yaml", "tsconfig.json", "vitest.config.ts", "scripts", "src"]) {
    fs.cpSync(file, path.join(cwd, file), { recursive: true });
  }
  fs.symlinkSync(path.resolve("node_modules"), path.join(cwd, "node_modules"), "dir");
  fs.mkdirSync(path.join(cwd, "tests"));
  fs.cpSync("tests/fixtures", path.join(cwd, "tests/fixtures"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "tests/race.test.ts"), `
    import { spawnSync } from "node:child_process";
    import fs from "node:fs";
    import { test, expect } from "vitest";
    import { environmentProfile } from "../src/feishu-profile.js";

    test("hold the worker open while another build tries to replace its CLI", () => {
      expect(environmentProfile()).toBeUndefined();
      const before = fs.readFileSync("dist/build.json", "utf8");
      const cli = fs.readFileSync("dist/cli.js", "utf8");
      if (process.env.DRIFT === "check") fs.appendFileSync("src/cli.ts", "\\n// candidate B\\n");
      const other = spawnSync(process.execPath, ["scripts/build.mjs"], { encoding: "utf8" });
      expect(other.status).toBe(1);
      expect(other.stderr).toContain("Build or test already running");
      expect(fs.readFileSync("dist/build.json", "utf8")).toBe(before);
      expect(fs.readFileSync("dist/cli.js", "utf8")).toBe(cli);
      if (process.env.DRIFT === "vitest") fs.appendFileSync("dist/cli.js", "\\n// changed\\n");
      fs.writeFileSync("worker-finished.log", "ok");
    });
  `);
  const args = runner === "check" ? ["scripts/check.mjs"] : ["node_modules/vitest/vitest.mjs", "run"];
  const result = spawnSync(process.execPath, args, {
    cwd, encoding: "utf8", timeout: 20_000,
    env: { ...process.env, DRIFT: runner, LARKSUITE_CLI_PROFILE: "fixture-only" },
  });
  const log = result.stdout + result.stderr;
  expect(fs.existsSync(path.join(cwd, "worker-finished.log")), log).toBe(true);
  expect(result.status, log).toBe(1);
  expect(log).toContain("Build inputs or dist changed during tests");
  expect(fs.existsSync(path.join(cwd, ".dist-build.lock"))).toBe(false);
});
