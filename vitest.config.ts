import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

// Sanitize before Vitest snapshots the worker environment.
const home = os.homedir();
const state = process.env.ONLYLOOPS_HOME || path.join(home, ".onlyloops");
const protectedPaths = ["settings.json", "models.json", "auth.json", "chats.json", "host/current", "host/previous"]
  .map(file => path.resolve(state, file));
const serviceDirs = [
  path.join(home, ".config/systemd/user"), path.join(home, "Library/LaunchAgents"),
];
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ol-"));
process.once("exit", () => fs.rmSync(root, { recursive: true, force: true }));
for (const key of Object.keys(process.env)) {
  if (/^(ONLYLOOPS|LARK|LARKSUITE|FEISHU)_/.test(key)) delete process.env[key];
}
for (const dir of ["home", "state", "tmp"]) fs.mkdirSync(path.join(root, dir));
process.env.HOME = path.join(root, "home");
process.env.ONLYLOOPS_HOME = path.join(root, "state");
process.env.TMPDIR = path.join(root, "tmp");

export default defineConfig({
  test: {
    provide: { protectedPaths, serviceDirs },
    setupFiles: ["./tests/fixtures/setup.ts"],
    globalSetup: ["./scripts/test-setup.mjs"],
    environment: "node",
    testTimeout: 30_000,
    include: ["tests/**/*.test.ts"],
  },
});
