import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderConfig } from "../src/core/types.js";
import {
  buildMemorySearchPromptFragment,
  createMemorySearchModule,
  MEMORY_SEARCH_PROMPT_FRAGMENT,
  readSessionScopeKey,
  resolveSearchDbPath,
  syncSessionIndex,
} from "../src/modules/memory-search/index.js";
import { createTreeSessionModule, SessionTree } from "../src/modules/tree-session/index.js";
import { assembleKernel } from "../src/runtime.js";

const CLI = path.resolve(process.cwd(), "dist/cli.js");
const tempDirs: string[] = [];

function makeTempDir(prefix = "ol-search-mod-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeSession(
  root: string,
  id: string,
  text = "hello",
  scopeKey?: string,
): { dir: string; entryId: string; tree: SessionTree } {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const tree = new SessionTree(dir, id);
  tree.append("session_meta", { cwd: "/work/repo", sessionId: id, ...(scopeKey ? { scopeKey } : {}) });
  const entry = tree.append("user_message", { text });
  return { dir, entryId: entry.id, tree };
}

const dummyCtx = {
  sessionId: "cur",
  sessionDir: "/tmp/cur",
  cwd: "/work/repo",
  turn: 0,
  transcriptPath: "/tmp/cur/transcript.json",
};

const mockProvider: ProviderConfig = {
  id: "mock",
  name: "Mock",
  source: "custom",
  api: "openai-responses",
  baseUrl: "http://127.0.0.1:1",
  authMode: "none",
  models: [{ id: "mock-model" }],
  defaultModel: "mock-model",
  priority: 1,
};

describe("createMemorySearchModule", () => {
  it("stays silent when clean, disabled, env-disabled, or missing sessionsRoot", () => {
    const root = makeTempDir();
    const current = writeSession(root, "cur").dir;

    expect(createMemorySearchModule({ sessionsRoot: root, currentSessionDir: current, env: {} }).promptFragment?.(dummyCtx)).toBeUndefined();
    expect(createMemorySearchModule({ env: {} }).promptFragment?.(dummyCtx)).toBeUndefined();

    writeSession(root, "other");
    expect(createMemorySearchModule({ sessionsRoot: root, currentSessionDir: current, enabled: false, env: {} }).promptFragment?.(dummyCtx)).toBeUndefined();
    expect(createMemorySearchModule({ sessionsRoot: root, currentSessionDir: current, env: { ONLYLOOPS_SEARCH_DISABLED: "1" } }).promptFragment?.(dummyCtx)).toBeUndefined();
  });

  it("uses concise commands for default store and includes --sessions-dir for custom stores", () => {
    const home = makeTempDir("ol-home-");
    const defaultRoot = path.join(home, "sessions");
    const customRoot = path.join(makeTempDir("ol custom's-"), "store");
    fs.mkdirSync(customRoot, { recursive: true });

    expect(buildMemorySearchPromptFragment(defaultRoot, undefined, { ONLYLOOPS_HOME: home })).toBe(MEMORY_SEARCH_PROMPT_FRAGMENT);

    const { entryId } = writeSession(customRoot, "older", "custom_store_needle");
    const { dir: current } = writeSession(customRoot, "cur", "current");
    const mod = createMemorySearchModule({ sessionsRoot: customRoot, currentSessionDir: current, env: { ONLYLOOPS_HOME: home } });
    const hint = mod.promptFragment?.(dummyCtx) ?? "";
    const quoted = `'${customRoot.replaceAll("'", "'\\''")}'`;
    expect(hint).toContain(`onlyloops search --sessions-dir ${quoted} <query>`);
    expect(hint).toContain(`onlyloops search show --sessions-dir ${quoted} <session_id> --around <entry_id>`);

    const searchRes = spawnSync(process.execPath, [CLI, "search", "--sessions-dir", customRoot, "custom_store_needle", "--json"], { encoding: "utf8" });
    expect(searchRes.status).toBe(0);
    expect(JSON.parse(searchRes.stdout.trim()).data.items[0]?.session_id).toBe("older");

    const showRes = spawnSync(process.execPath, [CLI, "search", "show", "--sessions-dir", customRoot, "older", "--around", entryId, "--json"], { encoding: "utf8" });
    expect(showRes.status).toBe(0);
    expect(JSON.parse(showRes.stdout.trim()).data.target_entry_id).toBe(entryId);
  });

  it("caches fragment evaluation across mid-session changes and disables injection for IM JSON modes", () => {
    const home = makeTempDir("ol-home-");
    const root = path.join(home, "sessions");
    fs.mkdirSync(root, { recursive: true });
    const current = writeSession(root, "cur").dir;
    const modBefore = createMemorySearchModule({ sessionsRoot: root, currentSessionDir: current, env: { ONLYLOOPS_HOME: home } });
    expect(modBefore.promptFragment?.(dummyCtx)).toBeUndefined();

    writeSession(root, "older");
    expect(modBefore.promptFragment?.(dummyCtx)).toBeUndefined();

    const modAfter = createMemorySearchModule({ sessionsRoot: root, currentSessionDir: current, env: { ONLYLOOPS_HOME: home } });
    expect(modAfter.promptFragment?.(dummyCtx)).toBe(MEMORY_SEARCH_PROMPT_FRAGMENT);

    const cliSrc = fs.readFileSync(path.resolve(process.cwd(), "src/cli.ts"), "utf8");
    expect(cliSrc).toContain('memorySearch: parsed.flags["im-json"] || parsed.flags["feishu-json"] ? false : settings.memorySearch');
  });

  it("gates prompt injection by scopeKey before and after indexing, and handles stale or corrupt search.db", () => {
    const home = makeTempDir("ol-home-");
    const root = path.join(home, "sessions");
    fs.mkdirSync(root, { recursive: true });
    const current = writeSession(root, "cur", "current", "feishu:dev:oc_A").dir;
    writeSession(root, "legacy", "legacy text");
    writeSession(root, "chatB", "other chat", "feishu:dev:oc_B");

    // Pre-index: only legacy and chatB exist, so chatA must stay silent.
    expect(createMemorySearchModule({
      sessionsRoot: root,
      currentSessionDir: current,
      scopeKey: "feishu:dev:oc_A",
      env: { ONLYLOOPS_HOME: home },
    }).promptFragment?.(dummyCtx)).toBeUndefined();

    // Also respects searchScope from currentSessionDir/runtime.json even without env.ONLYLOOPS_SESSION.
    fs.writeFileSync(path.join(current, "runtime.json"), JSON.stringify({ searchScope: "feishu:dev:oc_A" }));
    expect(createMemorySearchModule({
      sessionsRoot: root,
      currentSessionDir: current,
      env: { ONLYLOOPS_HOME: home },
    }).promptFragment?.(dummyCtx)).toBeUndefined();
    fs.rmSync(path.join(current, "runtime.json"), { force: true });

    // Sync search.db while only chatB + legacy exist; chatA stays silent.
    syncSessionIndex(root);
    expect(createMemorySearchModule({
      sessionsRoot: root,
      currentSessionDir: current,
      scopeKey: "feishu:dev:oc_A",
      env: { ONLYLOOPS_HOME: home },
    }).promptFragment?.(dummyCtx)).toBeUndefined();

    // Add an unindexed session in chatA; must fall back to JSONL and activate immediately.
    const chatA = writeSession(root, "chatA", "same chat", "feishu:dev:oc_A");
    expect(createMemorySearchModule({
      sessionsRoot: root,
      currentSessionDir: current,
      scopeKey: "feishu:dev:oc_A",
      env: { ONLYLOOPS_HOME: home },
    }).promptFragment?.(dummyCtx)).toBe(MEMORY_SEARCH_PROMPT_FRAGMENT);

    // Sync with chatA present, then verify corrupt search.db still falls back cleanly.
    syncSessionIndex(root);
    fs.writeFileSync(resolveSearchDbPath(root), "not a sqlite database");
    expect(createMemorySearchModule({
      sessionsRoot: root,
      currentSessionDir: current,
      scopeKey: "feishu:dev:oc_A",
      env: { ONLYLOOPS_HOME: home },
    }).promptFragment?.(dummyCtx)).toBe(MEMORY_SEARCH_PROMPT_FRAGMENT);

    // Verify first non-empty scopeKey wins, chunk boundaries work, and uncommitted bytes are ignored.
    chatA.tree.append("session_meta", { scopeKey: "feishu:dev:oc_B" });
    expect(chatA.tree.getScopeKey()).toBe("feishu:dev:oc_A");
    const longFiller = "x".repeat(70 * 1024);
    const chunked = writeSession(root, "chunked", longFiller);
    chunked.tree.append("session_meta", { scopeKey: "feishu:dev:oc_C" });
    const filePath = path.join(chunked.dir, "session.jsonl");
    const committedBytes = fs.statSync(filePath).size;
    fs.appendFileSync(filePath, JSON.stringify({ id: "e_uncommitted", parentId: null, type: "session_meta", timestamp: new Date().toISOString(), data: { scopeKey: "feishu:dev:oc_UNCOMMITTED" } }) + "\n");
    expect(readSessionScopeKey({ filePath, committedBytes })).toBe("feishu:dev:oc_C");

    const uncommittedOnly = writeSession(root, "uncommitted", "hi");
    const uPath = path.join(uncommittedOnly.dir, "session.jsonl");
    const uCommitted = fs.statSync(uPath).size;
    fs.appendFileSync(uPath, JSON.stringify({ id: "e_u2", parentId: null, type: "session_meta", timestamp: new Date().toISOString(), data: { scopeKey: "feishu:dev:oc_NOPE" } }) + "\n");
    expect(readSessionScopeKey({ filePath: uPath, committedBytes: uCommitted })).toBe("");

    // Stale search.db entry with updated mtime/bytes still falls back to JSONL.
    fs.rmSync(resolveSearchDbPath(root), { force: true });
    const staleDir = writeSession(root, "stale", "hello", "feishu:dev:oc_OLD").dir;
    syncSessionIndex(root);
    const staleFile = path.join(staleDir, "session.jsonl");
    fs.writeFileSync(staleFile, fs.readFileSync(staleFile, "utf8").replace("oc_OLD", "oc_NEW"));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(staleFile, future, future);
    expect(createMemorySearchModule({
      sessionsRoot: root,
      currentSessionDir: current,
      scopeKey: "feishu:dev:oc_NEW",
      env: { ONLYLOOPS_HOME: home },
    }).promptFragment?.(dummyCtx)).toBe(MEMORY_SEARCH_PROMPT_FRAGMENT);
    expect(createMemorySearchModule({
      sessionsRoot: root,
      currentSessionDir: current,
      scopeKey: "feishu:dev:oc_OLD",
      env: { ONLYLOOPS_HOME: home },
    }).promptFragment?.(dummyCtx)).toBeUndefined();
  });
});

describe("sessionScopeKey wiring", () => {
  it("persists scopeKey on new sessions without backfilling legacy sessions", () => {
    const root = makeTempDir("ol-scope-tree-");
    const newDir = path.join(root, "s_new");
    const newMod = createTreeSessionModule(newDir, "s_new", { scopeKey: "feishu:dev:oc_A" });
    newMod.onSessionStart?.({ sessionId: "s_new", sessionDir: newDir, cwd: "/work/repo", turn: 0, transcriptPath: path.join(newDir, "transcript.json") }, () => {});
    expect(newMod.tree.getScopeKey()).toBe("feishu:dev:oc_A");

    const legacyDir = writeSession(root, "s_legacy", "old").dir;
    const legacyMod = createTreeSessionModule(legacyDir, "s_legacy", { scopeKey: "feishu:dev:oc_A" });
    legacyMod.onSessionStart?.({ sessionId: "s_legacy", sessionDir: legacyDir, cwd: "/work/repo", turn: 0, transcriptPath: path.join(legacyDir, "transcript.json") }, () => {});
    expect(legacyMod.tree.getScopeKey()).toBeUndefined();
  });

  it("locks searchScope in runtime.json for assembled kernels, rejects conflicts, and emits --sessions-dir when subprocess ONLYLOOPS_HOME differs", async () => {
    const home = makeTempDir("ol-home-");
    const root = path.join(home, "sessions");
    const sessionDir = path.join(root, "cur");
    fs.mkdirSync(sessionDir, { recursive: true });
    writeSession(root, "prior", "needle", "feishu:dev:oc_A");

    expect(() => assembleKernel({
      sessionId: "cur",
      sessionDir,
      cwd: home,
      sandboxMode: "off",
      providers: [mockProvider],
      sessionScopeKey: "feishu:dev:oc_A",
      runtimeState: { searchScope: "feishu:dev:oc_B" },
    })).toThrow(/Conflicting sessionScopeKey/);

    let seenScope: string | undefined;
    let seenPrompt: string | undefined;
    let calls = 0;
    const { kernel } = assembleKernel({
      sessionId: "cur",
      sessionDir,
      cwd: home,
      sandboxMode: "off",
      providers: [mockProvider],
      onlyloopsHome: home,
      sessionScopeKey: "feishu:dev:oc_A",
      memorySearchSessionsRoot: root,
      transport: {
        async complete(_provider, req) {
          calls += 1;
          seenPrompt = req.systemPrompt;
          if (calls === 1) {
            return {
              text: "",
              toolCalls: [{ id: "c1", name: "bash", arguments: { command: 'node -e "console.log(JSON.parse(require(\'fs\').readFileSync(process.env.ONLYLOOPS_SESSION+\'/runtime.json\',\'utf8\')).searchScope)"', description: "check runtime searchScope" } }],
              usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
              stopReason: "tool_calls",
            };
          }
          const last = [...req.items].reverse().find((item) => item.type === "function_call_output");
          seenScope = last?.type === "function_call_output" ? last.output.split("\n")[0] : undefined;
          return {
            text: "ok",
            toolCalls: [],
            usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
            stopReason: "stop",
          };
        },
      },
    });
    await kernel.run("check");
    expect(seenScope).toBe("feishu:dev:oc_A");
    expect(new SessionTree(sessionDir, "cur").getScopeKey()).toBe("feishu:dev:oc_A");
    // Because extraEnv did not set ONLYLOOPS_HOME, the subprocess needs --sessions-dir to hit `home/sessions`.
    expect(seenPrompt).toContain(`--sessions-dir '${root.replaceAll("'", "'\\''")}'`);
  });
});
