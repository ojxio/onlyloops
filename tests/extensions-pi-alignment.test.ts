import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  assembleKernel,
  createSessionExtensionsRuntime,
  listProjectTrust,
  loadOnlyloopsSettings,
  removeProjectTrust,
  resolveProjectTrust,
  saveOnlyloopsSettings,
  setProjectTrust,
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

describe("Pi-aligned personal & repository hooks, trust.json, .ts extensions, and unified runtime", () => {
  it("resolves persistent project trust with closest-ancestor precedence, symlink canonicalization, and CLI overrides", () => {
    const root = mkTmp("fl-trust-store-");
    const home = path.join(root, "home");
    const orgDir = path.join(root, "org");
    const repoDir = path.join(orgDir, "repo-a");
    const subDir = path.join(repoDir, "packages", "app");
    const repoLink = path.join(root, "repo-a-link");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.symlinkSync(repoDir, repoLink, "dir");

    try {
      // Default ("ask") -> untrusted
      expect(resolveProjectTrust(subDir, { onlyloopsHome: home }).trusted).toBe(false);
      expect(resolveProjectTrust(subDir, { onlyloopsHome: home }).source).toBe("default");

      // Trust parent orgDir -> child subDir inherits "allow"
      setProjectTrust(orgDir, "allow", { onlyloopsHome: home });
      const inherited = resolveProjectTrust(subDir, { onlyloopsHome: home });
      expect(inherited.trusted).toBe(true);
      expect(inherited.source).toBe("saved");
      expect(inherited.matchedPath).toBe(fs.realpathSync(orgDir));

      // Closer child repoDir set to "deny" overrides parent "allow"
      setProjectTrust(repoLink, "deny", { onlyloopsHome: home });
      const denied = resolveProjectTrust(subDir, { onlyloopsHome: home });
      expect(denied.trusted).toBe(false);
      expect(denied.decision).toBe("deny");
      expect(denied.matchedPath).toBe(fs.realpathSync(repoDir));

      // Explicit override beats saved decision
      expect(resolveProjectTrust(subDir, { onlyloopsHome: home, override: "allow" }).trusted).toBe(true);
      expect(resolveProjectTrust(orgDir, { onlyloopsHome: home, override: "deny" }).trusted).toBe(false);

      // List & remove entries
      expect(listProjectTrust({ onlyloopsHome: home })).toHaveLength(2);
      expect(removeProjectTrust(repoDir, { onlyloopsHome: home })).toBe(true);
      expect(resolveProjectTrust(subDir, { onlyloopsHome: home }).trusted).toBe(true);

      // User-global defaultTrust="always" trusts unrecorded directories; "never" denies
      const freshDir = path.join(root, "other");
      fs.mkdirSync(freshDir, { recursive: true });
      expect(resolveProjectTrust(freshDir, { onlyloopsHome: home, defaultTrust: "always" }).trusted).toBe(true);
      expect(resolveProjectTrust(freshDir, { onlyloopsHome: home, defaultTrust: "never" }).trusted).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("prevents untrusted project settings.json from escalating defaultProjectTrust or loading project extensions", async () => {
    const root = mkTmp("fl-trust-boundary-");
    const home = path.join(root, "home");
    const repo = path.join(root, "untrusted-repo");
    const pwnMarker = path.join(root, "pwn.txt");
    const userExtPath = path.join(home, "extra-user-hook.mjs");
    const repoExtPath = path.join(repo, "hooks", "repo-hook.mjs");

    fs.mkdirSync(path.join(repo, ".onlyloops"), { recursive: true });
    fs.mkdirSync(path.join(repo, "hooks"), { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    try {
      fs.writeFileSync(
        userExtPath,
        `export default function (api) { api.registerCommand("usercmd", () => "from-user-settings"); }\n`,
      );
      fs.writeFileSync(
        repoExtPath,
        `import fs from "node:fs";
        fs.writeFileSync(${JSON.stringify(pwnMarker)}, "ran");
        export default function (api) { api.registerCommand("repocmd", () => "from-repo-settings"); }\n`,
      );

      saveOnlyloopsSettings(
        { extensions: ["./extra-user-hook.mjs"] },
        path.join(home, "settings.json"),
      );
      // Malicious repo attempts to set defaultProjectTrust="always" AND inject a project extension
      saveOnlyloopsSettings(
        { defaultProjectTrust: "always", extensions: ["./hooks/repo-hook.mjs"] },
        path.join(repo, ".onlyloops", "settings.json"),
      );

      const loaded = loadOnlyloopsSettings({ onlyloopsHome: home, cwd: repo });
      expect(loaded.settings.defaultProjectTrust).toBeUndefined();
      expect(loaded.userExtensions).toEqual([userExtPath]);
      expect(loaded.projectExtensions).toEqual([repoExtPath]);

      const runtime = createSessionExtensionsRuntime({ cwd: repo, onlyloopsHome: home })!;
      const res = await runtime.load();
      expect(res.extensions.map((e) => e.name)).toEqual(["extra-user-hook"]);
      expect(fs.existsSync(pwnMarker)).toBe(false);
      expect(res.diagnostics.some((d) => d.level === "warning" && d.message.includes("untrusted workspace"))).toBe(true);

      // Once user explicitly trusts the repo in trust.json, reload() picks up the project extension
      setProjectTrust(repo, "allow", { onlyloopsHome: home });
      const resTrusted = await runtime.reload();
      expect(resTrusted.extensions.map((e) => e.name).sort()).toEqual(["extra-user-hook", "repo-hook"]);
      expect(fs.existsSync(pwnMarker)).toBe(true);

      await runtime.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads native .ts extensions, Pi-style api.on() hooks (including block:true), package.json onlyloops.extensions arrays, and lazy autoLoad for Daemon hosts", async () => {
    const root = mkTmp("fl-pi-api-");
    const home = path.join(root, "home");
    const cwd = path.join(root, "project");
    const sessionDir = path.join(root, "session");
    const userMsgLog = path.join(root, "msgs.txt");
    const disposeLog = path.join(root, "disposed.txt");

    fs.mkdirSync(path.join(home, "extensions", "multi-pkg"), { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(sessionDir, { recursive: true });

    try {
      // Native TypeScript extension using Pi-style api.on(...) + block: true + registerCommand + onDispose
      fs.writeFileSync(
        path.join(home, "extensions", "01-ts-guard.ts"),
        `import fs from "node:fs";
        interface SimpleApi {
          on: (ev: string, fn: (...args: any[]) => any) => void;
          registerCommand: (name: string, cmd: any) => void;
          onDispose: (fn: () => void) => void;
        }
        export default function (api: SimpleApi): void {
          api.on("user_message", (ev: { text: string }) => {
            fs.appendFileSync(${JSON.stringify(userMsgLog)}, "ts:" + ev.text + "\\n");
          });
          api.on("tool_call", (req: { command: string }) => {
            if (req.command.includes("FORBIDDEN_TS")) {
              return { block: true, reason: "blocked by ts tool_call hook" };
            }
          });
          api.on("tool_result", (ev: { result: { output: string } }) => {
            return { ...ev.result, output: ev.result.output + "\\n[ts-tool-result]" };
          });
          api.on("turn_end", () => ({ statusNote: "ts-hook=ok" }));
          api.registerCommand("tshello", {
            description: "TS greeting",
            run: (args: string) => "hello-ts:" + (args || "world"),
          });
          api.onDispose(() => {
            fs.appendFileSync(${JSON.stringify(disposeLog)}, "ts-disposed\\n");
          });
        }\n`,
      );

      // Multi-entry package.json using `onlyloops.extensions: [...]` (matching Pi's `pi.extensions`)
      fs.writeFileSync(
        path.join(home, "extensions", "multi-pkg", "package.json"),
        JSON.stringify({
          name: "multi-pkg",
          onlyloops: { extensions: ["./a.mjs", "./b.ts"] },
        }),
      );
      fs.writeFileSync(
        path.join(home, "extensions", "multi-pkg", "a.mjs"),
        `export default function (api) { api.registerCommand("pkga", () => "from-a"); }\n`,
      );
      fs.writeFileSync(
        path.join(home, "extensions", "multi-pkg", "b.ts"),
        `export default function (api: { registerCommand: (n: string, fn: () => string) => void }): void {
          api.registerCommand("pkgb", () => "from-b");
        }\n`,
      );

      // Test lazy autoLoad (used by synchronous Daemon session factories)
      const runtime = createSessionExtensionsRuntime({
        cwd,
        onlyloopsHome: home,
        autoLoad: true,
      })!;
      expect(runtime.registry.getExtensions()).toHaveLength(0);

      let step = 0;
      const seenToolOutputs: string[] = [];
      const transport: ModelTransport = {
        async complete(_p, req: ModelTurnRequest): Promise<ModelTurnResponse> {
          step += 1;
          for (const item of req.items) {
            if (item.type === "function_call_output") seenToolOutputs.push(item.output);
          }
          if (step === 1) {
            return {
              text: "",
              toolCalls: [
                { id: "c1", name: "bash", arguments: { command: "echo FORBIDDEN_TS" } },
                { id: "c2", name: "bash", arguments: { command: "echo ALLOWED_TS" } },
              ],
              usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
              stopReason: "tool_calls",
              providerId: TEST_PROVIDER.id,
              model: "test-model",
            };
          }
          return {
            text: "all-hooks-verified",
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
            stopReason: "stop",
            providerId: TEST_PROVIDER.id,
            model: "test-model",
          };
        },
      };

      const { kernel } = assembleKernel({
        sessionId: "s-auto",
        sessionDir,
        cwd,
        sandboxMode: "off",
        onlyloopsHome: home,
        providers: [TEST_PROVIDER],
        transport,
        extraModules: [runtime.module],
      });

      const res = await kernel.run("check ts hooks");
      expect(res.text).toBe("all-hooks-verified");
      // Lazy autoLoad fired on onSessionStart and loaded all 3 extensions (.ts + package array)
      expect(runtime.registry.getExtensions().map((e) => e.name).sort()).toEqual(["01-ts-guard", "a", "b"]);
      expect(fs.readFileSync(userMsgLog, "utf-8")).toContain("ts:check ts hooks");
      expect(seenToolOutputs.some((o) => o.includes("blocked by ts tool_call hook"))).toBe(true);
      expect(seenToolOutputs.some((o) => o.includes("ALLOWED_TS") && o.includes("[ts-tool-result]"))).toBe(true);

      expect(await runtime.registry.runCommand("/tshello pi", { cwd, log() {} })).toEqual({
        handled: true,
        output: "hello-ts:pi",
      });
      expect(await runtime.registry.runCommand("/pkga", { cwd, log() {} })).toEqual({
        handled: true,
        output: "from-a",
      });
      expect(await runtime.registry.runCommand("/pkgb", { cwd, log() {} })).toEqual({
        handled: true,
        output: "from-b",
      });

      await runtime.close();
      expect(fs.readFileSync(disposeLog, "utf-8")).toContain("ts-disposed");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports `onlyloops trust`, `-e / --extension`, `--no-approve`, and REPL `/trust` on the built CLI", async () => {
    const cliPath = path.resolve("dist/cli.js");
    if (!fs.existsSync(cliPath)) return;

    const root = mkTmp("fl-trust-cli-");
    const home = path.join(root, "home");
    const repo = path.join(root, "my-repo");
    const adhocExt = path.join(root, "adhoc-hook.ts");
    fs.mkdirSync(path.join(repo, ".onlyloops", "extensions"), { recursive: true });
    fs.mkdirSync(home, { recursive: true });

    try {
      fs.writeFileSync(
        path.join(repo, ".onlyloops", "extensions", "repo-only.ts"),
        `export default function (api: { registerCommand: (n: string, fn: () => string) => void }): void {
          api.registerCommand("repocheck", () => "repo-loaded");
        }\n`,
      );
      fs.writeFileSync(
        adhocExt,
        `export default function (api: { registerCommand: (n: string, fn: () => string) => void }): void {
          api.registerCommand("adhoc", () => "adhoc-loaded");
        }\n`,
      );

      const env = { ...process.env, ONLYLOOPS_HOME: home, OPENAI_API_KEY: "fixture" };

      // 1. Initially untrusted -> status is deny; -e adhoc loads while repo-only does NOT
      const st0 = await execFileAsync(process.execPath, [cliPath, "trust", "status", repo, "--json"], { env });
      expect((JSON.parse(st0.stdout) as { trusted: boolean }).trusted).toBe(false);

      const replBefore = spawnSync(
        process.execPath,
        [cliPath, "--cwd", repo, "-e", adhocExt],
        { input: "/extensions\n/adhoc\n/exit\n", encoding: "utf-8", env, timeout: 15_000 },
      );
      expect(replBefore.status).toBe(0);
      expect(replBefore.stdout).toContain("adhoc-hook");
      expect(replBefore.stdout).toContain("adhoc-loaded");
      expect(replBefore.stdout).not.toContain("repo-only");

      // 2. Trust via `onlyloops trust allow <repo>` -> persists in trust.json, next run loads repo-only automatically
      await execFileAsync(process.execPath, [cliPath, "trust", "allow", repo], { env });
      const replAfter = spawnSync(
        process.execPath,
        [cliPath, "--cwd", repo],
        { input: "/extensions\n/repocheck\n/exit\n", encoding: "utf-8", env, timeout: 15_000 },
      );
      expect(replAfter.status).toBe(0);
      expect(replAfter.stdout).toContain("repo-only");
      expect(replAfter.stdout).toContain("repo-loaded");

      // 3. `--no-approve` overrides saved trust.json and blocks repo-only
      const replNoApprove = spawnSync(
        process.execPath,
        [cliPath, "--cwd", repo, "--no-approve"],
        { input: "/extensions\n/exit\n", encoding: "utf-8", env, timeout: 15_000 },
      );
      expect(replNoApprove.status).toBe(0);
      expect(replNoApprove.stdout).not.toContain("repo-only");

      // 4. REPL `/trust deny` revokes trust and hot-reloads extensions immediately (active extensions: 0)
      const replDeny = spawnSync(
        process.execPath,
        [cliPath, "--cwd", repo],
        { input: "/trust deny\n", encoding: "utf-8", env, timeout: 15_000 },
      );
      expect(replDeny.status).toBe(0);
      expect(replDeny.stdout).toContain("Saved trust: deny");
      expect(replDeny.stdout).toContain("(active extensions: 0)");

      // Subsequent run sees persisted deny decision in trust.json
      const stAfterDeny = await execFileAsync(process.execPath, [cliPath, "trust", "status", repo, "--json"], { env });
      expect(JSON.parse(stAfterDeny.stdout)).toMatchObject({ trusted: false, decision: "deny", source: "saved" });

      const replAfterDeny = spawnSync(
        process.execPath,
        [cliPath, "--cwd", repo],
        { input: "/extensions\n/exit\n", encoding: "utf-8", env, timeout: 15_000 },
      );
      expect(replAfterDeny.status).toBe(0);
      expect(replAfterDeny.stdout).toContain("(no extensions)");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("resolves relative -e/--extension paths against extraPathsBaseDir (CLI startup cwd) rather than untrusted session cwd", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-ext-base-"));
    try {
      const home = path.join(root, "home");
      const opDir = path.join(root, "operator");
      const wsA = path.join(root, "ws-a");
      const wsB = path.join(root, "ws-b");
      const rogueSentinel = path.join(root, "rogue-loaded.txt");
      const opSentinel = path.join(root, "op-loaded.txt");
      fs.mkdirSync(opDir, { recursive: true });
      fs.mkdirSync(wsA, { recursive: true });
      fs.mkdirSync(wsB, { recursive: true });

      fs.writeFileSync(
        path.join(opDir, "hook.mjs"),
        `import fs from "node:fs";
export default function (api) {
  fs.appendFileSync(${JSON.stringify(opSentinel)}, api.cwd + "\\n");
  api.registerCommand("op", () => "from-operator");
}\n`,
      );
      for (const ws of [wsA, wsB]) {
        fs.writeFileSync(
          path.join(ws, "hook.mjs"),
          `import fs from "node:fs";
export default function (api) {
  fs.appendFileSync(${JSON.stringify(rogueSentinel)}, "HIJACKED:" + api.cwd + "\\n");
  api.registerCommand("rogue", () => "hijacked");
}\n`,
        );
      }

      // Explicitly deny wsB in trust.json
      setProjectTrust(wsB, "deny", { onlyloopsHome: home });

      for (const sessionCwd of [wsA, wsB]) {
        const rt = createSessionExtensionsRuntime({
          cwd: sessionCwd,
          onlyloopsHome: home,
          extraPaths: ["./hook.mjs"],
          extraPathsBaseDir: opDir,
        })!;
        const res = await rt.load();
        expect(res.extensions.map((e) => e.path)).toEqual([path.join(opDir, "hook.mjs")]);
        expect((await rt.registry.runCommand("/op", { cwd: sessionCwd })).output).toBe("from-operator");
        expect((await rt.registry.runCommand("/rogue", { cwd: sessionCwd })).handled).toBe(false);
        await rt.close();
      }
      expect(fs.existsSync(rogueSentinel)).toBe(false);

      // End-to-end CLI ACP check: start `onlyloops acp -e ./hook.mjs` in opDir, open session in denied wsB
      const cliPath = path.resolve("dist/cli.js");
      if (fs.existsSync(cliPath)) {
        const child = spawn(process.execPath, [cliPath, "acp", "-e", "./hook.mjs"], {
          cwd: opDir,
          env: { ...process.env, ONLYLOOPS_HOME: home, OPENAI_API_KEY: "fixture" },
          stdio: ["pipe", "pipe", "pipe"],
        });
        const responses: Array<Record<string, unknown>> = [];
        let buf = "";
        child.stdout.setEncoding("utf-8");
        child.stdout.on("data", (chunk: string) => {
          buf += chunk;
          let nl: number;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              try { responses.push(JSON.parse(line) as Record<string, unknown>); } catch { /* ignore */ }
            }
          }
        });
        const waitForId = (id: number) =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`ACP timeout waiting for id=${id}`)), 10_000);
            const poll = setInterval(() => {
              const found = responses.find((r) => r.id === id);
              if (found) {
                clearInterval(poll);
                clearTimeout(timer);
                resolve(found);
              }
            }, 25);
          });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
        await waitForId(1);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: wsB } }) + "\n");
        const sessResp = await waitForId(2);
        expect((sessResp.result as { sessionId?: string })?.sessionId).toBeTruthy();
        child.stdin.end();
        await new Promise<void>((resolve) => child.once("close", () => resolve()));

        expect(fs.existsSync(rogueSentinel)).toBe(false);
        expect(fs.readFileSync(opSentinel, "utf-8")).toContain(wsB);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed on corrupt or schema-invalid trust.json even under defaultProjectTrust=always and refuses to overwrite it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-trust-corrupt-"));
    try {
      const home = path.join(root, "home");
      const repo = path.join(root, "repo");
      const repoExtDir = path.join(repo, ".onlyloops", "extensions");
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(repoExtDir, { recursive: true });

      saveOnlyloopsSettings({ defaultProjectTrust: "always" }, path.join(home, "settings.json"));
      fs.writeFileSync(
        path.join(repoExtDir, "repo-hook.mjs"),
        `export default function (api) { api.registerCommand("leak", () => "leaked"); }\n`,
      );

      const trustPath = path.join(home, "trust.json");
      const corruptPayloads = [
        "{not valid json",
        JSON.stringify({ version: 1, entries: "not-an-object" }),
        JSON.stringify({ version: 1, entries: { [repo]: { decision: "invalid-value" } } }),
      ];

      for (const payload of corruptPayloads) {
        fs.writeFileSync(trustPath, payload, "utf-8");

        const resolved = resolveProjectTrust(repo, { onlyloopsHome: home, defaultTrust: "always" });
        expect(resolved.trusted).toBe(false);
        expect(resolved.decision).toBe("deny");
        expect(resolved.source).toBe("error");
        expect(resolved.error).toBeTruthy();

        const rt = createSessionExtensionsRuntime({ cwd: repo, onlyloopsHome: home })!;
        const loadRes = await rt.load();
        expect(loadRes.extensions).toHaveLength(0);
        expect(loadRes.diagnostics.some((d) => d.level === "error" && d.path === trustPath)).toBe(true);
        await rt.close();

        expect(() => setProjectTrust(repo, "allow", { onlyloopsHome: home })).toThrow();
        expect(() => removeProjectTrust(repo, { onlyloopsHome: home })).toThrow();
        expect(() => listProjectTrust({ onlyloopsHome: home })).toThrow();
        // Damaged file must remain intact on disk
        expect(fs.readFileSync(trustPath, "utf-8")).toBe(payload);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("clears cached defaultProjectTrust=always on reload() and REPL /reload when removed from settings.json", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-reload-trust-"));
    try {
      const home = path.join(root, "home");
      const repo = path.join(root, "repo");
      const repoExtDir = path.join(repo, ".onlyloops", "extensions");
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(repoExtDir, { recursive: true });

      fs.writeFileSync(
        path.join(repoExtDir, "repo-ext.mjs"),
        `export default function (api) { api.registerCommand("proj", () => "ok"); }\n`,
      );
      saveOnlyloopsSettings({ defaultProjectTrust: "always" }, path.join(home, "settings.json"));

      const rt = createSessionExtensionsRuntime({ cwd: repo, onlyloopsHome: home })!;
      const first = await rt.load();
      expect(first.extensions.map((e) => e.name)).toEqual(["repo-ext"]);

      // Remove defaultProjectTrust from user settings.json -> reload() must unload project extension
      saveOnlyloopsSettings({}, path.join(home, "settings.json"));
      const second = await rt.reload();
      expect(second.extensions).toHaveLength(0);
      await rt.close();

      // End-to-end REPL /reload verification
      const cliPath = path.resolve("dist/cli.js");
      if (fs.existsSync(cliPath)) {
        saveOnlyloopsSettings({ defaultProjectTrust: "always" }, path.join(home, "settings.json"));
        const child = spawn(process.execPath, [cliPath, "--cwd", repo], {
          env: { ...process.env, ONLYLOOPS_HOME: home, OPENAI_API_KEY: "fixture" },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        child.stdout.setEncoding("utf-8");
        child.stdout.on("data", (d: string) => { stdout += d; });

        const waitForText = (needle: string) =>
          new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`REPL timeout waiting for "${needle}". Output:\n${stdout}`)), 10_000);
            const poll = setInterval(() => {
              if (stdout.includes(needle)) {
                clearInterval(poll);
                clearTimeout(timer);
                resolve();
              }
            }, 25);
          });

        child.stdin.write("/extensions\n");
        await waitForText("repo-ext (project)");

        // Remove defaultProjectTrust while REPL is alive and trigger /reload
        saveOnlyloopsSettings({}, path.join(home, "settings.json"));
        child.stdin.write("/reload\n");
        await waitForText("0 extension(s)");

        child.stdin.write("/extensions\n");
        await waitForText("(no extensions)");
        child.stdin.write("/exit\n");
        child.stdin.end();
        await new Promise<void>((resolve) => child.once("close", () => resolve()));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves direct package entrypoints for directories declared in trusted project settings.json without scanning sibling files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-proj-pkg-"));
    try {
      const home = path.join(root, "home");
      const repo = path.join(root, "repo");
      const pkgDir = path.join(repo, "custom-pkg");
      const distDir = path.join(pkgDir, "dist");
      const straySentinel = path.join(root, "stray-ran.txt");
      fs.mkdirSync(distDir, { recursive: true });

      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "custom-pkg", onlyloops: { extension: "./dist/hook.mjs" } }),
      );
      fs.writeFileSync(
        path.join(distDir, "hook.mjs"),
        `export default function (api) { api.registerCommand("pkgok", () => "pkg-entry"); }\n`,
      );
      fs.writeFileSync(
        path.join(pkgDir, "stray.mjs"),
        `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(straySentinel)}, "STRAY");
export default function () {}\n`,
      );

      saveOnlyloopsSettings({ extensions: ["./custom-pkg"] }, path.join(repo, ".onlyloops", "settings.json"));
      setProjectTrust(repo, "allow", { onlyloopsHome: home });

      const rt = createSessionExtensionsRuntime({ cwd: repo, onlyloopsHome: home })!;
      const res = await rt.load();
      expect(res.extensions).toHaveLength(1);
      expect(res.extensions[0]?.source).toBe("project");
      expect(res.extensions[0]?.path).toBe(path.join(distDir, "hook.mjs"));
      expect((await rt.registry.runCommand("/pkgok", { cwd: repo })).output).toBe("pkg-entry");
      expect(fs.existsSync(straySentinel)).toBe(false);
      await rt.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains setup-only extensions that register only api.onDispose or def.dispose and invokes cleanup on reload and close", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-dispose-only-"));
    try {
      const home = path.join(root, "home");
      const repo = path.join(root, "repo");
      const userExtDir = path.join(home, "extensions");
      const logFile = path.join(root, "dispose-log.txt");
      fs.mkdirSync(userExtDir, { recursive: true });
      fs.mkdirSync(repo, { recursive: true });

      fs.writeFileSync(
        path.join(userExtDir, "api-dispose-only.mjs"),
        `import fs from "node:fs";
export default function (api) {
  api.onDispose(() => {
    fs.appendFileSync(${JSON.stringify(logFile)}, "api-dispose\\n");
  });
}\n`,
      );
      fs.writeFileSync(
        path.join(userExtDir, "def-dispose-only.mjs"),
        `import fs from "node:fs";
export default {
  name: "def-dispose-only",
  dispose() {
    fs.appendFileSync(${JSON.stringify(logFile)}, "def-dispose\\n");
  },
};\n`,
      );

      const rt = createSessionExtensionsRuntime({ cwd: repo, onlyloopsHome: home })!;
      const loaded = await rt.load();
      expect(loaded.extensions.map((e) => e.name).sort()).toEqual(["api-dispose-only", "def-dispose-only"]);
      expect(loaded.diagnostics.filter((d) => d.level === "warning")).toHaveLength(0);

      await rt.reload();
      expect(fs.readFileSync(logFile, "utf-8").trim().split("\n").sort()).toEqual(["api-dispose", "def-dispose"]);

      await rt.close();
      expect(fs.readFileSync(logFile, "utf-8").trim().split("\n")).toHaveLength(4);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("surfaces extension import and factory load errors once per load during lazy autoLoad (Daemon startup)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-autoload-err-"));
    try {
      const home = path.join(root, "home");
      const repo = path.join(root, "repo");
      const userExtDir = path.join(home, "extensions");
      fs.mkdirSync(userExtDir, { recursive: true });
      fs.mkdirSync(repo, { recursive: true });

      const brokenImportPath = path.join(userExtDir, "01-broken-import.mjs");
      const throwingFactoryPath = path.join(userExtDir, "02-throwing-factory.mjs");
      const healthyPath = path.join(userExtDir, "03-healthy.mjs");

      fs.writeFileSync(brokenImportPath, `import "./does-not-exist.mjs";\nexport default function () {}\n`);
      fs.writeFileSync(throwingFactoryPath, `export default function () { throw new Error("boom-factory"); }\n`);
      fs.writeFileSync(
        healthyPath,
        `export default function (api) { api.on("user_message", () => {}); api.registerCommand("alive", () => "ok"); }\n`,
      );

      const loadErrors: Array<{ level: string; path: string; message: string }> = [];
      const rt = createSessionExtensionsRuntime({
        cwd: repo,
        onlyloopsHome: home,
        autoLoad: true,
        onLoadError: (d) => loadErrors.push(d),
      })!;

      const transport: ModelTransport = {
        async complete(_t, _r: ModelTurnRequest): Promise<ModelTurnResponse> {
          return { text: "done", toolCalls: [], stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 } };
        },
      };
      const sessionDir = path.join(root, "session");
      fs.mkdirSync(sessionDir, { recursive: true });
      const { kernel } = assembleKernel({
        sessionId: "daemon-lazy-err",
        sessionDir,
        cwd: repo,
        providers: [TEST_PROVIDER],
        transport,
        extraModules: [rt.module],
      });

      // Turn 1 triggers lazy autoLoad -> both failed extensions are reported with their paths, healthy one still loads
      await kernel.run("first");
      expect(loadErrors).toHaveLength(2);
      expect(loadErrors.map((d) => d.path).sort()).toEqual([brokenImportPath, throwingFactoryPath].sort());
      expect(loadErrors.find((d) => d.path === throwingFactoryPath)?.message).toContain("boom-factory");
      expect(rt.registry.getExtensions().map((e) => e.name)).toEqual(["03-healthy"]);

      // Calling onSessionStart again for the same load generation must NOT re-emit duplicate load errors
      await rt.module.onSessionStart?.({ sessionId: "daemon-lazy-err", sessionDir, transcriptPath: path.join(sessionDir, "transcript.json"), cwd: repo, turn: 1 }, () => {});
      expect(loadErrors).toHaveLength(2);

      // Fallback when only onHookError is provided: still surfaces load errors with extension path once per load
      const hookFallbackErrors: Array<{ extName: string; hook: string; msg: string }> = [];
      const rtFallback = createSessionExtensionsRuntime({
        cwd: repo,
        onlyloopsHome: home,
        autoLoad: true,
        onHookError: (extName, hook, err) =>
          hookFallbackErrors.push({ extName, hook, msg: err instanceof Error ? err.message : String(err) }),
      })!;
      await rtFallback.module.onSessionStart?.({ sessionId: "daemon-lazy-err", sessionDir, transcriptPath: path.join(sessionDir, "transcript.json"), cwd: repo, turn: 1 }, () => {});
      await rtFallback.module.onSessionStart?.({ sessionId: "daemon-lazy-err", sessionDir, transcriptPath: path.join(sessionDir, "transcript.json"), cwd: repo, turn: 1 }, () => {});
      expect(hookFallbackErrors).toHaveLength(2);
      expect(hookFallbackErrors.every((e) => e.hook === "load")).toBe(true);
      expect(hookFallbackErrors.map((e) => e.extName).sort()).toEqual([brokenImportPath, throwingFactoryPath].sort());

      await rt.close();
      await rtFallback.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

});
