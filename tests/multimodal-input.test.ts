import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  AcpServer,
  buildUserPromptInput,
  createBase64ImagePart,
  OnlyLoopsDaemon,
  OnlyLoopsKernel,
  HttpModelTransport,
  inferImageMimeType,
  loadImageAsContentPart,
  SessionMesh,
  summarizeUserPrompt,
  type OnlyLoopsModule,
  type ModelTransport,
  type ProviderConfig,
  type TranscriptItem,
} from "../src/index.js";
import { recentTurns } from "../src/modules/session-mesh/history.js";
import { serializeResponsesMessageContent, transcriptToAnthropicMessages, transcriptToChatMessages } from "../src/providers/wire-format.js";

// Valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG_BUF = Buffer.from(TINY_PNG_BASE64, "base64");
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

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

describe("multimodal image utilities", () => {
  it("detects PNG/JPEG/GIF/WEBP magic bytes even without file extensions", () => {
    expect(inferImageMimeType("noext", TINY_PNG_BUF)).toBe("image/png");
    expect(inferImageMimeType("noext", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe("image/jpeg");
    expect(inferImageMimeType("noext", Buffer.from("GIF89a000000"))).toBe("image/gif");
    expect(inferImageMimeType("noext", Buffer.from("RIFF0000WEBP"))).toBe("image/webp");
    expect(inferImageMimeType("photo.jpg")).toBe("image/jpeg");
  });

  it("loads local paths, file:// URIs, data URLs, and HTTPS URLs and rejects invalid inputs", () => {
    const dir = makeTempDir("fl-mm-load-");
    const pngPath = path.join(dir, "shot");
    fs.writeFileSync(pngPath, TINY_PNG_BUF);

    const fromRel = loadImageAsContentPart("shot", { cwd: dir, detail: "high" });
    expect(fromRel).toEqual({ type: "input_image", image_url: TINY_PNG_DATA_URL, detail: "high" });

    const fromFileUrl = loadImageAsContentPart(pathToFileURL(pngPath).href);
    expect(fromFileUrl).toEqual({ type: "input_image", image_url: TINY_PNG_DATA_URL });

    const fromDataUrl = loadImageAsContentPart(TINY_PNG_DATA_URL);
    expect(fromDataUrl).toEqual({ type: "input_image", image_url: TINY_PNG_DATA_URL });

    const fromHttps = loadImageAsContentPart("https://example.com/a.png");
    expect(fromHttps).toEqual({ type: "input_image", image_url: "https://example.com/a.png" });

    expect(() => loadImageAsContentPart(path.join(dir, "missing.png"))).toThrow(/not found/i);
    expect(() => loadImageAsContentPart("data:image/svg+xml;base64,PHN2Zz4=")).toThrow(/Unsupported image MIME/i);
    expect(() => loadImageAsContentPart(pngPath, { maxBytes: 10 })).toThrow(/exceeds max size/i);

    expect(buildUserPromptInput("plain text", [])).toBe("plain text");
    const multi = buildUserPromptInput("check this", [pngPath]);
    expect(Array.isArray(multi)).toBe(true);
    expect(summarizeUserPrompt(multi)).toBe("check this [1 image]");
  });
});

describe("HttpModelTransport multimodal serialization across all 3 APIs", () => {
  async function startCaptureServer(handler: (url: string, body: Record<string, unknown>) => Record<string, unknown>) {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
        captured.push({ url: req.url ?? "", body });
        const reply = handler(req.url ?? "", body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return { baseUrl: `http://127.0.0.1:${addr.port}`, captured };
  }

  it("normalizes nested image_url objects written in transcript.json", () => {
    const nested: TranscriptItem[] = [{
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "inspect" },
        { type: "input_image", image_url: { url: TINY_PNG_DATA_URL, detail: "low" } },
      ],
    }];

    expect(serializeResponsesMessageContent("user", nested[0]!.content as Array<{ type: string; text?: string; image_url?: string | { url: string; detail?: "auto" | "low" | "high" }; detail?: "auto" | "low" | "high" }>)).toEqual([
      { type: "input_text", text: "inspect" },
      { type: "input_image", image_url: TINY_PNG_DATA_URL, detail: "low" },
    ]);
    expect(transcriptToChatMessages("sys", nested)[1]!.content).toEqual([
      { type: "text", text: "inspect" },
      { type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "low" } },
    ]);
    expect(transcriptToAnthropicMessages(nested)[0]!.content).toEqual([
      { type: "text", text: "inspect" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } },
    ]);
  });

  it("serializes multimodal content for openai-responses, openai-chat, and anthropic-messages", async () => {
    const { baseUrl, captured } = await startCaptureServer((url) => {
      if (url.endsWith("/responses")) {
        return {
          output: [{ type: "message", content: [{ type: "output_text", text: "responses ok" }] }],
          usage: { input_tokens: 10, output_tokens: 2 },
        };
      }
      if (url.endsWith("/chat/completions")) {
        return {
          choices: [{ message: { content: "chat ok" } }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        };
      }
      return {
        content: [{ type: "text", text: "anthropic ok" }],
        usage: { input_tokens: 10, output_tokens: 2 },
      };
    });

    const items: TranscriptItem[] = [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "What is in these images?" },
          { type: "input_image", image_url: TINY_PNG_DATA_URL, detail: "high" },
          { type: "input_image", image_url: "https://example.com/chart.webp" },
        ],
      },
    ];

    const transport = new HttpModelTransport();
    const baseProvider = {
      id: "test:mm",
      source: "custom" as const,
      baseUrl,
      apiKey: "sk-test",
      defaultModel: "vision-model",
      models: ["vision-model"],
      priority: 1,
    };

    // 1. OpenAI Responses API
    const r1 = await transport.complete(
      { ...baseProvider, api: "openai-responses" },
      { systemPrompt: "sys", items, tools: [], model: "vision-model" },
    );
    expect(r1.text).toBe("responses ok");
    const respInput = captured[0]!.body.input as Array<Record<string, unknown>>;
    expect(respInput[0]!.content).toEqual([
      { type: "input_text", text: "What is in these images?" },
      { type: "input_image", image_url: TINY_PNG_DATA_URL, detail: "high" },
      { type: "input_image", image_url: "https://example.com/chart.webp" },
    ]);

    // 2. OpenAI Chat Completions API
    const r2 = await transport.complete(
      { ...baseProvider, api: "openai-chat" },
      { systemPrompt: "sys", items, tools: [], model: "vision-model" },
    );
    expect(r2.text).toBe("chat ok");
    const chatMsgs = captured[1]!.body.messages as Array<Record<string, unknown>>;
    expect(chatMsgs[1]!.content).toEqual([
      { type: "text", text: "What is in these images?" },
      { type: "image_url", image_url: { url: TINY_PNG_DATA_URL, detail: "high" } },
      { type: "image_url", image_url: { url: "https://example.com/chart.webp" } },
    ]);

    // 3. Anthropic Messages API
    const r3 = await transport.complete(
      { ...baseProvider, api: "anthropic-messages" },
      { systemPrompt: "sys", items, tools: [], model: "vision-model" },
    );
    expect(r3.text).toBe("anthropic ok");
    const anthMsgs = captured[2]!.body.messages as Array<Record<string, unknown>>;
    expect(anthMsgs[0]!.content).toEqual([
      { type: "text", text: "What is in these images?" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 },
      },
      {
        type: "image",
        source: { type: "url", url: "https://example.com/chart.webp" },
        cache_control: { type: "ephemeral" },
      },
    ]);
  });
});

describe("Kernel, ACP v1, and Daemon multimodal input flows", () => {
  function fakeProvider(): ProviderConfig {
    return {
      id: "test:vision",
      source: "custom",
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:1",
      apiKey: "sk-test",
      defaultModel: "vision-1",
      models: ["vision-1"],
      priority: 1,
    };
  }

  it("persists multimodal user prompt and steer in kernel transcript while keeping onUserMessage string-compatible", async () => {
    const dir = makeTempDir("fl-mm-kernel-");
    const sessionDir = path.join(dir, "s1");
    fs.mkdirSync(sessionDir, { recursive: true });

    const seenUserMessages: string[] = [];
    const mod: OnlyLoopsModule = {
      name: "observer",
      onUserMessage(msg) {
        seenUserMessages.push(msg);
      },
    };

    const capturedItems: TranscriptItem[][] = [];
    let call = 0;
    const kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir,
      sessionId: "s1",
      defaultTarget: { provider: fakeProvider(), model: "vision-1" },
      modules: [mod],
      transport: {
        async complete(_p, req) {
          call += 1;
          capturedItems.push(structuredClone(req.items));
          if (call === 1) {
            kernel.steer([
              { type: "input_text", text: "also look at this" },
              { type: "input_image", image_url: "https://example.com/second.png" },
            ]);
            return {
              text: "checking",
              toolCalls: [{ id: "call_1", name: "bash", arguments: { command: "echo hi", description: "say hi" } }],
              usage: { inputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
              stopReason: "tool_calls",
              providerId: "test:vision",
              model: "vision-1",
            };
          }
          return {
            text: "all done",
            toolCalls: [],
            usage: { inputTokens: 8, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
            stopReason: "stop",
            providerId: "test:vision",
            model: "vision-1",
          };
        },
      },
    });

    const res = await kernel.run([
      { type: "input_text", text: "first screenshot" },
      { type: "input_image", image_url: TINY_PNG_DATA_URL },
    ]);
    expect(res.text).toBe("all done");
    expect(seenUserMessages).toEqual([
      "first screenshot\n[image]",
      "also look at this\n[image]",
    ]);

    const secondTurnMsgs = capturedItems[1]!.filter((i) => i.type === "message" && i.role === "user");
    expect(secondTurnMsgs).toHaveLength(2);
    expect(Array.isArray(secondTurnMsgs[0]!.content)).toBe(true);
    expect(Array.isArray(secondTurnMsgs[1]!.content)).toBe(true);

    // Persisted transcript reloads cleanly
    const raw = JSON.parse(fs.readFileSync(kernel.transcript.transcriptPath, "utf-8")) as { items: TranscriptItem[] };
    const persistedUsers = raw.items.filter((i) => i.type === "message" && i.role === "user");
    expect(persistedUsers).toHaveLength(2);
  });

  it("advertises ACP image capability and handles image blocks in session/prompt, session/steer, and session/load", async () => {
    const dir = makeTempDir("fl-mm-acp-");
    const sessionsRoot = path.join(dir, "sessions");
    const pngPath = path.join(dir, "sample.png");
    fs.writeFileSync(pngPath, TINY_PNG_BUF);

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Array<Record<string, unknown>> = [];
    let buf = "";
    output.on("data", (chunk) => {
      buf += chunk.toString("utf-8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    let seenFirstPromptContent: unknown;
    const transport: ModelTransport = {
      async complete(_p, req) {
        const firstUser = req.items.find((i) => i.type === "message" && i.role === "user");
        seenFirstPromptContent = firstUser?.type === "message" ? firstUser.content : undefined;
        return {
          text: "saw image",
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
          stopReason: "stop",
          providerId: "test:vision",
          model: "vision-1",
        };
      },
    };

    const server = new AcpServer({
      sessionsRoot,
      input,
      output,
      factory: {
        createSession: ({ sessionId, cwd, sessionDir }) =>
          new OnlyLoopsKernel({
            cwd,
            sessionDir,
            sessionId,
            defaultTarget: { provider: fakeProvider(), model: "vision-1" },
            transport,
          }),
      },
    });
    server.start();

    const sendRpc = (req: Record<string, unknown>) => {
      input.write(JSON.stringify({ jsonrpc: "2.0", ...req }) + "\n");
    };
    const waitForId = async (id: number) => {
      for (let i = 0; i < 100; i++) {
        const found = lines.find((m) => m.id === id);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for id=${id}`);
    };

    sendRpc({ id: 1, method: "initialize", params: {} });
    const initRes = await waitForId(1);
    const caps = (initRes.result as Record<string, unknown>).agentCapabilities as Record<string, unknown>;
    expect((caps.promptCapabilities as Record<string, unknown>).image).toBe(true);

    sendRpc({ id: 2, method: "session/new", params: { cwd: dir } });
    const newRes = await waitForId(2);
    const sessionId = String((newRes.result as Record<string, unknown>).sessionId);

    const link = { type: "resource_link", name: "source", uri: "https://example.invalid/ref" };
    sendRpc({
      id: 3,
      method: "session/prompt",
      params: {
        sessionId,
        prompt: [
          { type: "text", text: "inspect both" },
          { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
          link,
          { type: "image", uri: pathToFileURL(pngPath).href },
        ],
      },
    });
    const promptRes = await waitForId(3);
    expect((promptRes.result as Record<string, unknown>).stopReason).toBe("end_turn");
    expect(seenFirstPromptContent).toEqual([
      { type: "input_text", text: "inspect both" },
      { type: "input_image", image_url: TINY_PNG_DATA_URL },
      { type: "input_text", text: JSON.stringify(link) },
      { type: "input_image", image_url: pathToFileURL(pngPath).href },
    ]);

    // Replay via session/load should emit both text and image user_message_chunks
    const beforeLoad = lines.length;
    sendRpc({ id: 4, method: "session/load", params: { sessionId, cwd: dir } });
    await waitForId(4);
    const replayUpdates = lines
      .slice(beforeLoad)
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as Record<string, unknown>).update as Record<string, unknown>);
    expect(replayUpdates.some((u) => u.sessionUpdate === "user_message_chunk" && (u.content as Record<string, unknown>).type === "image")).toBe(true);
  });

  it("accepts images in OnlyLoopsDaemon POST /sessions/:id/prompt", async () => {
    const dir = makeTempDir("fl-mm-daemon-");
    const sessionsRoot = path.join(dir, "sessions");
    const pngPath = path.join(dir, "ui.png");
    fs.writeFileSync(pngPath, TINY_PNG_BUF);

    let receivedContent: unknown;
    const daemon = new OnlyLoopsDaemon({
      sessionsRoot,
      authToken: "mm-test-token",
      factory: {
        createSession: ({ sessionId, cwd, sessionDir }) =>
          new OnlyLoopsKernel({
            cwd,
            sessionDir,
            sessionId,
            defaultTarget: { provider: fakeProvider(), model: "vision-1" },
            transport: {
              async complete(_p, req) {
                const u = req.items.find((i) => i.type === "message" && i.role === "user");
                receivedContent = u?.type === "message" ? u.content : undefined;
                return {
                  text: "daemon vision ok",
                  toolCalls: [],
                  usage: { inputTokens: 6, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
                  stopReason: "stop",
                  providerId: "test:vision",
                  model: "vision-1",
                };
              },
            },
          }),
      },
    });
    const addr = await daemon.listenTcp(0);
    cleanups.push(() => daemon.close());

    const headers = { "Content-Type": "application/json", Authorization: "Bearer mm-test-token" };
    const createRes = await fetch(`${addr.url}/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cwd: dir }),
    });
    const created = (await createRes.json()) as { sessionId: string };

    const promptRes = await fetch(`${addr.url}/sessions/${created.sessionId}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "review layout", images: [pngPath] }),
    });
    expect(promptRes.status).toBe(200);
    const runOut = (await promptRes.json()) as { text: string };
    expect(runOut.text).toBe("daemon vision ok");
    expect(receivedContent).toEqual([
      { type: "input_text", text: "review layout" },
      { type: "input_image", image_url: pathToFileURL(pngPath).href },
    ]);
  });
  it("accounts for base64 padding at exact maxBytes boundary", () => {
    for (const [size, expectedPad] of [
      [19, "=="],
      [20, "="],
      [21, ""],
    ] as const) {
      const b64 = Buffer.alloc(size, 0x41).toString("base64");
      if (expectedPad) expect(b64.endsWith(expectedPad)).toBe(true);
      else expect(b64.endsWith("=")).toBe(false);

      const part = createBase64ImagePart(b64, "image/png", { maxBytes: size });
      expect(part.type).toBe("input_image");
      expect(() => createBase64ImagePart(b64, "image/png", { maxBytes: size - 1 })).toThrow(/max size/i);
    }
  });

  it("deduplicates multimodal and image-only turns in SessionMesh peek", async () => {
    const dir = makeTempDir("fl-mm-mesh-");
    const sessionDir = path.join(dir, "sessions", "mesh-mm");
    let turn = 0;
    const kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir,
      sessionId: "mesh-mm",
      defaultTarget: { provider: fakeProvider(), model: "vision-1" },
      transport: {
        async complete() {
          turn += 1;
          return {
            text: `answer-${turn}`,
            toolCalls: [],
            usage: { inputTokens: 4, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
            stopReason: "stop",
            providerId: "test:vision",
            model: "vision-1",
          };
        },
      },
    });
    const mesh = new SessionMesh();
    cleanups.push(() => mesh.close());
    mesh.registerSession({ sessionId: "mesh-mm", cwd: dir, sessionDir, kernel });

    await mesh.runTurn("mesh-mm", [{ type: "input_image", image_url: TINY_PNG_DATA_URL }]);
    await mesh.runTurn("mesh-mm", [
      { type: "input_text", text: "describe" },
      { type: "input_image", image_url: TINY_PNG_DATA_URL },
    ]);

    // turns > memory.length forces recentTurns() to merge disk transcript with in-memory turns.
    const peeked = mesh.peekSession("mesh-mm", { turns: 10 });
    expect(peeked.turns).toEqual([
      { prompt: "[1 image]", answer: "answer-1" },
      { prompt: "describe [1 image]", answer: "answer-2" },
    ]);

    // Cold disk-only read (empty memory) should also produce identical summaries.
    const cold = recentTurns(sessionDir, [], 10);
    expect(cold).toEqual([
      { prompt: "[1 image]", answer: "answer-1" },
      { prompt: "describe [1 image]", answer: "answer-2" },
    ]);
  });

  it("rejects missing value for --image / -i in CLI", () => {
    const cliDist = path.resolve(process.cwd(), "dist/cli.js");
    for (const args of [["--image"], ["-i"], ["--image="], ["--image", "--model", "x"]]) {
      let stderr = "";
      let failed = false;
      try {
        execFileSync(process.execPath, [cliDist, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        failed = true;
        stderr = String((err as { stderr?: string }).stderr ?? "");
      }
      expect(failed).toBe(true);
      expect(stderr).toMatch(/Missing value for (--image|-i)/);
    }
  });
});
