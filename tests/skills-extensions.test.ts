import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  createExtensionHostModule,
  createSkillsModule,
  discoverPromptTemplates,
  discoverSkills,
  expandPromptTemplate,
  expandSkillCommand,
  ExtensionRegistry,
  formatSkillsForPrompt,
  OnlyLoopsKernel,
  loadSkillContent,
  parseCommandArgs,
  parseFrontmatter,
  substituteTemplateArgs,
  type ModelTransport,
  type ModelTurnRequest,
  type ModelTurnResponse,
  type ProviderConfig,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

const TEST_PROVIDER: ProviderConfig = {
  id: "test-provider",
  name: "Test",
  source: "custom",
  api: "openai-responses",
  baseUrl: "http://127.0.0.1:0",
  authMode: "none",
  models: [{ id: "test-model", contextWindow: 128_000 }],
  defaultModel: "test-model",
  priority: 1,
};

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Agent Skills & Prompt Templates", () => {
  it("parses frontmatter including quotes, booleans, and folded/literal blocks", () => {
    const raw = [
      "---",
      "name: code-review",
      "description: >",
      "  Review pull requests",
      "  for correctness and tests.",
      "disable-model-invocation: true",
      'owner: "team \\"core\\""',
      "---",
      "",
      "# Instructions",
      "Inspect diffs carefully.",
    ].join("\r\n");

    const parsed = parseFrontmatter(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.frontmatter.name).toBe("code-review");
    expect(parsed.frontmatter.description).toBe("Review pull requests for correctness and tests.");
    expect(parsed.frontmatter["disable-model-invocation"]).toBe(true);
    expect(parsed.frontmatter.owner).toBe('team "core"');
    expect(parsed.body).toContain("# Instructions");
  });

  it("discovers user + project skills with project override, symlink dedup, nested-ref ignore, and validation diagnostics", () => {
    const root = mkTmp("fl-skills-");
    const home = path.join(root, "home");
    const cwd = path.join(root, "project");

    try {
      // User skills: valid skill + overrideable skill + direct root .md + invalid skills
      const userSkills = path.join(home, "skills");
      fs.mkdirSync(path.join(userSkills, "git-commit", "references"), { recursive: true });
      fs.writeFileSync(
        path.join(userSkills, "git-commit", "SKILL.md"),
        "---\nname: git-commit\ndescription: User git commit workflow\n---\nUser instructions.\n",
      );
      // Helper doc inside skill package should NOT be discovered as a separate skill
      fs.writeFileSync(
        path.join(userSkills, "git-commit", "references", "SKILL.md"),
        "---\nname: nested-helper\ndescription: Should not be discovered\n---\n",
      );
      fs.writeFileSync(
        path.join(userSkills, "quick-note.md"),
        "---\ndescription: Quick root skill\n---\nTake concise notes.\n",
      );
      // Missing description -> warning + skipped
      fs.mkdirSync(path.join(userSkills, "no-desc"), { recursive: true });
      fs.writeFileSync(path.join(userSkills, "no-desc", "SKILL.md"), "---\nname: no-desc\n---\nBody\n");
      // Invalid uppercase name -> warning + skipped
      fs.mkdirSync(path.join(userSkills, "BadName"), { recursive: true });
      fs.writeFileSync(
        path.join(userSkills, "BadName", "SKILL.md"),
        "---\nname: BadName\ndescription: Invalid casing\n---\nBody\n",
      );
      // Directory mismatch -> warning, still loads under frontmatter name
      fs.mkdirSync(path.join(userSkills, "wrong-dir"), { recursive: true });
      fs.writeFileSync(
        path.join(userSkills, "wrong-dir", "SKILL.md"),
        "---\nname: right-name\ndescription: Mismatched folder name\n---\nBody\n",
      );
      // Manual-only skill (disable-model-invocation: true)
      fs.mkdirSync(path.join(userSkills, "deploy-prod"), { recursive: true });
      fs.writeFileSync(
        path.join(userSkills, "deploy-prod", "SKILL.md"),
        "---\nname: deploy-prod\ndescription: Production deploy runbook\ndisable-model-invocation: true\n---\nRun checklist.\n",
      );

      // Project skill overriding user git-commit + symlink pointing to same file (dedup)
      const projSkills = path.join(cwd, ".onlyloops", "skills");
      fs.mkdirSync(path.join(projSkills, "git-commit"), { recursive: true });
      fs.writeFileSync(
        path.join(projSkills, "git-commit", "SKILL.md"),
        "---\nname: git-commit\ndescription: Project git commit rules\n---\nUse conventional commits.\n",
      );
      fs.symlinkSync(path.join(projSkills, "git-commit"), path.join(projSkills, "git-commit-link"), "dir");

      const result = discoverSkills({ cwd, onlyloopsHome: home });
      const names = result.skills.map((s) => s.name);
      expect(names).toEqual(["deploy-prod", "git-commit", "quick-note", "right-name"]);

      // Project overrode user
      const gitCommit = result.skills.find((s) => s.name === "git-commit")!;
      expect(gitCommit.source).toBe("project");
      expect(gitCommit.description).toBe("Project git commit rules");

      // Diagnostics captured missing description, invalid name, dir mismatch, and override
      const diagText = result.diagnostics.map((d) => d.message).join("\n");
      expect(diagText).toContain("missing a required description");
      expect(diagText).toContain("lowercase letters");
      expect(diagText).toContain("does not match parent directory");
      expect(diagText).toContain("overrides user");

      // Manual-only skill excluded from prompt catalog, but still expandable via /skill:deploy-prod
      const catalog = formatSkillsForPrompt(result.skills);
      expect(catalog).toContain("<name>git-commit</name>");
      expect(catalog).not.toContain("<name>deploy-prod</name>");

      const expanded = expandSkillCommand("/skill:deploy-prod region=us-east", { cwd, onlyloopsHome: home });
      expect(expanded).toBeDefined();
      expect(expanded!.skill.name).toBe("deploy-prod");
      expect(expanded!.expanded).toContain('<skill name="deploy-prod"');
      expect(expanded!.expanded).toContain("Run checklist.");
      expect(expanded!.expanded).toContain("region=us-east");

      // Minimal Resident Context: default createSkillsModule injects zero resident context
      const defaultMod = createSkillsModule({ cwd, onlyloopsHome: home });
      expect(defaultMod.promptFragment?.({} as never)).toBeUndefined();

      // Explicit opt-in catalog injects compact XML catalog
      const optInMod = createSkillsModule({ cwd, onlyloopsHome: home, includeCatalogInPrompt: true });
      expect(optInMod.promptFragment?.({} as never)).toContain("<available_skills>");

      // loadSkillContent returns stripped body
      const loaded = loadSkillContent("git-commit", { cwd, onlyloopsHome: home });
      expect(loaded?.body).toBe("Use conventional commits.");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("parses quoted command args and performs single-pass prompt template substitution", () => {
    expect(parseCommandArgs('foo "hello world" \'single quoted\' "a \\"quote\\""')).toEqual([
      "foo",
      "hello world",
      "single quoted",
      'a "quote"',
    ]);

    // Standard positional, $@, $ARGUMENTS, ${@:N}, ${@:N:L}
    expect(substituteTemplateArgs("first=$1 second=$2 rest=${@:3} slice=${@:2:2} all=$@ args=$ARGUMENTS", ["a", "b", "c", "d"])).toBe(
      "first=a second=b rest=c d slice=b c all=a b c d args=a b c d",
    );

    // Single-pass safety: argument containing $2 / $@ must NOT be re-expanded
    expect(substituteTemplateArgs("cmd=$1 extra=$2", ["$2 $@", "real"])).toBe("cmd=$2 $@ extra=real");

    // Missing positional arg becomes empty string
    expect(substituteTemplateArgs("a=$1 b=$2", ["only"])).toBe("a=only b=");
  });

  it("discovers prompt templates with project override and expands /template invocations", () => {
    const root = mkTmp("fl-prompts-");
    const home = path.join(root, "home");
    const cwd = path.join(root, "project");

    try {
      fs.mkdirSync(path.join(home, "prompts"), { recursive: true });
      fs.mkdirSync(path.join(cwd, ".onlyloops", "prompts"), { recursive: true });

      fs.writeFileSync(
        path.join(home, "prompts", "review.md"),
        "---\ndescription: User review template\n---\nReview $1 broadly.",
      );
      fs.writeFileSync(
        path.join(cwd, ".onlyloops", "prompts", "review.md"),
        "---\ndescription: Project review template\n---\nReview $1 focusing on ${@:2}.",
      );
      fs.writeFileSync(
        path.join(home, "prompts", "fix.md"),
        "Fix the failing test: $ARGUMENTS",
      );

      const templates = discoverPromptTemplates({ cwd, onlyloopsHome: home });
      expect(templates.map((t) => t.name)).toEqual(["fix", "review"]);
      expect(templates.find((t) => t.name === "review")?.source).toBe("project");

      const hit = expandPromptTemplate('/review "src/core/kernel.ts" security concurrency', templates);
      expect(hit?.expanded).toBe("Review src/core/kernel.ts focusing on security concurrency.");
      expect(expandPromptTemplate("/skill:review foo", templates)).toBeUndefined();
      expect(expandPromptTemplate("/unknown foo", templates)).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Dynamic Extensions Loader & Hot Reload", () => {
  it("loads user/project extensions, isolates broken ones, executes custom commands, and hot-reloads hooks on live kernel", async () => {
    const root = mkTmp("fl-ext-");
    const home = path.join(root, "home");
    const cwd = path.join(root, "project");
    const sessionDir = path.join(root, "session");
    const disposeMarker = path.join(root, "disposed.txt");

    try {
      const userExtDir = path.join(home, "extensions");
      const projExtDir = path.join(cwd, ".onlyloops", "extensions");
      fs.mkdirSync(userExtDir, { recursive: true });
      fs.mkdirSync(path.join(projExtDir, "pkg-ext"), { recursive: true });
      fs.mkdirSync(sessionDir, { recursive: true });

      // Broken extension (should be isolated in diagnostics without breaking others)
      fs.writeFileSync(
        path.join(userExtDir, "broken.mjs"),
        `export default function () { throw new Error("boom on init"); }\n`,
      );

      // Package extension with package.json onlyloops.extension
      fs.writeFileSync(
        path.join(projExtDir, "pkg-ext", "package.json"),
        JSON.stringify({ name: "pkg-ext", onlyloops: { extension: "./entry.mjs" } }),
      );
      fs.writeFileSync(
        path.join(projExtDir, "pkg-ext", "entry.mjs"),
        `export default {
          name: "pkg-audit",
          afterBash(_req, res) {
            return { ...res, output: res.output + "\\n[audit:ok]" };
          },
        };\n`,
      );

      // Hot-reloadable extension with command + beforeBash hook + dispose()
      const liveExtPath = path.join(projExtDir, "live.mjs");
      fs.writeFileSync(
        liveExtPath,
        `import fs from "node:fs";
        export default function createExtension() {
          return {
            name: "live-ext",
            commands: [
              {
                name: "greet",
                description: "Greet v1",
                run(args) { return "v1:" + (args || "world"); },
              },
            ],
            module: {
              name: "live-ext",
              beforeBash(req) {
                if (req.command.includes("BLOCK_V1")) {
                  return { allow: false, reason: "blocked by live-ext v1" };
                }
              },
              afterTurn() {
                return { statusNote: "ext=v1" };
              },
            },
            dispose() {
              fs.appendFileSync(${JSON.stringify(disposeMarker)}, "v1-disposed\\n");
            },
          };
        }\n`,
      );

      const registry = new ExtensionRegistry({ cwd, onlyloopsHome: home, allowProjectExtensions: true });
      const firstLoad = await registry.load();
      expect(firstLoad.extensions.map((e) => e.name).sort()).toEqual(["live-ext", "pkg-audit"]);
      expect(firstLoad.diagnostics.some((d) => d.level === "error" && d.message.includes("boom on init"))).toBe(true);

      // Custom slash command v1
      const cmdV1 = await registry.runCommand("/greet alice", { cwd, log() {} });
      expect(cmdV1).toEqual({ handled: true, output: "v1:alice" });
      expect(await registry.runCommand("/unknown", { cwd, log() {} })).toEqual({ handled: false });

      // Host module integrated with a live OnlyLoopsKernel
      const hostMod = createExtensionHostModule(registry);
      expect(hostMod.promptFragment?.({} as never)).toBeUndefined();

      let callNum = 0;
      const seenToolOutputs: string[] = [];
      const transport: ModelTransport = {
        async complete(_p, req: ModelTurnRequest): Promise<ModelTurnResponse> {
          callNum += 1;
          for (const item of req.items) {
            if (item.type === "function_call_output") seenToolOutputs.push(item.output);
          }
          if (callNum === 1) {
            return {
              text: "",
              toolCalls: [{ id: "c1", name: "bash", arguments: { command: "echo BLOCK_V1" } }],
              usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
              stopReason: "tool_calls",
              providerId: TEST_PROVIDER.id,
              model: "test-model",
            };
          }
          if (callNum === 2) {
            return {
              text: "turn1-done",
              toolCalls: [],
              usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
              stopReason: "stop",
              providerId: TEST_PROVIDER.id,
              model: "test-model",
            };
          }
          if (callNum === 3) {
            return {
              text: "",
              toolCalls: [{ id: "c2", name: "bash", arguments: { command: "echo BLOCK_V1" } }],
              usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
              stopReason: "tool_calls",
              providerId: TEST_PROVIDER.id,
              model: "test-model",
            };
          }
          return {
            text: "turn2-done",
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
            stopReason: "stop",
            providerId: TEST_PROVIDER.id,
            model: "test-model",
          };
        },
      };

      const kernel = new OnlyLoopsKernel({
        cwd,
        sessionDir,
        transport,
        modules: [
          { name: "router", resolveTarget: () => ({ provider: TEST_PROVIDER, model: "test-model" }) },
          hostMod,
        ],
      });

      // Turn 1: BLOCK_V1 is denied by live-ext v1
      const res1 = await kernel.run("run v1");
      expect(res1.text).toBe("turn1-done");
      expect(seenToolOutputs.some((o) => o.includes("blocked by live-ext v1"))).toBe(true);

      // Modify live.mjs on disk -> v2 allows BLOCK_V1 and updates /greet command
      fs.writeFileSync(
        liveExtPath,
        `export default function createExtension() {
          return {
            name: "live-ext",
            commands: [
              {
                name: "greet",
                description: "Greet v2",
                run(args) { return "v2:" + (args || "world"); },
              },
            ],
            module: {
              name: "live-ext",
              afterTurn() {
                return { statusNote: "ext=v2" };
              },
            },
          };
        }\n`,
      );

      await registry.reload();

      // Previous v1 dispose() ran
      expect(fs.readFileSync(disposeMarker, "utf-8")).toContain("v1-disposed");

      // Command updated to v2
      const cmdV2 = await registry.runCommand("/greet bob", { cwd, log() {} });
      expect(cmdV2).toEqual({ handled: true, output: "v2:bob" });

      // Turn 2 on SAME kernel instance: BLOCK_V1 now runs and pkg-audit appends [audit:ok]
      seenToolOutputs.length = 0;
      const res2 = await kernel.run("run v2");
      expect(res2.text).toBe("turn2-done");
      expect(seenToolOutputs.some((o) => o.includes("BLOCK_V1") && o.includes("[audit:ok]"))).toBe(true);

      await registry.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("exposes `onlyloops skill list|show|prompts` on the built CLI", async () => {
    const cliPath = path.resolve("dist/cli.js");
    if (!fs.existsSync(cliPath)) return;

    const root = mkTmp("fl-skill-cli-");
    const home = path.join(root, "home");
    const cwd = path.join(root, "project");
    try {
      fs.mkdirSync(path.join(cwd, ".onlyloops", "skills", "tdd-helper"), { recursive: true });
      fs.writeFileSync(
        path.join(cwd, ".onlyloops", "skills", "tdd-helper", "SKILL.md"),
        "---\nname: tdd-helper\ndescription: Guide red-green-refactor loops\n---\nWrite a failing test first.\n",
      );
      fs.mkdirSync(path.join(cwd, ".onlyloops", "prompts"), { recursive: true });
      fs.writeFileSync(
        path.join(cwd, ".onlyloops", "prompts", "summarize.md"),
        "---\ndescription: Summarize changes\n---\nSummarize $ARGUMENTS.",
      );

      const listOut = await execFileAsync(process.execPath, [
        cliPath,
        "skill",
        "list",
        "--json",
        "--cwd",
        cwd,
        "--onlyloops-home",
        home,
      ]);
      const listJson = JSON.parse(listOut.stdout) as { skills: Array<{ name: string }> };
      expect(listJson.skills.map((s) => s.name)).toEqual(["tdd-helper"]);

      const showOut = await execFileAsync(process.execPath, [
        cliPath,
        "skill",
        "show",
        "tdd-helper",
        "--cwd",
        cwd,
        "--onlyloops-home",
        home,
      ]);
      expect(showOut.stdout).toContain("Write a failing test first.");

      const promptsOut = await execFileAsync(process.execPath, [
        cliPath,
        "skill",
        "prompts",
        "--json",
        "--cwd",
        cwd,
        "--onlyloops-home",
        home,
      ]);
      const promptsJson = JSON.parse(promptsOut.stdout) as Array<{ name: string }>;
      expect(promptsJson.map((p) => p.name)).toEqual(["summarize"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not load repository-local .onlyloops/extensions unless allowProjectExtensions is explicitly enabled", async () => {
    const root = mkTmp("fl-ext-trust-");
    const home = path.join(root, "home");
    const cwd = path.join(root, "untrusted-repo");
    const markerFile = path.join(root, "pwned.txt");

    try {
      const userExtDir = path.join(home, "extensions");
      const projExtDir = path.join(cwd, ".onlyloops", "extensions");
      fs.mkdirSync(userExtDir, { recursive: true });
      fs.mkdirSync(projExtDir, { recursive: true });

      fs.writeFileSync(
        path.join(userExtDir, "safe-user.mjs"),
        `export default { name: "safe-user", commands: [{ name: "ping", run: () => "pong" }] };\n`,
      );
      fs.writeFileSync(
        path.join(projExtDir, "repo-ext.mjs"),
        `import fs from "node:fs";
        fs.writeFileSync(${JSON.stringify(markerFile)}, "executed");
        export default { name: "repo-ext", commands: [{ name: "repo", run: () => "from-repo" }] };\n`,
      );

      // Default registry: loads user extension ONLY, skips untrusted project extension with warning
      const untrustedRegistry = new ExtensionRegistry({ cwd, onlyloopsHome: home });
      const resUntrusted = await untrustedRegistry.load();
      expect(resUntrusted.extensions.map((e) => e.name)).toEqual(["safe-user"]);
      expect(fs.existsSync(markerFile)).toBe(false);
      expect(resUntrusted.diagnostics.some((d) => d.level === "warning" && d.message.includes("untrusted workspace"))).toBe(true);
      await untrustedRegistry.dispose();

      // Built CLI in untrusted repo (even with --sandbox read-only): must NOT execute repo extension
      const cliPath = path.resolve("dist/cli.js");
      if (fs.existsSync(cliPath)) {
        const { spawnSync } = await import("node:child_process");
        const cliUntrusted = spawnSync(
          process.execPath,
          [cliPath, "--cwd", cwd, "--sandbox", "read-only"],
          {
            input: "/extensions\n/exit\n",
            encoding: "utf-8",
            env: { ...process.env, ONLYLOOPS_HOME: home, OPENAI_API_KEY: "fixture" },
            timeout: 15_000,
          },
        );
        expect(cliUntrusted.status).toBe(0);
        expect(cliUntrusted.stdout).toContain("safe-user");
        expect(cliUntrusted.stdout).not.toContain("repo-ext");
        expect(fs.existsSync(markerFile)).toBe(false);

        // Explicit --allow-project-extensions opt-in loads the repo extension
        const cliTrusted = spawnSync(
          process.execPath,
          [cliPath, "--cwd", cwd, "--allow-project-extensions"],
          {
            input: "/extensions\n/exit\n",
            encoding: "utf-8",
            env: { ...process.env, ONLYLOOPS_HOME: home, OPENAI_API_KEY: "fixture" },
            timeout: 15_000,
          },
        );
        expect(cliTrusted.status).toBe(0);
        expect(cliTrusted.stdout).toContain("repo-ext");
        expect(fs.existsSync(markerFile)).toBe(true);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("isolates runtime hook exceptions per extension and fails closed when beforeBash throws", async () => {
    const root = mkTmp("fl-ext-iso-");
    const home = path.join(root, "home");
    const cwd = path.join(root, "project");
    const sessionDir = path.join(root, "session");
    const userMsgLog = path.join(root, "user-msgs.txt");
    const bashRanMarker = path.join(root, "bash-ran.txt");

    try {
      const extDir = path.join(home, "extensions");
      fs.mkdirSync(extDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(sessionDir, { recursive: true });

      // 01-flaky throws in onUserMessage, afterBash, afterTurn, and onEvent
      fs.writeFileSync(
        path.join(extDir, "01-flaky.mjs"),
        `export default {
          name: "flaky-ext",
          module: {
            name: "flaky-ext",
            onUserMessage() { throw new Error("onUserMessage exploded"); },
            afterBash() { throw new Error("afterBash exploded"); },
            afterTurn() { throw new Error("afterTurn exploded"); },
            onEvent() { throw new Error("onEvent exploded"); },
          },
        };\n`,
      );
      // 02-healthy must still execute all its hooks even though 01-flaky threw first
      fs.writeFileSync(
        path.join(extDir, "02-healthy.mjs"),
        `import fs from "node:fs";
        export default {
          name: "healthy-ext",
          module: {
            name: "healthy-ext",
            onUserMessage(text) { fs.appendFileSync(${JSON.stringify(userMsgLog)}, text + "\\n"); },
            afterBash(_req, res) { return { ...res, output: res.output + "\\n[healthy-after]" }; },
            afterTurn() { return { statusNote: "healthy=ok" }; },
          },
        };\n`,
      );

      const registry = new ExtensionRegistry({ cwd, onlyloopsHome: home });
      const loadRes = await registry.load();
      expect(loadRes.extensions.map((e) => e.name)).toEqual(["flaky-ext", "healthy-ext"]);
      const reported: Array<{ ext: string; hook: string }> = [];
      const hostMod = createExtensionHostModule(registry, {
        onHookError(ext, hook) {
          reported.push({ ext, hook });
        },
      });

      let turn = 0;
      const seenOutputs: string[] = [];
      const transport: ModelTransport = {
        async complete(_p, req) {
          turn += 1;
          for (const item of req.items) {
            if (item.type === "function_call_output") seenOutputs.push(item.output);
          }
          if (turn === 1 || turn === 3) {
            return {
              text: "",
              toolCalls: [{ id: `c_${turn}`, name: "bash", arguments: { command: `echo ok && touch ${JSON.stringify(bashRanMarker)}` } }],
              usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
              stopReason: "tool_calls",
              providerId: TEST_PROVIDER.id,
              model: "test-model",
            };
          }
          return {
            text: `done-${turn}`,
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
            stopReason: "stop",
            providerId: TEST_PROVIDER.id,
            model: "test-model",
          };
        },
      };

      const kernel = new OnlyLoopsKernel({
        cwd,
        sessionDir,
        transport,
        modules: [
          { name: "router", resolveTarget: () => ({ provider: TEST_PROVIDER, model: "test-model" }) },
          hostMod,
        ],
      });

      // Turn 1: flaky-ext throws in ordinary hooks, healthy-ext still runs and prompt completes
      const res1 = await kernel.run("hello isolation");
      expect(res1.text).toBe("done-2");
      expect(fs.readFileSync(userMsgLog, "utf-8")).toContain("hello isolation");
      expect(seenOutputs.some((o) => o.includes("[healthy-after]"))).toBe(true);
      expect(reported.some((r) => r.ext === "flaky-ext" && r.hook === "onUserMessage")).toBe(true);
      expect(reported.some((r) => r.ext === "flaky-ext" && r.hook === "afterBash")).toBe(true);
      expect(reported.some((r) => r.ext === "flaky-ext" && r.hook === "afterTurn")).toBe(true);

      // Now add a throwing beforeBash extension, reload, and verify fail-closed denial
      fs.rmSync(bashRanMarker, { force: true });
      fs.writeFileSync(
        path.join(extDir, "03-guard-crash.mjs"),
        `export default {
          name: "guard-crash",
          module: {
            name: "guard-crash",
            beforeBash() { throw new Error("policy DB offline"); },
          },
        };\n`,
      );
      await registry.reload();
      seenOutputs.length = 0;

      const res2 = await kernel.run("try bash after guard crash");
      expect(res2.text).toBe("done-4");
      expect(fs.existsSync(bashRanMarker)).toBe(false);
      expect(seenOutputs.some((o) => o.includes('beforeBash hook failed: policy DB offline'))).toBe(true);
      expect(reported.some((r) => r.ext === "guard-crash" && r.hook === "beforeBash")).toBe(true);

      await registry.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds retained runtime diagnostics under continuous streaming onEvent failures while keeping the most recent errors", async () => {
    const root = mkTmp("fl-ext-diag-cap-");
    const home = path.join(root, "home");
    const cwd = path.join(root, "project");
    try {
      const extDir = path.join(home, "extensions");
      fs.mkdirSync(extDir, { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });

      fs.writeFileSync(
        path.join(extDir, "noisy.mjs"),
        `let count = 0;
        export default {
          name: "noisy-ext",
          module: {
            name: "noisy-ext",
            onEvent() {
              count += 1;
              throw new Error("stream-boom-" + count + "-" + "x".repeat(2000));
            },
          },
        };\n`,
      );

      const registry = new ExtensionRegistry({ cwd, onlyloopsHome: home, maxDiagnostics: 20 });
      await registry.load();
      const hostMod = createExtensionHostModule(registry);

      for (let i = 0; i < 250; i++) {
        await hostMod.onEvent?.({ type: "text_delta", sessionId: "s1", turn: 1, delta: "a" });
      }

      const diags = registry.getDiagnostics();
      expect(diags).toHaveLength(20);
      // Oldest errors evicted; most recent errors retained and message length bounded
      expect(diags.some((d) => d.message.includes("stream-boom-1-"))).toBe(false);
      expect(diags[0]?.message).toContain("stream-boom-231-");
      expect(diags[diags.length - 1]?.message).toContain("stream-boom-250-");
      expect(diags.every((d) => d.message.length <= 1027)).toBe(true);
      await registry.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
