import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemorySearchModule,
  MEMORY_SEARCH_PROMPT_FRAGMENT,
} from "../src/modules/memory-search/index.js";
import { SessionTree } from "../src/modules/tree-session/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-search-mod-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeSession(root: string, id: string): string {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const tree = new SessionTree(dir, id);
  tree.append("session_meta", { cwd: "/work/repo", sessionId: id });
  tree.append("user_message", { text: "hello" });
  return dir;
}

const dummyCtx = {
  sessionId: "cur",
  sessionDir: "/tmp/cur",
  cwd: "/work/repo",
  turn: 0,
  transcriptPath: "/tmp/cur/transcript.json",
};

describe("createMemorySearchModule", () => {
  it("stays silent when clean, disabled, env-disabled, or missing sessionsRoot", () => {
    const root = makeTempDir();
    const current = writeSession(root, "cur");

    // Only the current session exists -> clean sandbox -> silent
    expect(createMemorySearchModule({ sessionsRoot: root, currentSessionDir: current, env: {} }).promptFragment?.(dummyCtx)).toBeUndefined();
    expect(createMemorySearchModule({ env: {} }).promptFragment?.(dummyCtx)).toBeUndefined();

    // Another session exists, but explicitly disabled or env-disabled -> silent
    writeSession(root, "other");
    expect(createMemorySearchModule({ sessionsRoot: root, currentSessionDir: current, enabled: false, env: {} }).promptFragment?.(dummyCtx)).toBeUndefined();
    expect(createMemorySearchModule({ sessionsRoot: root, currentSessionDir: current, env: { ONLYLOOPS_SEARCH_DISABLED: "1" } }).promptFragment?.(dummyCtx)).toBeUndefined();
  });

  it("injects the static one-sentence hint when another session exists and caches it across turns", () => {
    const root = makeTempDir();
    const current = writeSession(root, "cur");
    const modBefore = createMemorySearchModule({ sessionsRoot: root, currentSessionDir: current, env: {} });
    expect(modBefore.promptFragment?.(dummyCtx)).toBeUndefined();

    // Adding a session mid-run must not mutate the already-created module's prompt prefix
    writeSession(root, "older");
    expect(modBefore.promptFragment?.(dummyCtx)).toBeUndefined();

    // New session sees the static hint
    const modAfter = createMemorySearchModule({ sessionsRoot: root, currentSessionDir: current, env: {} });
    expect(modAfter.promptFragment?.(dummyCtx)).toBe(MEMORY_SEARCH_PROMPT_FRAGMENT);
  });
});
