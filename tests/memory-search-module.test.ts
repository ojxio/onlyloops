import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMemorySearchPromptFragment,
  createMemorySearchModule,
  MEMORY_SEARCH_PROMPT_FRAGMENT,
} from "../src/modules/memory-search/index.js";
import { SessionTree } from "../src/modules/tree-session/index.js";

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

function writeSession(root: string, id: string, text = "hello"): { dir: string; entryId: string } {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const tree = new SessionTree(dir, id);
  tree.append("session_meta", { cwd: "/work/repo", sessionId: id });
  const entry = tree.append("user_message", { text });
  return { dir, entryId: entry.id };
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
});
