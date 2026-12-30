import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assembleKernel } from "../src/runtime.js";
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

  it("overwrites stale runtime.json on assembleKernel, preserves sessionScopeKey over undefined, and removes on kernel.close()", async () => {
    const dir = makeDir();
    writeSessionRuntime(dir, {
      sessionId: "old",
      mcp: { url: "http://127.0.0.1:9", token: "stale-token" },
      workspace: { uri: "feishu-drive://folder/stale", command: "onlyloops ws" },
      searchScope: "stale:scope",
    });

    const { kernel } = assembleKernel({
      sessionId: "cur",
      sessionDir: dir,
      cwd: dir,
      sandboxMode: "off",
      providers: [],
      sessionScopeKey: "feishu:dev:oc_keep",
      runtimeState: { searchScope: undefined, sessionId: undefined, feishuHistoryCommand: "onlyloops feishu history", personalSendCommand: "personal_send_draft" },
    });

    expect(readSessionRuntime(dir)).toEqual({
      sessionId: "cur",
      searchScope: "feishu:dev:oc_keep",
      feishuHistoryCommand: "onlyloops feishu history",
      personalSendCommand: "personal_send_draft",
    });

    updateSessionRuntime(dir, { daemon: { url: "http://127.0.0.1:4181", token: "tok-x" } });
    expect(readSessionRuntime(dir)?.personalSendCommand).toBe("personal_send_draft");

    await kernel.close();
    expect(readSessionRuntime(dir)).toBeUndefined();
  });
});
