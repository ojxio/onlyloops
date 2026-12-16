import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import { AcpServer, OnlyLoopsKernel, HttpModelTransport, type ModelTurnRequest, type ProviderConfig } from "../src/index.js";

const provider: ProviderConfig = {
  id: "fixture", name: "fixture", source: "onlyloops", authMode: "none", api: "openai-responses",
  baseUrl: "http://localhost/v1", models: [{ id: "test" }], defaultModel: "test", priority: 1,
};
const request: ModelTurnRequest = { model: "test", systemPrompt: "test", items: [], tools: [] };
const headers = { "content-type": "text/event-stream" };
const failed = {
  type: "response.failed", response: { status: "failed", error: { code: "server_error", message: "connection lost mid-reply" } },
};
const complete = { type: "response.completed", response: { status: "completed", output: [] } };
const text = (delta: string) => ({ type: "response.output_text.delta", delta });
const thought = (delta: string) => ({ type: "response.reasoning_text.delta", delta });
const tool = (id: string) => ({
  type: "response.output_item.done",
  item: { type: "function_call", id, call_id: id, name: "bash", arguments: JSON.stringify({ command: `echo ${id} >> calls` }) },
});
function stream(...events: unknown[]) {
  return new Response(events.map(e => `data: ${e === "[DONE]" ? e : JSON.stringify(e)}\n\n`).join(""), { headers });
}
function mock(...responses: Response[]) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    const response = responses.shift();
    if (!response) throw new Error("unexpected request");
    return response;
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const transport = () => new HttpModelTransport({ retryBaseDelayMs: 10 });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("retries the identical request without replaying tools or accepting abandoned tool calls", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fl-retry-"));
  try {
    const fetch = mock(stream(tool("first"), complete), stream(tool("abandoned"), failed), stream(text("OK"), complete));
    const kernel = new OnlyLoopsKernel({ cwd: dir, sessionDir: dir, sessionId: "test", transport: transport(),
      defaultTarget: { provider, model: "test" }, maxTurns: 3 });
    expect(await kernel.run("test")).toMatchObject({ text: "OK", turns: 2 });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2]).toEqual(fetch.mock.calls[1]);
    expect(fs.readFileSync(path.join(dir, "calls"), "utf8")).toBe("first\n");
    expect(fs.readFileSync(path.join(dir, "transcript.json"), "utf8")).not.toContain("abandoned");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("preserves live deltas, suppresses replayed prefixes and discards intermediate attempts", async () => {
  const seen: string[] = [];
  mock(stream(thought("why"), text("hel"), failed), stream(text("discard")),
    stream(thought("why!"), text("hello"), complete));
  const result = await transport().complete(provider, { ...request,
    onTextDelta: d => seen.push(d), onReasoningDelta: d => seen.push(d) });
  expect(result).toMatchObject({ text: "hello", reasoning: "why!" });
  expect(seen).toEqual(["why", "hel", "!", "lo"]);
});

it("separates divergent live text and returns only the new answer after a read error", async () => {
  const seen: string[] = [];
  let sent = false;
  const broken = new ReadableStream({ pull(controller) {
    if (sent) return controller.error(new TypeError("terminated"));
    sent = true;
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(text("partial"))}\n\n`));
  } });
  mock(new Response(broken, { headers }), stream(text("OK"), { type: "response.done" }));
  const result = await transport().complete(provider, { ...request, onTextDelta: d => seen.push(d) });
  expect(result.text).toBe("OK");
  expect(seen.join("")).toBe("partial\n\nOK");
});

it("shares the retry budget between HTTP failure, EOF and a missing terminal before [DONE]", async () => {
  const fetch = mock(new Response("busy", { status: 503 }), stream(text("partial")), stream(tool("partial"), "[DONE]"));
  await expect(transport().complete(provider, request)).rejects.toThrow(/before a terminal/);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("surfaces the final failure when retries are disabled", async () => {
  const fetch = mock(stream(failed));
  await expect(new HttpModelTransport({ maxRetries: 0 }).complete(provider, request)).rejects.toThrow(/connection lost/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["invalid_request_error", "insufficient_quota", "context_length_exceeded", "unknown_code"])("does not retry %s", async code => {
  const fetch = mock(stream({ type: "response.failed", response: { error: { code, message: "server_error" } } }));
  await expect(transport().complete(provider, request)).rejects.toThrow(code);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("cancels backoff without opening another request", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fetch = mock(stream(failed));
  const pending = transport().complete(provider, { ...request, signal: controller.signal });
  await vi.advanceTimersByTimeAsync(1);
  expect(vi.getTimerCount()).toBe(1);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(vi.getTimerCount()).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("stops at the terminal frame even if the server leaves the stream open", async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(complete)}\n\n`));
  }, cancel });
  mock(new Response(stream, { headers }));
  expect(await transport().complete(provider, request)).toMatchObject({ stopReason: "stop" });
  expect(cancel).toHaveBeenCalledOnce();
});

it("does not retry a local consumer failure", async () => {
  const fetch = mock(stream(text("ok"), complete));
  await expect(transport().complete(provider, { ...request,
    onTextDelta: () => { throw new Error("consumer error"); },
  })).rejects.toThrow("consumer error");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("honors the delay cap on transient stream errors", async () => {
  const response = stream(failed);
  response.headers.set("Retry-After", "60");
  const fetch = mock(response);
  await expect(transport().complete(provider, request)).rejects.toThrow(/server_error/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("rejects a failed response.done instead of committing the partial text", async () => {
  const fetch = mock(stream(text("partial"), { ...failed, type: "response.done" }), stream(text("OK"), complete));
  expect(await transport().complete(provider, request)).toMatchObject({ text: "OK" });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([
  ["error", { type: "invalid_request_error", code: "invalid_request_error", message: "bad request" }],
  ["response.failed", { type: "invalid_request_error", message: "bad request" }],
  ["message", { type: "error", code: 400, message: "invalid timeout value" }],
  ["error", { type: "invalid_request_error", code: "error", message: "invalid timeout value" }],
] as const)("preserves permanent SSE %s errors with structured details %j", async (event, detail) => {
  const fetch = mock(new Response(`event: ${event}\ndata: ${JSON.stringify(detail)}\n\n`, { headers }));
  await expect(transport().complete(provider, request)).rejects.toThrow(detail.message);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("returns cancelled from an ACP prompt interrupted during retry backoff", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "fl-acp-retry-"));
  try {
    vi.useFakeTimers();
    const fetch = mock(stream(failed));
    const output = new PassThrough();
    const messages: Array<{ id: number; result?: { sessionId?: string; stopReason?: string } }> = [];
    output.on("data", chunk => messages.push(JSON.parse(chunk.toString())));
    const server = new AcpServer({
      input: new PassThrough(), output, sessionsRoot: path.join(base, "sessions"),
      factory: { createSession: ({ sessionId, cwd, sessionDir }) => new OnlyLoopsKernel({
        sessionId, cwd, sessionDir, transport: transport(), defaultTarget: { provider, model: "test" },
      }) },
    });
    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: base } });
    const sessionId = messages.find(m => m.id === 1)?.result?.sessionId;
    const pending = server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "test" }] } });
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(1);
    await server.handleMessage({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    await pending;
    expect(messages.find(m => m.id === 2)?.result?.stopReason).toBe("cancelled");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

function openStream() {
  let send!: (raw: string) => void;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) { send = raw => controller.enqueue(new TextEncoder().encode(raw)); }, cancel,
  });
  return { response: new Response(body, { headers }), send, cancel };
}

it("cancels heartbeat-only Responses streams and retries without accepting abandoned tools", async () => {
  vi.useFakeTimers();
  const first = openStream();
  const fetch = mock(first.response, stream(text('ok'), complete));
  const pending = transport().complete(provider, request);
  first.send(`data: ${JSON.stringify(tool('abandoned'))}\n\n`);
  for (let i = 0; i < 20; i++) {
    first.send(': heartbeat\r\n\r\nevent: ping\ndata: {"type":"ping"}\n\ndata:   \n\ndata: junk\n\n');
    await vi.advanceTimersByTimeAsync(6000);
  }
  expect(first.cancel).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(20);
  expect(await pending).toMatchObject({ text: 'ok', toolCalls: [] });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("renews the idle deadline on complete events, not partial frames", async () => {
  vi.useFakeTimers();
  const live = openStream();
  mock(live.response);
  const pending = new HttpModelTransport({ maxRetries: 0 }).complete(provider, request);
  const rejected = expect(pending).rejects.toMatchObject({retryable: true, providerId: provider.id, message: expect.stringContaining('idle')});
  await vi.advanceTimersByTimeAsync(110_000);
  live.send(`data: ${JSON.stringify(text('progress'))}\r\n\r\n`);
  await vi.advanceTimersByTimeAsync(110_000);
  expect(live.cancel).not.toHaveBeenCalled();
  live.send('data: {');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(live.cancel).toHaveBeenCalledOnce();
  await rejected;
});

it("bounds silent retries even when stream cancellation never resolves", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const fetch = mock(...Array.from({ length: 3 }, () => new Response(new ReadableStream({ cancel }), { headers })));
  const rejected = expect(transport().complete(provider, request)).rejects.toThrow(/idle/);
  await vi.advanceTimersByTimeAsync(361_000);
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(cancel).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});
