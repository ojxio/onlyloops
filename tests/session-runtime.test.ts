import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  readSessionRuntime,
  removeSessionRuntime,
  resolveRuntimeDaemonRpc,
  resolveRuntimeMcpRpc,
  sessionRuntimePath,
  updateSessionRuntime,
  writeSessionRuntime,
} from "../src/session-runtime.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-rt-"));
  dirs.push(dir);
  return dir;
}

describe("session runtime file", () => {
  it("writes runtime.json with 0600 permissions, merges updates, and cleans up on remove", () => {
    const dir = makeDir();
    writeSessionRuntime(dir, { sessionId: "s1", searchScope: "chat:a" });
    if (process.platform !== "win32") {
      expect(fs.statSync(sessionRuntimePath(dir)).mode & 0o777).toBe(0o600);
    }
    expect(readSessionRuntime(dir)).toEqual({ sessionId: "s1", searchScope: "chat:a" });

    updateSessionRuntime(dir, { daemon: { url: "http://127.0.0.1:4180", token: "tok-d" } });
    expect(resolveRuntimeDaemonRpc({ ONLYLOOPS_SESSION: dir })).toEqual({ url: "http://127.0.0.1:4180", token: "tok-d" });
    expect(resolveRuntimeMcpRpc({ ONLYLOOPS_SESSION: dir })).toEqual({ url: "http://127.0.0.1:4180", token: "tok-d" });

    updateSessionRuntime(dir, { mcp: { url: "http://127.0.0.1:5180", token: "tok-m" } });
    expect(resolveRuntimeMcpRpc({ ONLYLOOPS_SESSION: dir })).toEqual({ url: "http://127.0.0.1:5180", token: "tok-m" });

    updateSessionRuntime(dir, { searchScope: undefined });
    expect(readSessionRuntime(dir)?.searchScope).toBeUndefined();

    removeSessionRuntime(dir);
    expect(readSessionRuntime(dir)).toBeUndefined();
    removeSessionRuntime(dir);
  });

  it("ignores malformed or non-object runtime.json payloads", () => {
    const dir = makeDir();
    fs.writeFileSync(sessionRuntimePath(dir), "{not json", "utf8");
    expect(readSessionRuntime(dir)).toBeUndefined();
    fs.writeFileSync(sessionRuntimePath(dir), "[]", "utf8");
    expect(readSessionRuntime(dir)).toBeUndefined();
  });
});
