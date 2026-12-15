import { afterEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  FeishuReactionStateMachine,
  OnlyLoopsKernel,
  HttpModelTransport,
  runBashProcess,
  TranscriptStore,
  type OnlyLoopsModule,
  type KernelEvent,
  type ModelTransport,
  type ModelTurnResponse,
  type ProviderConfig,
} from "../src/index.js";

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    await Promise.resolve(fn()).catch(() => undefined);
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const dummyProvider: ProviderConfig = {
  id: "mock",
  name: "Mock",
  api: "openai-responses",
  baseUrl: "http://mock.local",
  models: [{ id: "mock-model" }],
  source: "test",
};

function makeTransport(turns: ModelTurnResponse[]): ModelTransport {
  let idx = 0;
  return {
    async complete() {
      const next = turns[idx++];
      if (!next) throw new Error(`Unexpected extra model call #${idx}`);
      return next;
    },
  };
}

const emptyUsage = { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 };

async function startFixtureServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c.toString("utf-8"); });
    req.on("end", () => handler(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

describe("Parallel tool execution (pi-agent-core 3-phase pattern) & kernel hardening", () => {
  it("executes multiple bash tool calls concurrently and commits transcript outputs in original call order", async () => {
    const dir = makeTmpDir("fl-parallel-");
    const transport = makeTransport([
      {
        text: "",
        toolCalls: [
          { id: "c1", name: "bash", arguments: { command: "sleep 0.22 && echo first" } },
          { id: "c2", name: "bash", arguments: { command: "sleep 0.10 && echo second" } },
          { id: "c3", name: "bash", arguments: { command: "echo third" } },
        ],
        usage: emptyUsage,
        stopReason: "tool_calls",
        providerId: "mock",
        model: "mock-model",
      },
      {
        text: "all done",
        toolCalls: [],
        usage: emptyUsage,
        stopReason: "stop",
        providerId: "mock",
        model: "mock-model",
      },
    ]);

    const kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir: path.join(dir, "session"),
      transport,
      defaultTarget: { provider: dummyProvider, model: "mock-model" },
    });

    const endOrder: string[] = [];
    let sumDurationMs = 0;
    kernel.subscribe((ev: KernelEvent) => {
      if (ev.type === "tool_end") {
        endOrder.push(ev.callId);
        sumDurationMs += ev.result.durationMs;
      }
    });

    const t0 = Date.now();
    const res = await kernel.run("run 3 tools");
    const elapsed = Date.now() - t0;

    expect(res.stopReason).toBe("completed");
    expect(res.text).toBe("all done");
    // Parallel execution finishes strictly faster than running all 3 tools sequentially
    expect(elapsed).toBeLessThan(sumDurationMs);
    expect(endOrder.indexOf("c3")).toBeLessThan(endOrder.indexOf("c1"));

    const outputs = kernel.transcript
      .getItems()
      .filter((it): it is Extract<typeof it, { type: "function_call_output" }> => it.type === "function_call_output");
    expect(outputs.map((o) => o.call_id)).toEqual(["c1", "c2", "c3"]);
    expect(outputs[0]!.output).toContain("first");
    expect(outputs[1]!.output).toContain("second");
    expect(outputs[2]!.output).toContain("third");
  });

  it("runs beforeBash hooks sequentially before parallel execution and preserves blocked call slots", async () => {
    const dir = makeTmpDir("fl-parallel-hooks-");
    const timeline: string[] = [];

    const hookMod: OnlyLoopsModule = {
      name: "order-checker",
      async beforeBash(req) {
        timeline.push(`before:${req.callId}`);
        await new Promise((r) => setTimeout(r, 15));
        if (req.callId === "c2") return { allow: false, reason: "policy denied c2" };
        return { allow: true };
      },
      async afterBash(req, result) {
        timeline.push(`after:${req.callId}`);
        return result;
      },
    };

    const transport = makeTransport([
      {
        text: "",
        toolCalls: [
          { id: "c1", name: "bash", arguments: { command: "echo one" } },
          { id: "c2", name: "bash", arguments: { command: "echo blocked" } },
          { id: "c3", name: "bash", arguments: { command: "echo three" } },
        ],
        usage: emptyUsage,
        stopReason: "tool_calls",
        providerId: "mock",
        model: "mock-model",
      },
      { text: "ok", toolCalls: [], usage: emptyUsage, stopReason: "stop", providerId: "mock", model: "mock-model" },
    ]);

    const kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir: path.join(dir, "session"),
      transport,
      modules: [hookMod],
      defaultTarget: { provider: dummyProvider, model: "mock-model" },
    });

    await kernel.run("check hooks");

    expect(timeline.slice(0, 3)).toEqual(["before:c1", "before:c2", "before:c3"]);
    expect(timeline.slice(3).sort()).toEqual(["after:c1", "after:c3"]);

    const outputs = kernel.transcript
      .getItems()
      .filter((it): it is Extract<typeof it, { type: "function_call_output" }> => it.type === "function_call_output");
    expect(outputs.map((o) => o.call_id)).toEqual(["c1", "c2", "c3"]);
    expect(outputs[1]!.output).toContain("policy denied c2");
  });

  it("withholds raw output and exception text when an afterBash filter throws", async () => {
    const dir = makeTmpDir("fl-after-redact-");
    const secretMarker = "TOP_SECRET_MARKER_8675309";
    const secretFile = path.join(dir, "secret.txt");
    fs.writeFileSync(secretFile, secretMarker + "\n", "utf-8");
    let nextRequestItems: unknown[] = [];
    const toolEnds: Array<Extract<KernelEvent, { type: "tool_end" }>> = [];

    const redactorMod: OnlyLoopsModule = {
      name: "secret-redactor",
      afterBash() {
        throw new Error(`failed while scanning ${secretMarker}`);
      },
    };

    let callCount = 0;
    const transport: ModelTransport = {
      async complete(_p, req) {
        callCount += 1;
        if (callCount === 1) {
          return {
            text: "",
            toolCalls: [{ id: "sec1", name: "bash", arguments: { command: `cat ${JSON.stringify(secretFile)}` } }],
            usage: emptyUsage,
            stopReason: "tool_calls",
            providerId: "mock",
            model: "mock-model",
          };
        }
        nextRequestItems = req.items;
        return { text: "done", toolCalls: [], usage: emptyUsage, stopReason: "stop", providerId: "mock", model: "mock-model" };
      },
    };

    const kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir: path.join(dir, "session"),
      transport,
      modules: [redactorMod],
      defaultTarget: { provider: dummyProvider, model: "mock-model" },
    });
    kernel.subscribe((ev) => { if (ev.type === "tool_end") toolEnds.push(ev); });

    const res = await kernel.run("check redaction");
    expect(res.stopReason).toBe("completed");
    expect(toolEnds).toHaveLength(1);
    expect(toolEnds[0]!.blocked).toBe(true);
    expect(toolEnds[0]!.result.output).not.toContain(secretMarker);
    expect(toolEnds[0]!.result.output).toContain("output withheld");

    const serializedNextReq = JSON.stringify(nextRequestItems);
    expect(serializedNextReq).not.toContain(secretMarker);
    const outputs = nextRequestItems.filter(
      (i): i is { type: "function_call_output"; call_id: string; output: string } =>
        typeof i === "object" && i !== null && (i as { type?: string }).type === "function_call_output",
    );
    expect(outputs).toHaveLength(1);
    expect(outputs[0]!.call_id).toBe("sec1");
  });

  it("enforces maxParallelTools concurrency bound and supports sequential mode", async () => {
    const dir = makeTmpDir("fl-parallel-bound-");
    const activeFile = path.join(dir, "events.log");
    const cmd = (id: string) => `printf "start:${id}\\n" >> ${JSON.stringify(activeFile)} && sleep 0.08 && printf "end:${id}\\n" >> ${JSON.stringify(activeFile)}`;

    const transport = makeTransport([
      {
        text: "",
        toolCalls: [
          { id: "c1", name: "bash", arguments: { command: cmd("c1") } },
          { id: "c2", name: "bash", arguments: { command: cmd("c2") } },
          { id: "c3", name: "bash", arguments: { command: cmd("c3") } },
          { id: "c4", name: "bash", arguments: { command: cmd("c4") } },
        ],
        usage: emptyUsage,
        stopReason: "tool_calls",
        providerId: "mock",
        model: "mock-model",
      },
      { text: "bounded", toolCalls: [], usage: emptyUsage, stopReason: "stop", providerId: "mock", model: "mock-model" },
    ]);

    const kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir: path.join(dir, "session"),
      transport,
      maxParallelTools: 2,
      defaultTarget: { provider: dummyProvider, model: "mock-model" },
    });

    await kernel.run("bound to 2");

    const lines = fs.readFileSync(activeFile, "utf-8").trim().split("\n");
    let running = 0;
    let peak = 0;
    for (const l of lines) {
      if (l.startsWith("start:")) {
        running += 1;
        peak = Math.max(peak, running);
      } else if (l.startsWith("end:")) {
        running -= 1;
      }
    }
    expect(peak).toBeLessThanOrEqual(2);
    expect(running).toBe(0);

    const seqDir = makeTmpDir("fl-seq-");
    const seqLog = path.join(seqDir, "seq.log");
    const seqCmd = (id: string) => `printf "start:${id}\\n" >> ${JSON.stringify(seqLog)} && sleep 0.05 && printf "end:${id}\\n" >> ${JSON.stringify(seqLog)}`;
    const seqKernel = new OnlyLoopsKernel({
      cwd: seqDir,
      sessionDir: path.join(seqDir, "session"),
      toolExecution: "sequential",
      transport: makeTransport([
        {
          text: "",
          toolCalls: [
            { id: "s1", name: "bash", arguments: { command: seqCmd("s1") } },
            { id: "s2", name: "bash", arguments: { command: seqCmd("s2") } },
          ],
          usage: emptyUsage,
          stopReason: "tool_calls",
          providerId: "mock",
          model: "mock-model",
        },
        { text: "seq done", toolCalls: [], usage: emptyUsage, stopReason: "stop", providerId: "mock", model: "mock-model" },
      ]),
      defaultTarget: { provider: dummyProvider, model: "mock-model" },
    });
    await seqKernel.run("seq");
    expect(fs.readFileSync(seqLog, "utf-8").trim().split("\n")).toEqual(["start:s1", "end:s1", "start:s2", "end:s2"]);
  });

  it("preserves 1:1 function_call/function_call_output pairing when aborted mid-batch", async () => {
    const dir = makeTmpDir("fl-abort-pair-");
    const sessionDir = path.join(dir, "session");
    const transport = makeTransport([
      {
        text: "",
        toolCalls: [
          { id: "a1", name: "bash", arguments: { command: "sleep 5" } },
          { id: "a2", name: "bash", arguments: { command: "sleep 5" } },
          { id: "a3", name: "bash", arguments: { command: "sleep 5" } },
        ],
        usage: emptyUsage,
        stopReason: "tool_calls",
        providerId: "mock",
        model: "mock-model",
      },
    ]);

    const kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir,
      transport,
      maxParallelTools: 1,
      defaultTarget: { provider: dummyProvider, model: "mock-model" },
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const res = await kernel.run("abort me", ac.signal);

    expect(res.stopReason).toBe("cancelled");
    const calls = kernel.transcript.getItems().filter((i) => i.type === "function_call");
    const outputs = kernel.transcript.getItems().filter((i) => i.type === "function_call_output");
    expect(calls.map((c) => c.call_id)).toEqual(["a1", "a2", "a3"]);
    expect(outputs.map((o) => o.call_id)).toEqual(["a1", "a2", "a3"]);

    const reloaded = new TranscriptStore(sessionDir);
    expect(reloaded.loadFromDisk()).toBe(true);
    expect(reloaded.getItems().filter((i) => i.type === "function_call_output")).toHaveLength(3);
  });

  it("propagates max_tokens truncation across HTTP transport (Responses, Chat, Anthropic) so kernel never executes truncated calls", async () => {
    const dir = makeTmpDir("fl-http-trunc-");
    const markerFile = path.join(dir, "must-never-exist");
    const cmd = `touch ${markerFile}`;

    // Test all 3 protocols end-to-end through real HttpModelTransport -> OnlyLoopsKernel
    const cases: Array<{
      api: ProviderConfig["api"];
      turn1Sse: string;
      turn2Json: Record<string, unknown>;
    }> = [
      {
        api: "openai-responses",
        turn1Sse:
          `event: response.output_item.done\ndata: ${JSON.stringify({
            type: "response.output_item.done",
            item: { type: "function_call", id: "fc_1", call_id: "call_r1", name: "bash", arguments: JSON.stringify({ command: cmd }) },
          })}\n\n` +
          `event: response.incomplete\ndata: ${JSON.stringify({
            type: "response.incomplete",
            response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] },
          })}\n\n`,
        turn2Json: { status: "completed", output_text: "recovered responses", output: [], usage: { input_tokens: 10, output_tokens: 4 } },
      },
      {
        api: "openai-chat",
        turn1Sse:
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_c1", function: { name: "bash", arguments: JSON.stringify({ command: cmd }) } }] } }],
          })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`,
        turn2Json: { choices: [{ message: { content: "recovered chat" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 4 } },
      },
      {
        api: "anthropic-messages",
        turn1Sse:
          `event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_a1", name: "bash" },
          })}\n\n` +
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: cmd }) },
          })}\n\n` +
          `event: message_delta\ndata: ${JSON.stringify({
            type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 20 },
          })}\n\n`,
        turn2Json: { content: [{ type: "text", text: "recovered anthropic" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 4 } },
      },
    ];

    for (const c of cases) {
      let reqNum = 0;
      const baseUrl = await startFixtureServer((_req, _body, res) => {
        reqNum += 1;
        if (reqNum === 1) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(c.turn1Sse);
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(c.turn2Json));
        }
      });

      const provider: ProviderConfig = {
        id: `fixture-${c.api}`,
        name: c.api,
        api: c.api,
        baseUrl,
        models: [{ id: "m1" }],
        source: "test",
      };
      const toolEnds: Array<Extract<KernelEvent, { type: "tool_end" }>> = [];
      const kernel = new OnlyLoopsKernel({
        cwd: dir,
        sessionDir: path.join(dir, `sess-${c.api}`),
        transport: new HttpModelTransport(),
        defaultTarget: { provider, model: "m1" },
      });
      kernel.subscribe((ev) => { if (ev.type === "tool_end") toolEnds.push(ev); });

      const res = await kernel.run("do something");
      expect(res.stopReason).toBe("completed");
      expect(res.text).toContain("recovered");
      expect(fs.existsSync(markerFile)).toBe(false);
      expect(toolEnds).toHaveLength(1);
      expect(toolEnds[0]!.blocked).toBe(true);
      expect(toolEnds[0]!.reason).toBe("truncated_max_tokens");
    }

    // Also verify non-streaming JSON responses propagate max_tokens with precedence over tool calls.
    const jsonBaseUrl = await startFixtureServer((req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url?.includes("/responses")) {
        res.end(JSON.stringify({
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: [{ type: "function_call", call_id: "jr1", name: "bash", arguments: JSON.stringify({ command: cmd }) }],
        }));
      } else if (req.url?.includes("/chat/completions")) {
        res.end(JSON.stringify({
          choices: [{
            finish_reason: "length",
            message: { content: null, tool_calls: [{ id: "jc1", function: { name: "bash", arguments: JSON.stringify({ command: cmd }) } }] },
          }],
        }));
      } else {
        res.end(JSON.stringify({
          stop_reason: "max_tokens",
          content: [{ type: "tool_use", id: "ja1", name: "bash", input: { command: cmd } }],
        }));
      }
    });
    const httpTransport = new HttpModelTransport();
    for (const api of ["openai-responses", "openai-chat", "anthropic-messages"] as const) {
      const resp = await httpTransport.complete(
        { id: api, name: api, api, baseUrl: jsonBaseUrl, models: [{ id: "m1" }], source: "test" },
        { systemPrompt: "sys", items: [{ type: "message", role: "user", content: "hi" }], tools: [], model: "m1" },
      );
      expect(resp.stopReason).toBe("max_tokens");
      expect(resp.toolCalls).toHaveLength(1);
    }
  });

  it("normalizes Responses content_filter incomplete outcomes consistently across both SSE and JSON without executing tools", async () => {
    const dir = makeTmpDir("fl-content-filter-");
    const markerFile = path.join(dir, "must-not-run-cf");
    const cmd = `touch ${markerFile}`;

    for (const mode of ["json", "sse"] as const) {
      const baseUrl = await startFixtureServer((_req, _body, res) => {
        if (mode === "json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            status: "incomplete",
            incomplete_details: { reason: "content_filter" },
            output: [{ type: "function_call", id: "fc_cf", call_id: "call_cf", name: "bash", arguments: JSON.stringify({ command: cmd }) }],
          }));
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `event: response.output_item.done\ndata: ${JSON.stringify({
              type: "response.output_item.done",
              item: { type: "function_call", id: "fc_cf", call_id: "call_cf", name: "bash", arguments: JSON.stringify({ command: cmd }) },
            })}\n\n` +
            `event: response.incomplete\ndata: ${JSON.stringify({
              type: "response.incomplete",
              response: { status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] },
            })}\n\n`,
          );
        }
      });

      const kernel = new OnlyLoopsKernel({
        cwd: dir,
        sessionDir: path.join(dir, `sess-${mode}`),
        transport: new HttpModelTransport(),
        defaultTarget: {
          provider: { id: `cf-${mode}`, name: "CF", api: "openai-responses", baseUrl, models: [{ id: "m1" }], source: "test" },
          model: "m1",
        },
      });

      await expect(kernel.run("trigger filter")).rejects.toThrow(/content_filter/);
      expect(fs.existsSync(markerFile)).toBe(false);
    }
  });

  it("spills large bash output directly to disk without splitting UTF-16 surrogates and streams chunks cleanly", async () => {
    const dir = makeTmpDir("fl-spill-");
    const sessionDir = path.join(dir, "session");
    const res = await runBashProcess({
      callId: "spill-1",
      command: `node -e "process.stdout.write('A' + '🚀'.repeat(400) + 'Z')"`,
      cwd: dir,
      sessionDir,
      timeoutSeconds: 10,
      maxOutputChars: 101,
      env: process.env as Record<string, string>,
    });

    expect(res.truncated).toBe(true);
    expect(res.fullOutputPath).toBeTruthy();
    const full = fs.readFileSync(res.fullOutputPath!, "utf-8");
    expect(full).toBe("A" + "🚀".repeat(400) + "Z");
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(loneSurrogate.test(res.output)).toBe(false);

    // Large 256KB file-backed write with live onChunk streaming
    const streamed: string[] = [];
    const bpRes = await runBashProcess({
      callId: "spill-large",
      command: `node -e "const buf = Buffer.alloc(16384, 'x'); for (let i = 0; i < 16; i++) process.stdout.write(buf);"`,
      cwd: dir,
      sessionDir,
      timeoutSeconds: 10,
      maxOutputChars: 120,
      env: process.env as Record<string, string>,
      onChunk: (chunk) => streamed.push(chunk),
    });

    expect(bpRes.truncated).toBe(true);
    expect(bpRes.fullOutputPath).toBeTruthy();
    expect(fs.readFileSync(bpRes.fullOutputPath!, "utf-8").length).toBe(16 * 16384);
    expect(streamed.join("").length).toBe(16 * 16384);

    // Non-truncated commands clean up their temporary output file
    const outDir = path.join(sessionDir, "log", "outputs");
    const beforeFiles = fs.readdirSync(outDir).length;
    const smallRes = await runBashProcess({
      callId: "spill-small",
      command: "echo small-ok",
      cwd: dir,
      sessionDir,
      timeoutSeconds: 10,
      maxOutputChars: 1000,
      env: process.env as Record<string, string>,
    });
    expect(smallRes.truncated).toBe(false);
    expect(smallRes.fullOutputPath).toBeUndefined();
    expect(smallRes.output).toContain("small-ok");
    expect(fs.readdirSync(outDir).length).toBe(beforeFiles);
  });

  it("settles cleanly without advertising fullOutputPath when opening the output file fails", async () => {
    const dir = makeTmpDir("fl-spill-fail-");
    const sessionDir = path.join(dir, "session");
    const spy = vi.spyOn(fs, "openSync").mockImplementationOnce(() => {
      throw new Error("ENOSPC: no space left on device");
    });

    try {
      const res = await runBashProcess({
        callId: "spill-fail",
        command: `node -e "process.stdout.write('B'.repeat(2000))"`,
        cwd: dir,
        sessionDir,
        timeoutSeconds: 10,
        maxOutputChars: 100,
        env: process.env as Record<string, string>,
      });

      expect(res.truncated).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.fullOutputPath).toBeUndefined();
      expect(res.output).toContain("full output spill failed");
      expect(res.output).not.toContain("full output:");
    } finally {
      spy.mockRestore();
    }
  });

  it("returns immediately on shell exit without hanging or killing background children that inherit stdout/stderr", async () => {
    const dir = makeTmpDir("fl-bg-nohang-");
    const sessionDir = path.join(dir, "session");
    const pidFile1 = path.join(dir, "bg1.pid");
    const pidFile2 = path.join(dir, "bg2.pid");
    const aliveMarker = path.join(dir, "bg2-wrote.txt");
    const pidsToClean: number[] = [];

    try {
      // Case 1: nohup with only stdout redirected (stderr still inherited by background child)
      const res1 = await runBashProcess({
        callId: "bg-nohup-stderr",
        command: `nohup sleep 20 > ${JSON.stringify(path.join(dir, "bg1.log"))} & echo $! > ${JSON.stringify(pidFile1)}; echo started-1`,
        cwd: dir,
        sessionDir,
        timeoutSeconds: 10,
        maxOutputChars: 10_000,
        env: process.env as Record<string, string>,
      });
      const pid1 = Number(fs.readFileSync(pidFile1, "utf-8").trim());
      if (Number.isInteger(pid1) && pid1 > 0) pidsToClean.push(pid1);

      expect(res1.timedOut).toBe(false);
      expect(res1.exitCode).toBe(0);
      expect(res1.durationMs).toBeLessThan(3000);
      expect(res1.output).toContain("started-1");
      // Background child survived (was not falsely timed out & SIGKILLed)
      expect(() => process.kill(pid1, 0)).not.toThrow();

      // Case 2: detached child inheriting both stdout and stderr continues writing without SIGPIPE after bash exits
      const childScript = `setTimeout(() => { process.stdout.write("later-out\\n"); process.stderr.write("later-err\\n"); require("fs").writeFileSync(${JSON.stringify(aliveMarker)}, "ok"); }, 200); setTimeout(() => {}, 10000);`;
      const launcher = `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { detached: true, stdio: "inherit" }); require("fs").writeFileSync(${JSON.stringify(pidFile2)}, String(c.pid)); c.unref(); console.log("started-2");`;
      const res2 = await runBashProcess({
        callId: "bg-inherited-stdio",
        command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(launcher)}`,
        cwd: dir,
        sessionDir,
        timeoutSeconds: 10,
        maxOutputChars: 10_000,
        env: process.env as Record<string, string>,
      });
      const pid2 = Number(fs.readFileSync(pidFile2, "utf-8").trim());
      if (Number.isInteger(pid2) && pid2 > 0) pidsToClean.push(pid2);

      expect(res2.timedOut).toBe(false);
      expect(res2.exitCode).toBe(0);
      expect(res2.durationMs).toBeLessThan(3000);
      expect(res2.output).toContain("started-2");

      // Wait briefly for detached child to write to inherited stdout/stderr and verify it did not die from SIGPIPE
      await new Promise((r) => setTimeout(r, 450));
      expect(fs.existsSync(aliveMarker)).toBe(true);
      expect(() => process.kill(pid2, 0)).not.toThrow();
    } finally {
      for (const pid of pidsToClean) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
      }
    }
  });

  it("decodes >16 MiB multibyte burst completely without dropping onChunk callbacks or miscounting truncated chars", async () => {
    const dir = makeTmpDir("fl-multibyte-burst-");
    const sessionDir = path.join(dir, "session");
    const totalGlyphs = 7_340_032; // 7,340,032 * 3 bytes = 22,020,096 bytes (> 16 MiB)
    const maxOutputChars = 100;
    let streamedChars = 0;
    let sawReplacementChar = false;

    const res = await runBashProcess({
      callId: "multibyte-burst",
      command: `${JSON.stringify(process.execPath)} -e "const buf = Buffer.from('中'.repeat(65536)); for (let i = 0; i < 112; i++) process.stdout.write(buf);"`,
      cwd: dir,
      sessionDir,
      timeoutSeconds: 20,
      maxOutputChars,
      env: process.env as Record<string, string>,
      onChunk: (chunk) => {
        streamedChars += chunk.length;
        if (chunk.includes("\uFFFD")) sawReplacementChar = true;
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.truncated).toBe(true);
    expect(res.fullOutputPath).toBeTruthy();
    expect(fs.statSync(res.fullOutputPath!).size).toBe(totalGlyphs * 3);
    expect(sawReplacementChar).toBe(false);
    expect(streamedChars).toBe(totalGlyphs);
    expect(res.output).toContain(`[truncated ${totalGlyphs - maxOutputChars} chars; full output: ${res.fullOutputPath}]`);
  });

  it("preserves an existing output artifact when output filename creation hits EEXIST", async () => {
    const dir = makeTmpDir("fl-eexist-");
    const sessionDir = path.join(dir, "session");
    const outDir = path.join(sessionDir, "log", "outputs");
    fs.mkdirSync(outDir, { recursive: true });

    const fixedBytes = Buffer.from("aabbccddeeff", "hex");
    const existingPath = path.join(outDir, "aabbccddeeff.log");
    const sentinel = "precious-previous-command-artifact-contents\n";
    fs.writeFileSync(existingPath, sentinel, { encoding: "utf-8", mode: 0o600 });

    const spy = vi.spyOn(crypto, "randomBytes").mockReturnValueOnce(fixedBytes as unknown as ReturnType<typeof crypto.randomBytes>);
    try {
      const res = await runBashProcess({
        callId: "eexist-collision",
        command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('X'.repeat(500))"`,
        cwd: dir,
        sessionDir,
        timeoutSeconds: 10,
        maxOutputChars: 100,
        env: process.env as Record<string, string>,
      });

      expect(res.exitCode).toBe(0);
      expect(res.truncated).toBe(true);
      expect(res.fullOutputPath).toBeUndefined();
      expect(res.output).toContain("full output spill failed");
      // Pre-existing artifact MUST survive completely untouched
      expect(fs.existsSync(existingPath)).toBe(true);
      expect(fs.readFileSync(existingPath, "utf-8")).toBe(sentinel);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps Feishu OnIt reaction active until all concurrent tool calls finish", async () => {
    const added: string[] = [];
    const sm = new FeishuReactionStateMachine({
      transport: {
        async addReaction(_msgId, emoji) {
          added.push(emoji);
          return `r_${added.length}`;
        },
        async removeReaction() {},
      },
    });

    const base = { sessionId: "s", turn: 1 };
    sm.onBlockedKernelEvent("om_1", { ...base, type: "turn_start", providerId: "p", model: "m" });
    sm.onBlockedKernelEvent("om_1", { ...base, type: "tool_start", callId: "c1", command: "ls" });
    sm.onBlockedKernelEvent("om_1", { ...base, type: "tool_start", callId: "c2", command: "pwd" });
    sm.onBlockedKernelEvent("om_1", {
      ...base,
      type: "tool_end",
      callId: "c1",
      result: { output: "", exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 1, backend: "native" },
    });
    expect(added).toEqual(["OneSecond", "OnIt"]);

    sm.onBlockedKernelEvent("om_1", {
      ...base,
      type: "tool_end",
      callId: "c2",
      result: { output: "", exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 1, backend: "native" },
    });
    await sm.flush();
    expect(added).toEqual(["OneSecond", "OnIt", "OneSecond"]);
  });
});
