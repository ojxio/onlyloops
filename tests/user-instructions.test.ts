import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assembleKernel,
  buildSystemPrompt,
  createUserInstructionsModule,
  discoverProjectInstructionPaths,
  loadOnlyloopsSettings,
  loadHierarchicalInstructions,
  loadUserInstructions,
  saveOnlyloopsSettings,
  resolveOnlyloopsHome,
  resolveSessionDir,
  resolveUserInstructionsPath,
  type ModelTransport,
  type ProviderConfig,
} from "../src/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("user-instructions module (~/.onlyloops/AGENTS.md)", () => {
  it("resolves ONLYLOOPS_HOME override, explicit onlyloopsHome, and default homeDir/.onlyloops", () => {
    const base = makeTempDir("fl-ui-resolve-");
    const explicit = path.join(base, "explicit");
    const fromEnv = path.join(base, "from-env");
    const fakeHome = path.join(base, "home");

    expect(resolveOnlyloopsHome({ onlyloopsHome: explicit, env: { ONLYLOOPS_HOME: fromEnv }, homeDir: fakeHome })).toBe(
      path.resolve(explicit),
    );
    expect(resolveOnlyloopsHome({ env: { ONLYLOOPS_HOME: fromEnv }, homeDir: fakeHome })).toBe(path.resolve(fromEnv));
    expect(resolveOnlyloopsHome({ env: {}, homeDir: fakeHome })).toBe(path.join(fakeHome, ".onlyloops"));
    expect(resolveUserInstructionsPath({ env: { ONLYLOOPS_HOME: fromEnv } })).toBe(
      path.join(path.resolve(fromEnv), "AGENTS.md"),
    );
  });

  it("returns undefined cleanly for missing files, broken symlinks, directories, and whitespace-only files", () => {
    const dir = makeTempDir("fl-ui-empty-");

    // Missing file
    expect(loadUserInstructions({ onlyloopsHome: dir })).toBeUndefined();
    expect(createUserInstructionsModule({ onlyloopsHome: dir }).promptFragment?.({} as never)).toBeUndefined();

    // Whitespace-only file
    const agentsPath = path.join(dir, "AGENTS.md");
    fs.writeFileSync(agentsPath, "   \n\t\n  ", "utf-8");
    expect(loadUserInstructions({ onlyloopsHome: dir })).toBeUndefined();
    fs.unlinkSync(agentsPath);

    // Broken symlink
    fs.symlinkSync(path.join(dir, "does-not-exist.md"), agentsPath);
    expect(loadUserInstructions({ onlyloopsHome: dir })).toBeUndefined();
    fs.unlinkSync(agentsPath);

    // Directory named AGENTS.md
    fs.mkdirSync(agentsPath);
    expect(loadUserInstructions({ onlyloopsHome: dir })).toBeUndefined();
  });

  it("loads regular files and follows symlinks into <user_instructions>", () => {
    const dir = makeTempDir("fl-ui-symlink-");
    const targetFile = path.join(dir, "shared-rules.md");
    const flHome = path.join(dir, "onlyloops-home");
    fs.mkdirSync(flHome, { recursive: true });
    fs.writeFileSync(targetFile, "# Personal Rules\nAlways keep diffs small.\n", "utf-8");

    const linkPath = path.join(flHome, "AGENTS.md");
    fs.symlinkSync(targetFile, linkPath);

    const loaded = loadUserInstructions({ onlyloopsHome: flHome });
    expect(loaded).toBeDefined();
    expect(loaded!.path).toBe(linkPath);
    expect(loaded!.content).toBe("# Personal Rules\nAlways keep diffs small.");
    expect(loaded!.bytes).toBe(Buffer.byteLength("# Personal Rules\nAlways keep diffs small.\n", "utf-8"));
    expect(loaded!.truncated).toBe(false);

    const mod = createUserInstructionsModule({ onlyloopsHome: flHome });
    const frag = mod.promptFragment?.({} as never);
    expect(frag).toBe(`<user_instructions path="${linkPath}">\n# Personal Rules\nAlways keep diffs small.\n</user_instructions>`);
  });

  it("snapshots instructions once per module so mid-session edits do not invalidate prompt cache", () => {
    const dir = makeTempDir("fl-ui-cache-");
    const agentsPath = path.join(dir, "AGENTS.md");
    fs.writeFileSync(agentsPath, "Initial instruction v1\n", "utf-8");

    const mod = createUserInstructionsModule({ onlyloopsHome: dir });
    const first = mod.promptFragment?.({} as never);
    expect(first).toContain("Initial instruction v1");

    // Mutate file mid-session
    fs.writeFileSync(agentsPath, "Updated instruction v2\n", "utf-8");
    const second = mod.promptFragment?.({} as never);
    expect(second).toBe(first);
    expect(second).not.toContain("v2");
  });

  it("enforces maxChars truncation ceiling and respects enabled: false", () => {
    const dir = makeTempDir("fl-ui-trunc-");
    const agentsPath = path.join(dir, "AGENTS.md");
    fs.writeFileSync(agentsPath, "a".repeat(200), "utf-8");

    expect(loadUserInstructions({ onlyloopsHome: dir, enabled: false })).toBeUndefined();

    const loaded = loadUserInstructions({ onlyloopsHome: dir, maxChars: 50 });
    expect(loaded).toBeDefined();
    expect(loaded!.truncated).toBe(true);
    expect(loaded!.content).toBe(`${"a".repeat(50)}\n...[truncated]`);
  });

  it("injects user-global AGENTS.md via assembleKernel and keeps systemPrompt stable across turns", async () => {
    const dir = makeTempDir("fl-ui-kernel-");
    const flHome = path.join(dir, "onlyloops-home");
    const sessionsRoot = path.join(dir, "sessions");
    fs.mkdirSync(flHome, { recursive: true });
    const agentsPath = path.join(flHome, "AGENTS.md");
    fs.writeFileSync(agentsPath, "Prefer concise bullet points.\n", "utf-8");

    const { sessionId, sessionDir } = resolveSessionDir(sessionsRoot, "ui_kernel_test");
    const seenPrompts: string[] = [];
    const fakeTransport: ModelTransport = {
      async complete(_provider, req) {
        seenPrompts.push(req.systemPrompt);
        return {
          text: "ok",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
        };
      },
    };
    const fakeProviders: ProviderConfig[] = [
      {
        id: "test:provider",
        source: "custom",
        api: "openai-responses",
        baseUrl: "http://127.0.0.1:1",
        apiKey: "sk-test-1234567890",
        defaultModel: "test-model",
        models: ["test-model"],
        priority: 1,
      },
    ];

    const { kernel } = assembleKernel({
      sessionId,
      sessionDir,
      cwd: dir,
      onlyloopsHome: flHome,
      sandboxMode: "off",
      providers: fakeProviders,
      transport: fakeTransport,
    });

    await kernel.run("turn 1");
    // Mutate AGENTS.md before turn 2 to verify prompt prefix stays identical
    fs.writeFileSync(agentsPath, "Changed mid-session!\n", "utf-8");
    await kernel.run("turn 2");

    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[0]).toContain(`<user_instructions path="${agentsPath}">`);
    expect(seenPrompts[0]).toContain("Prefer concise bullet points.");
    expect(seenPrompts[1]).toBe(seenPrompts[0]);

    // Verify loadUserInstructions: false opts out cleanly
    const disabledPrompts: string[] = [];
    const { kernel: disabledKernel } = assembleKernel({
      sessionId: "ui_kernel_disabled",
      sessionDir: resolveSessionDir(sessionsRoot, "ui_kernel_disabled").sessionDir,
      cwd: dir,
      onlyloopsHome: flHome,
      loadUserInstructions: false,
      sandboxMode: "off",
      providers: fakeProviders,
      transport: {
        async complete(_provider, req) {
          disabledPrompts.push(req.systemPrompt);
          return {
            text: "ok",
            toolCalls: [],
            finishReason: "stop",
            usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
          };
        },
      },
    });
    await disabledKernel.run("turn 1");
    expect(disabledPrompts[0]).toBe(buildSystemPrompt({ transcriptPath: disabledKernel.transcript.transcriptPath }));
  });

  it("discovers hierarchical project AGENTS.md & APPEND_SYSTEM.md from git root down to cwd without duplicating symlinks", () => {
    const base = makeTempDir("fl-ui-hier-");
    const flHome = path.join(base, "onlyloops-home");
    const repo = path.join(base, "repo");
    const sub = path.join(repo, "packages", "app");
    fs.mkdirSync(flHome, { recursive: true });
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".onlyloops"), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });

    fs.writeFileSync(path.join(base, "AGENTS.md"), "OUTSIDE_GIT_ROOT\n", "utf-8");
    fs.writeFileSync(path.join(flHome, "AGENTS.md"), "GLOBAL_RULE\n", "utf-8");
    fs.writeFileSync(path.join(flHome, "APPEND_SYSTEM.md"), "GLOBAL_APPEND\n", "utf-8");
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "REPO_ROOT_RULE\n", "utf-8");
    fs.writeFileSync(path.join(sub, "AGENTS.md"), "SUBDIR_RULE\n", "utf-8");
    fs.symlinkSync(path.join(repo, "AGENTS.md"), path.join(repo, ".onlyloops", "AGENTS.md"));

    const projectPaths = discoverProjectInstructionPaths(sub);
    expect(projectPaths.map((p) => p.path)).toEqual([
      path.join(repo, "AGENTS.md"),
      path.join(sub, "AGENTS.md"),
    ]);

    const loaded = loadHierarchicalInstructions({ onlyloopsHome: flHome, cwd: sub });
    expect(loaded.map((l) => l.content)).toEqual([
      "GLOBAL_RULE",
      "GLOBAL_APPEND",
      "REPO_ROOT_RULE",
      "SUBDIR_RULE",
    ]);

    const mod = createUserInstructionsModule({ onlyloopsHome: flHome, cwd: sub });
    const frag = mod.promptFragment?.({} as never) ?? "";
    expect(frag.indexOf("GLOBAL_RULE")).toBeLessThan(frag.indexOf("REPO_ROOT_RULE"));
    expect(frag.indexOf("REPO_ROOT_RULE")).toBeLessThan(frag.indexOf("SUBDIR_RULE"));
    expect(frag).not.toContain("OUTSIDE_GIT_ROOT");
    expect(frag).toContain("<append_system");
    expect(frag).toContain("<project_instructions");

    const capped = loadHierarchicalInstructions({ onlyloopsHome: flHome, cwd: sub, maxChars: 20 });
    const totalChars = capped.reduce((s, item) => s + item.content.length, 0);
    expect(totalChars).toBeLessThanOrEqual(45);
    expect(capped.length).toBeLessThan(4);

    const userOnly = loadHierarchicalInstructions({ onlyloopsHome: flHome, cwd: sub, includeProjectAgents: false });
    expect(userOnly.map((l) => l.content)).toEqual(["GLOBAL_RULE", "GLOBAL_APPEND"]);
  });

  it("loads and merges user + project settings.json with project precedence and safe malformed fallback", () => {
    const base = makeTempDir("fl-settings-");
    const flHome = path.join(base, "home");
    const project = path.join(base, "project");
    fs.mkdirSync(flHome, { recursive: true });
    fs.mkdirSync(path.join(project, ".onlyloops"), { recursive: true });

    saveOnlyloopsSettings(
      { model: "gpt-5", sandbox: "read-only", maxTurns: 20, allowNetwork: false },
      path.join(flHome, "settings.json"),
    );
    saveOnlyloopsSettings(
      { model: "claude-opus-4-6", reasoningEffort: "high", loadProjectInstructions: false },
      path.join(project, ".onlyloops", "settings.json"),
    );

    const loaded = loadOnlyloopsSettings({ onlyloopsHome: flHome, cwd: project });
    expect(loaded.loadedPaths).toHaveLength(2);
    expect(loaded.settings).toEqual({
      model: "claude-opus-4-6",
      sandbox: "read-only",
      maxTurns: 20,
      allowNetwork: false,
      reasoningEffort: "high",
      loadProjectInstructions: false,
    });

    fs.writeFileSync(path.join(project, ".onlyloops", "settings.json"), "{ invalid json", "utf-8");
    const fallback = loadOnlyloopsSettings({ onlyloopsHome: flHome, cwd: project });
    expect(fallback.settings.model).toBe("gpt-5");
    expect(fallback.loadedPaths).toHaveLength(1);
  });

  it("discovers CLAUDE.md as a fallback when AGENTS.md is absent, and prioritizes AGENTS.md when both coexist", () => {
    const base = makeTempDir("fl-claude-md-");
    const flHome = path.join(base, "home");
    const claudeOnlyRepo = path.join(base, "claude-only");
    const mixedRepo = path.join(base, "mixed");
    const nestedSub = path.join(mixedRepo, "packages", "web");
    fs.mkdirSync(flHome, { recursive: true });
    fs.mkdirSync(path.join(claudeOnlyRepo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(mixedRepo, ".git"), { recursive: true });
    fs.mkdirSync(nestedSub, { recursive: true });

    // Case 1: repo with only CLAUDE.md
    fs.writeFileSync(path.join(claudeOnlyRepo, "CLAUDE.md"), "CLAUDE_ONLY_RULE", "utf-8");
    const onlyLoaded = loadHierarchicalInstructions({ onlyloopsHome: flHome, cwd: claudeOnlyRepo });
    expect(onlyLoaded.map((i) => ({ scope: i.scope, content: i.content }))).toEqual([
      { scope: "project", content: "CLAUDE_ONLY_RULE" },
    ]);

    // Case 2: root has both AGENTS.md and CLAUDE.md (AGENTS.md wins), nested dir has only CLAUDE.md (fallback)
    fs.writeFileSync(path.join(mixedRepo, "AGENTS.md"), "ROOT_AGENTS_RULE", "utf-8");
    fs.writeFileSync(path.join(mixedRepo, "CLAUDE.md"), "ROOT_CLAUDE_IGNORED", "utf-8");
    fs.writeFileSync(path.join(nestedSub, "CLAUDE.md"), "NESTED_CLAUDE_RULE", "utf-8");

    const mixedLoaded = loadHierarchicalInstructions({ onlyloopsHome: flHome, cwd: nestedSub });
    expect(mixedLoaded.map((i) => i.content)).toEqual(["ROOT_AGENTS_RULE", "NESTED_CLAUDE_RULE"]);
  });
});
