import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  assembleKernel,
  buildSystemPrompt,
  mcpCommand,
  resolveSessionDir,
  startMcpSessionRuntime,
  type ModelTransport,
  type ProviderConfig,
} from "../src/index.js";
import { sessionCommand } from "../src/modules/session-mesh/cli.js";
import { peerCommand } from "../src/modules/peer-exchange/cli.js";

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await Promise.resolve(fn()).catch(() => undefined);
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("runtime assembly and static systemPrompt invariant", () => {
  it("keeps systemPrompt strictly static when MCP runtime is attached via assembleKernel", async () => {
    const dir = makeTempDir("fl-runtime-static-sp-");
    const sessionsRoot = path.join(dir, "sessions");
    const { sessionId, sessionDir } = resolveSessionDir(sessionsRoot, "static_sp_test");

    const mcpRuntime = await startMcpSessionRuntime({
      cwd: dir,
      extraServers: [
        {
          name: "figma",
          transport: "http",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer super_secret_token_123456" },
        },
      ],
    });
    expect(mcpRuntime).toBeDefined();
    cleanups.push(() => mcpRuntime!.close());

    expect(mcpRuntime!.extraEnv).toEqual({});
    expect(mcpRuntime!.runtime.mcp?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(mcpRuntime!.runtime.mcp?.token).toBeTruthy();
    expect(mcpRuntime!.extraSecrets).toContain("super_secret_token_123456");

    let capturedSystemPrompt = "";
    const fakeTransport: ModelTransport = {
      async complete(_provider, req) {
        capturedSystemPrompt = req.systemPrompt;
        return { text: "done", toolCalls: [], finishReason: "stop", usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 } };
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
      onlyloopsHome: dir,
      sandboxMode: "off",
      providers: fakeProviders,
      transport: fakeTransport,
      extraEnv: mcpRuntime!.extraEnv,
      extraSecrets: mcpRuntime!.extraSecrets,
    });

    await kernel.run("hello");

    const expectedBase = buildSystemPrompt({ transcriptPath: kernel.transcript.transcriptPath });
    expect(capturedSystemPrompt).toBe(expectedBase);
    expect(capturedSystemPrompt).not.toContain("MCP servers available");
    expect(capturedSystemPrompt).not.toContain("figma");
  });
});

describe("subcommand --help discoverability", () => {
  it("prints dedicated help for mcp, session, and peer without requiring daemon/RPC env", async () => {
    const capture = async (fn: () => Promise<void>): Promise<string> => {
      const lines: string[] = [];
      const orig = console.log;
      console.log = (...args: unknown[]) => lines.push(args.join(" "));
      try {
        await fn();
      } finally {
        console.log = orig;
      }
      return lines.join("\n");
    };

    const mcpHelp = await capture(() => mcpCommand([], { help: true }));
    expect(mcpHelp).toContain("Usage: onlyloops mcp");
    expect(mcpHelp).toContain("$ONLYLOOPS_SESSION/runtime.json");
    expect(mcpHelp).toContain("--output-dir");

    const sessionHelp = await capture(() => sessionCommand([], { help: true }));
    expect(sessionHelp).toContain("Usage: onlyloops session");
    expect(sessionHelp).toContain("$ONLYLOOPS_SESSION/runtime.json");
    expect(sessionHelp).toContain("spawn");

    const peerHelp = await capture(() => peerCommand([], { help: true }));
    expect(peerHelp).toContain("Usage: onlyloops peer");
    expect(peerHelp).toContain("$ONLYLOOPS_SESSION/runtime.json");
    expect(peerHelp).toContain("--exchange");
  });

  it("routes `onlyloops <subcmd> --help` to subcommand help in built CLI", () => {
    const cliPath = path.resolve("dist/cli.js");
    if (!fs.existsSync(cliPath)) return;

    const mcpOut = execFileSync(process.execPath, [cliPath, "mcp", "--help"], { encoding: "utf-8" });
    expect(mcpOut).toContain("Usage: onlyloops mcp");

    const sessionOut = execFileSync(process.execPath, [cliPath, "session", "--help"], { encoding: "utf-8" });
    expect(sessionOut).toContain("Usage: onlyloops session");

    const peerOut = execFileSync(process.execPath, [cliPath, "peer", "--help"], { encoding: "utf-8" });
    expect(peerOut).toContain("Usage: onlyloops peer");

    const acpOut = execFileSync(process.execPath, [cliPath, "acp", "--help"], { encoding: "utf-8" });
    expect(acpOut).toContain("Usage: onlyloops acp");

    const daemonOut = execFileSync(process.execPath, [cliPath, "daemon", "--help"], { encoding: "utf-8" });
    expect(daemonOut).toContain("Usage: onlyloops daemon");
  });
});

describe("interactive REPL /model preserves --provider pin", () => {
  it("keeps the pinned provider across /model auto and explicit /model <id>", async () => {
    const cliPath = path.resolve("dist/cli.js");
    if (!fs.existsSync(cliPath)) return;
    const { spawnSync } = await import("node:child_process");
    const res = spawnSync(
      process.execPath,
      [cliPath, "--provider", "openai:pinned", "--model", "gpt-5.4"],
      {
        env: { ...process.env, OPENAI_API_KEY: "fixture" },
        input: "/model auto\n/model gpt-4.1\n/exit\n",
        encoding: "utf-8",
        timeout: 15_000,
      },
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Switched model to auto (provider=openai:pinned)");
    expect(res.stdout).toContain("Switched model to gpt-4.1 (provider=openai:pinned)");
  });
});
