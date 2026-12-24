import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpServer,
  assembleKernel,
  buildSystemPrompt,
  listSavedSessions,
  resolveSessionDir,
  type ModelTransport,
  type ProviderConfig,
} from "../src/index.js";
import { parseArgs, resolveAppendSystemPrompt } from "../src/cli-args.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeFakeProviders(): ProviderConfig[] {
  return [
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
}

function createAcpHarness(sessionsRoot: string, capturedPrompts: string[]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: Record<string, unknown>[] = [];
  let buf = "";
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf-8");
    const parts = buf.split("\n");
    buf = parts.pop() ?? "";
    for (const part of parts) {
      if (part.trim()) lines.push(JSON.parse(part) as Record<string, unknown>);
    }
  });

  const transport: ModelTransport = {
    async complete(_provider, req) {
      capturedPrompts.push(req.systemPrompt);
      return {
        text: "ack",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
      };
    },
  };

  const server = new AcpServer({
    sessionsRoot,
    input,
    output,
    factory: {
      createSession({ sessionId, cwd, sessionDir, appendSystemPrompt }) {
        const assembled = assembleKernel({
          sessionId,
          sessionDir,
          cwd,
          onlyloopsHome: sessionsRoot,
          sandboxMode: "off",
          providers: makeFakeProviders(),
          transport,
          appendSystemPrompt,
        });
        return { kernel: assembled.kernel, titles: assembled.treeMod.tree };
      },
    },
  });

  const rpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
    await server.handleMessage({ jsonrpc: "2.0", id, method, params });
    return lines.find((msg) => msg.id === id);
  };

  return { server, rpc, lines };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("appendSystemPrompt runtime & CLI", () => {
  it("appends host instructions to systemPrompt without polluting session.jsonl or transcript.json", async () => {
    const dir = makeTempDir("ol-append-sp-");
    const sessionsRoot = path.join(dir, "sessions");
    const { sessionId, sessionDir } = resolveSessionDir(sessionsRoot, "sp_clean_test");
    const captured: string[] = [];

    const transport: ModelTransport = {
      async complete(_provider, req) {
        captured.push(req.systemPrompt);
        return {
          text: "done",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
        };
      },
    };

    const hostPrompt = "Host routing contract: deliver via host channel.";
    const { kernel } = assembleKernel({
      sessionId,
      sessionDir,
      cwd: dir,
      onlyloopsHome: dir,
      sandboxMode: "off",
      providers: makeFakeProviders(),
      transport,
      appendSystemPrompt: hostPrompt,
    });

    await kernel.run("Summarize the quarterly roadmap");

    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain(hostPrompt);
    const expectedBase = buildSystemPrompt({
      transcriptPath: kernel.transcript.transcriptPath,
      extraFragments: [hostPrompt],
    });
    expect(captured[0]).toBe(expectedBase);

    const sessionJsonl = fs.readFileSync(path.join(sessionDir, "session.jsonl"), "utf-8");
    const transcriptJson = fs.readFileSync(path.join(sessionDir, "transcript.json"), "utf-8");
    expect(sessionJsonl).toContain("Summarize the quarterly roadmap");
    expect(sessionJsonl).not.toContain(hostPrompt);
    expect(transcriptJson).not.toContain(hostPrompt);

    const listed = listSavedSessions(sessionsRoot, { compact: true });
    expect(listed[0]?.firstPrompt).toBe("Summarize the quarterly roadmap");
  });

  it("parses and resolves --append-system-prompt (including leading dash) and --append-system-prompt-file", () => {
    const dir = makeTempDir("ol-append-cli-");
    const promptFile = path.join(dir, "host.md");
    fs.writeFileSync(promptFile, "File host instructions\n", "utf-8");

    const parsed = parseArgs([
      "--append-system-prompt-file",
      "host.md",
      "--append-system-prompt",
      "- Bullet inline rule",
      "-p",
      "hello",
    ]);
    expect(parsed.flags["append-system-prompt"]).toBe("- Bullet inline rule");
    expect(resolveAppendSystemPrompt(parsed.flags, dir)).toBe("File host instructions\n\n- Bullet inline rule");

    expect(() => parseArgs(["--append-system-prompt"])).toThrow(/Missing value for --append-system-prompt/);
    expect(() => parseArgs(["--append-system-prompt-file", "-p", "hi"])).toThrow(/Missing value for --append-system-prompt-file/);
  });
});

describe("ACP _meta.appendSystemPrompt capability and persistence", () => {
  it("advertises appendSystemPrompt capability and persists across session/load and session/fork", async () => {
    const dir = makeTempDir("ol-acp-sp-");
    const sessionsRoot = path.join(dir, "sessions");
    const captured1: string[] = [];
    const h1 = createAcpHarness(sessionsRoot, captured1);

    const init = await h1.rpc(1, "initialize", {});
    const caps = (init?.result as { agentCapabilities?: { _meta?: Record<string, unknown> } })?.agentCapabilities;
    expect(caps?._meta?.appendSystemPrompt).toBe(true);

    const hostInstructions = "External host protocol v1: keep replies concise.";
    const created = await h1.rpc(2, "session/new", {
      cwd: dir,
      _meta: { sessionId: "sp_acp_1", appendSystemPrompt: hostInstructions },
    });
    expect((created?.result as { sessionId?: string })?.sessionId).toBe("sp_acp_1");

    await h1.rpc(3, "session/prompt", {
      sessionId: "sp_acp_1",
      prompt: [{ type: "text", text: "Check build status" }],
    });
    expect(captured1[0]).toContain(hostInstructions);
    const jsonl = fs.readFileSync(path.join(sessionsRoot, "sp_acp_1", "session.jsonl"), "utf-8");
    expect(jsonl).toContain("Check build status");
    expect(jsonl).not.toContain(hostInstructions);

    // Reload on a fresh server without resending _meta.appendSystemPrompt -> restored from meta.json
    const captured2: string[] = [];
    const h2 = createAcpHarness(sessionsRoot, captured2);
    const loaded = await h2.rpc(4, "session/load", { sessionId: "sp_acp_1", cwd: dir });
    expect((loaded?.result as { loaded?: boolean })?.loaded).toBe(true);
    await h2.rpc(5, "session/prompt", {
      sessionId: "sp_acp_1",
      prompt: [{ type: "text", text: "Second turn" }],
    });
    expect(captured2[0]).toContain(hostInstructions);

    // Fork inherits appendSystemPrompt by default
    const forked1 = await h2.rpc(6, "session/fork", { sessionId: "sp_acp_1" });
    const forkId1 = (forked1?.result as { sessionId: string }).sessionId;
    await h2.rpc(7, "session/prompt", {
      sessionId: forkId1,
      prompt: [{ type: "text", text: "Fork turn" }],
    });
    expect(captured2[1]).toContain(hostInstructions);

    // Fork with explicit null clears inherited appendSystemPrompt
    const forked2 = await h2.rpc(8, "session/fork", {
      sessionId: "sp_acp_1",
      _meta: { appendSystemPrompt: null },
    });
    const forkId2 = (forked2?.result as { sessionId: string }).sessionId;
    await h2.rpc(9, "session/prompt", {
      sessionId: forkId2,
      prompt: [{ type: "text", text: "Clean fork turn" }],
    });
    expect(captured2[2]).not.toContain(hostInstructions);

    // Load with updated appendSystemPrompt replaces persisted value
    const captured3: string[] = [];
    const h3 = createAcpHarness(sessionsRoot, captured3);
    const updatedInstructions = "External host protocol v2: updated rules.";
    await h3.rpc(10, "session/load", {
      sessionId: "sp_acp_1",
      cwd: dir,
      _meta: { appendSystemPrompt: updatedInstructions },
    });
    await h3.rpc(11, "session/prompt", {
      sessionId: "sp_acp_1",
      prompt: [{ type: "text", text: "Third turn" }],
    });
    expect(captured3[0]).toContain(updatedInstructions);
    expect(captured3[0]).not.toContain(hostInstructions);

    // Invalid type rejected with -32602
    const bad = await h3.rpc(12, "session/new", {
      cwd: dir,
      _meta: { appendSystemPrompt: 42 },
    });
    expect((bad?.error as { code?: number })?.code).toBe(-32602);
  });
});
