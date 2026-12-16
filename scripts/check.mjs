import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

const start = Date.now();
const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-check-")), "run.log");
const fd = fs.openSync(log, "wx", 0o600);
const result = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", ...process.argv.slice(2)], {
  stdio: ["ignore", fd, fd],
});
fs.closeSync(fd);
const text = stripVTControlCharacters(fs.readFileSync(log, "utf8"));
const build = text.match(/^\[build\] (.+)$/m)?.[1];
const passed = text.match(/^\s*Tests\s+(\d+) passed/m)?.[1];
const summary = `${((Date.now() - start) / 1000).toFixed(1)}s | ${log}`;
if (result.status === 0 && build && passed) {
  console.log(`${build} | ${passed} passed | ${summary}`);
} else {
  const lines = text.trim().split("\n");
  const index = lines.findIndex(line => /^\s*FAIL\s|error TS\d+|^Error:/.test(line));
  const excerpt = index < 0 ? lines.slice(-12) : lines.slice(index, index + 12);
  console.error(`Check failed | ${summary}\n${result.error ?? excerpt.join("\n").slice(0, 2000)}`);
  process.exitCode = result.status || 1;
}
