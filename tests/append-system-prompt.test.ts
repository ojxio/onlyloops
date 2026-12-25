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

function createAcpHarness(
  sessionsRoot: string,
  capturedPrompts: string[],
  options?: {
    defaultAppendSystemPrompt?: string;
    failNextCreate?: () => boolean;
    onComplete?: () => Promise<void> | void;
    onKernelClose?: (sessionId: string) => void;
  },
) {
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
      await options?.onComplete?.();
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
        if (options?.failNextCreate?.()) {
          throw new Error("simulated createSession failure");
        }
        const assembled = assembleKernel({
          sessionId,
          sessionDir,
          cwd,
          onlyloopsHome: sessionsRoot,
          sandboxMode: "off",
          providers: makeFakeProviders(),
          transport,
          appendSystemPrompt: appendSystemPrompt ?? options?.defaultAppendSystemPrompt,
        });
        if (options?.onKernelClose) {
          const origClose = assembled.kernel.close.bind(assembled.kernel);
          assembled.kernel.close = async () => {
            options.onKernelClose!(sessionId);
            return origClose();
          };
        }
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
    expect(() => parseArgs(["--append-system-prompt-file", ""])).toThrow(/Missing value for --append-system-prompt-file/);
    expect(() => parseArgs(["--append-system-prompt-file", "   "])).toThrow(/Missing value for --append-system-prompt-file/);
    expect(() => parseArgs(["--append-system-prompt-file="])).toThrow(/Missing value for --append-system-prompt-file/);
    expect(() => parseArgs(["--append-system-prompt-file=   "])).toThrow(/Missing value for --append-system-prompt-file/);
    expect(() => resolveAppendSystemPrompt({ "append-system-prompt-file": "" }, dir)).toThrow(
      /Missing value for --append-system-prompt-file/,
    );
    expect(() => resolveAppendSystemPrompt({ "append-system-prompt-file": "   " }, dir)).toThrow(
      /Missing value for --append-system-prompt-file/,
    );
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

  it("rebuilds live session on same-server session/load prompt update/clear, blocks during active prompt, and leaves meta.json intact on createSession failure", async () => {
    const dir = makeTempDir("ol-acp-sp-warm-");
    const sessionsRoot = path.join(dir, "sessions");
    const captured: string[] = [];
    const closedSessions: string[] = [];
    let shouldFailCreate = false;
    let releasePrompt: (() => void) | undefined;
    let promptStarted: (() => void) | undefined;

    const h = createAcpHarness(sessionsRoot, captured, {
      failNextCreate: () => {
        if (!shouldFailCreate) return false;
        shouldFailCreate = false;
        return true;
      },
      onComplete: async () => {
        if (promptStarted) {
          promptStarted();
          promptStarted = undefined;
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
        }
      },
      onKernelClose: (sid) => closedSessions.push(sid),
    });

    await h.rpc(1, "session/new", {
      cwd: dir,
      _meta: { sessionId: "warm_1", appendSystemPrompt: "Prompt v1" },
    });
    await h.rpc(2, "session/set_config_option", {
      sessionId: "warm_1",
      configId: "reasoning_effort",
      value: "high",
    });
    await h.rpc(3, "session/prompt", {
      sessionId: "warm_1",
      prompt: [{ type: "text", text: "Turn 1" }],
    });
    expect(captured[0]).toContain("Prompt v1");

    // 1. Same-server session/load with updated appendSystemPrompt rebuilds live kernel, closes previous, preserves sessionConfig
    const updatedRes = await h.rpc(4, "session/load", {
      sessionId: "warm_1",
      cwd: dir,
      _meta: { appendSystemPrompt: "Prompt v2" },
    });
    expect((updatedRes?.result as { loaded?: boolean })?.loaded).toBe(true);
    expect(closedSessions).toEqual(["warm_1"]);
    const configOpts = (updatedRes?.result as { configOptions?: Array<{ id: string; currentValue: string }> })?.configOptions;
    expect(configOpts?.find((o) => o.id === "reasoning_effort")?.currentValue).toBe("high");

    await h.rpc(5, "session/prompt", {
      sessionId: "warm_1",
      prompt: [{ type: "text", text: "Turn 2" }],
    });
    expect(captured[1]).toContain("Prompt v2");
    expect(captured[1]).not.toContain("Prompt v1");

    // 2. Rejects with -32009 while a prompt is in progress, without mutating meta.json
    const startedPromise = new Promise<void>((resolve) => {
      promptStarted = resolve;
    });
    const inFlight = h.rpc(6, "session/prompt", {
      sessionId: "warm_1",
      prompt: [{ type: "text", text: "Busy turn" }],
    });
    await startedPromise;
    const busyLoad = await h.rpc(7, "session/load", {
      sessionId: "warm_1",
      cwd: dir,
      _meta: { appendSystemPrompt: "Prompt v3" },
    });
    expect((busyLoad?.error as { code?: number })?.code).toBe(-32009);
    const metaDuringBusy = JSON.parse(fs.readFileSync(path.join(sessionsRoot, "warm_1", "meta.json"), "utf-8"));
    expect(metaDuringBusy.appendSystemPrompt).toBe("Prompt v2");
    releasePrompt?.();
    await inFlight;

    // 3. createSession failure during warm session/load leaves meta.json and live session intact
    shouldFailCreate = true;
    const failedWarm = await h.rpc(8, "session/load", {
      sessionId: "warm_1",
      cwd: dir,
      _meta: { appendSystemPrompt: "Prompt failed" },
    });
    expect(failedWarm?.error).toBeDefined();
    const metaAfterFail = JSON.parse(fs.readFileSync(path.join(sessionsRoot, "warm_1", "meta.json"), "utf-8"));
    expect(metaAfterFail.appendSystemPrompt).toBe("Prompt v2");

    // 4. Same-server session/load with explicit clear (null) rebuilds live kernel without prompt and persists ""
    const clearedRes = await h.rpc(9, "session/load", {
      sessionId: "warm_1",
      cwd: dir,
      _meta: { appendSystemPrompt: null },
    });
    expect((clearedRes?.result as { loaded?: boolean })?.loaded).toBe(true);
    expect(closedSessions).toEqual(["warm_1", "warm_1"]);
    const metaAfterClear = JSON.parse(fs.readFileSync(path.join(sessionsRoot, "warm_1", "meta.json"), "utf-8"));
    expect(metaAfterClear.appendSystemPrompt).toBe("");
    await h.rpc(10, "session/prompt", {
      sessionId: "warm_1",
      prompt: [{ type: "text", text: "Turn 4" }],
    });
    expect(captured[3]).not.toContain("Prompt v2");

    // 5. Cold session/load createSession failure leaves meta.json untouched
    let failCold = true;
    const hColdFail = createAcpHarness(sessionsRoot, [], {
      failNextCreate: () => {
        if (!failCold) return false;
        failCold = false;
        return true;
      },
    });
    const failedCold = await hColdFail.rpc(11, "session/load", {
      sessionId: "warm_1",
      cwd: dir,
      _meta: { appendSystemPrompt: "Cold fail should not persist" },
    });
    expect(failedCold?.error).toBeDefined();
    const metaAfterColdFail = JSON.parse(fs.readFileSync(path.join(sessionsRoot, "warm_1", "meta.json"), "utf-8"));
    expect(metaAfterColdFail.appendSystemPrompt).toBe("");
  });

  it("persists explicit clear across reload and fork even when server has a default --append-system-prompt, and guards malformed meta.json", async () => {
    const dir = makeTempDir("ol-acp-sp-default-");
    const sessionsRoot = path.join(dir, "sessions");
    const serverDefault = "SERVER_DEFAULT_HOST_PROMPT";

    const cap1: string[] = [];
    const h1 = createAcpHarness(sessionsRoot, cap1, { defaultAppendSystemPrompt: serverDefault });

    // Session A: unset -> inherits server default on create and reload
    await h1.rpc(1, "session/new", { cwd: dir, _meta: { sessionId: "unset_s" } });
    await h1.rpc(2, "session/prompt", { sessionId: "unset_s", prompt: [{ type: "text", text: "hi" }] });
    expect(cap1[0]).toContain(serverDefault);

    // Session B: explicitly cleared via null -> suppresses server default on create and after reload
    await h1.rpc(3, "session/new", { cwd: dir, _meta: { sessionId: "cleared_s", appendSystemPrompt: null } });
    const clearedMeta = JSON.parse(fs.readFileSync(path.join(sessionsRoot, "cleared_s", "meta.json"), "utf-8"));
    expect(clearedMeta.appendSystemPrompt).toBe("");
    await h1.rpc(4, "session/prompt", { sessionId: "cleared_s", prompt: [{ type: "text", text: "hi" }] });
    expect(cap1[1]).not.toContain(serverDefault);

    // Session C: explicit prompt, then forked with null -> fork persists "" and stays cleared after reload
    await h1.rpc(5, "session/new", { cwd: dir, _meta: { sessionId: "parent_s", appendSystemPrompt: "PARENT_PROMPT" } });
    const forkCleared = await h1.rpc(6, "session/fork", {
      sessionId: "parent_s",
      _meta: { sessionId: "fork_cleared_s", appendSystemPrompt: null },
    });
    expect((forkCleared?.result as { sessionId?: string })?.sessionId).toBe("fork_cleared_s");
    const forkMeta = JSON.parse(fs.readFileSync(path.join(sessionsRoot, "fork_cleared_s", "meta.json"), "utf-8"));
    expect(forkMeta.appendSystemPrompt).toBe("");

    // Reload all three on a fresh server that ALSO has defaultAppendSystemPrompt
    const cap2: string[] = [];
    const h2 = createAcpHarness(sessionsRoot, cap2, { defaultAppendSystemPrompt: serverDefault });
    await h2.rpc(7, "session/load", { sessionId: "unset_s", cwd: dir });
    await h2.rpc(8, "session/prompt", { sessionId: "unset_s", prompt: [{ type: "text", text: "again" }] });
    expect(cap2[0]).toContain(serverDefault);

    await h2.rpc(9, "session/load", { sessionId: "cleared_s", cwd: dir });
    await h2.rpc(10, "session/prompt", { sessionId: "cleared_s", prompt: [{ type: "text", text: "again" }] });
    expect(cap2[1]).not.toContain(serverDefault);

    await h2.rpc(11, "session/load", { sessionId: "fork_cleared_s", cwd: dir });
    await h2.rpc(12, "session/prompt", { sessionId: "fork_cleared_s", prompt: [{ type: "text", text: "again" }] });
    expect(cap2[2]).not.toContain(serverDefault);
    expect(cap2[2]).not.toContain("PARENT_PROMPT");

    // Malformed non-string appendSystemPrompt in source meta.json must not throw TypeError on fork
    const parentMetaPath = path.join(sessionsRoot, "parent_s", "meta.json");
    const malformedMeta = JSON.parse(fs.readFileSync(parentMetaPath, "utf-8"));
    malformedMeta.appendSystemPrompt = 12345;
    fs.writeFileSync(parentMetaPath, JSON.stringify(malformedMeta), "utf-8");
    const forkMalformed = await h2.rpc(13, "session/fork", {
      sessionId: "parent_s",
      _meta: { sessionId: "fork_malformed_s" },
    });
    expect((forkMalformed?.result as { sessionId?: string })?.sessionId).toBe("fork_malformed_s");
  });
});
