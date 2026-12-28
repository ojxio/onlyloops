import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMeterXRayModule,
  estimateCostUsd,
  OnlyLoopsKernel,
  HttpModelTransport,
  isContextOverflowError,
  parseOverflowByteLimit,
  SessionMeter,
  trimTranscriptForOverflowRecovery,
  type ModelTransport,
  type ModelTurnRequest,
  type ModelTurnResponse,
  type ProviderConfig,
  type TranscriptItem,
} from "../src/index.js";

const OPENAI_PROVIDER: ProviderConfig = {
  id: "test:gateway1",
  name: "Test Gateway 1",
  source: "onlyloops",
  api: "openai-responses",
  baseUrl: "http://127.0.0.1:9999/v1",
  apiKey: "sk-test-key",
  authMode: "api_key",
  headers: { Authorization: "Bearer stale-duplicate", "X-Trace": "1" },
  models: [{ id: "demo/gpt-5" }],
  defaultModel: "demo/gpt-5",
  priority: 95,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("http-transport & meter-xray accounting", () => {
  it("normalizes OpenAI Responses usage without double-counting cached tokens and sends reasoning + prompt_cache_key", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    let capturedHeaders: Record<string, string> | undefined;

    const ssePayload = [
      'data: {"type":"response.output_text.delta","delta":"OK"}\n\n',
      'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"output_text","text":"OK"}]}],"usage":{"input_tokens":5864,"input_tokens_details":{"cached_tokens":5632},"output_tokens":40,"total_tokens":5904}}}\n\n',
    ].join("");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(ssePayload));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }),
    );

    const transport = new HttpModelTransport();
    const res = await transport.complete(OPENAI_PROVIDER, {
      systemPrompt: "sys",
      items: [{ type: "message", role: "user", content: "hi" }],
      tools: [],
      model: "demo/gpt-5",
      reasoningEffort: "medium",
      promptCacheKey: "sess_abc123",
    });

    expect(capturedBody?.reasoning).toEqual({ effort: "medium" });
    expect(capturedBody?.prompt_cache_key).toBe("sess_abc123");
    expect(capturedBody?.include).toEqual(["reasoning.encrypted_content"]);
    // No duplicate Authorization / authorization headers
    const authKeys = Object.keys(capturedHeaders ?? {}).filter((k) => k.toLowerCase() === "authorization");
    expect(authKeys).toHaveLength(1);
    expect(capturedHeaders?.[authKeys[0]!]).toBe("Bearer sk-test-key");
    expect(capturedHeaders?.["X-Trace"]).toBe("1");

    // 5864 total input - 5632 cached = 232 uncached
    expect(res.usage).toEqual({
      inputTokens: 232,
      cachedInputTokens: 5632,
      cacheWriteTokens: 0,
      outputTokens: 40,
      totalTokens: 5904,
    });

    const meter = new SessionMeter(272_000);
    meter.recordTurn({ inputTokens: 5600, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20 }, "demo/gpt-5", 0);
    const snap = meter.recordTurn(res.usage, "demo/gpt-5", 0);

    expect(snap.contextTokens).toBe(5904);
    expect(snap.contextWindow).toBe(272_000);
    expect(snap.cacheHitRate).toBeCloseTo(5632 / (5600 + 5864), 4);
    const line = meter.formatStatusLine();
    expect(line).toContain("ctx 5.9k/272.0k");
    expect(line).toContain("in 11.5k (cached 49%)");

    // Verify GPT-5 pricing ($2.50 input / $0.25 cached / $10 output per 1M)
    const turn2Cost = estimateCostUsd(res.usage, "demo/gpt-5");
    expect(turn2Cost).toBeCloseTo((232 * 2.5 + 5632 * 0.25 + 40 * 10) / 1_000_000, 6);
  });

  it("normalizes OpenAI Chat prompt_tokens minus cached_tokens", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "hi" } }],
            usage: {
              prompt_tokens: 1000,
              prompt_tokens_details: { cached_tokens: 750 },
              completion_tokens: 50,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const transport = new HttpModelTransport();
    const res = await transport.complete(
      { ...OPENAI_PROVIDER, api: "openai-chat" },
      {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "demo/gpt-5",
      },
    );
    expect(res.usage.inputTokens).toBe(250);
    expect(res.usage.cachedInputTokens).toBe(750);
    expect(res.usage.outputTokens).toBe(50);
  });

  it("forwards reasoningEffort & promptCacheKey through OnlyLoopsKernel and infers the Gemini context window", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-meter-"));
    const seenReqs: ModelTurnRequest[] = [];
    const transport: ModelTransport = {
      async complete(provider, req): Promise<ModelTurnResponse> {
        seenReqs.push(req);
        return {
          text: "done",
          toolCalls: [],
          usage: { inputTokens: 400, cachedInputTokens: 600, cacheWriteTokens: 0, outputTokens: 25 },
          stopReason: "stop",
          providerId: provider.id,
          model: req.model,
        };
      },
    };
    const meterMod = createMeterXRayModule({ sessionDir: dir });
    const kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir: dir,
      sessionId: "fl_test_1",
      transport,
      defaultTarget: { provider: OPENAI_PROVIDER, model: "demo/gemini-2.5-pro" },
      reasoningEffort: "high",
      promptCacheKey: "fl_test_1",
      modules: [meterMod],
    });

    await kernel.run("hello");
    expect(seenReqs[0]?.reasoningEffort).toBe("high");
    expect(seenReqs[0]?.promptCacheKey).toBe("fl_test_1");
    expect(meterMod.meter.snapshot().contextWindow).toBe(1_000_000);
    expect(meterMod.meter.snapshot().contextTokens).toBe(1025);
    expect(meterMod.meter.snapshot().totalCacheWriteTokens).toBe(0);
    expect(meterMod.meter.snapshot().cacheHitRate).toBeCloseTo(0.6, 4);
    const meterLogPath = path.join(dir, "log", "meter.jsonl");
    const rows = fs.readFileSync(meterLogPath, "utf-8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: "fl_test_1",
      model: "demo/gemini-2.5-pro",
      turn: 1,
      toolCalls: 0,
      usage: { inputTokens: 400, cachedInputTokens: 600, cacheWriteTokens: 0, outputTokens: 25 },
      totalInputTokens: 400,
      totalCachedInputTokens: 600,
      totalCacheWriteTokens: 0,
      totalOutputTokens: 25,
    });
    expect(rows[0].line).toContain("[meter] turn 1");
    expect(rows[0].line).not.toContain("cacheWrite");
  });

  it("exposes totalCacheWriteTokens in snapshots, status lines, and meter.jsonl", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-meter-cw-"));
    try {
      const meter = new SessionMeter(200_000);
      const snap = meter.recordTurn(
        { inputTokens: 1000, cachedInputTokens: 3000, cacheWriteTokens: 2000, outputTokens: 50 },
        "claude-sonnet-4-5",
        0,
      );
      expect(snap.totalCacheWriteTokens).toBe(2000);
      expect(snap.cacheHitRate).toBeCloseTo(0.5, 4);
      expect(meter.formatStatusLine()).toContain("in 6.0k (cached 50%, cacheWrite 2.0k)");

      const meterMod = createMeterXRayModule({ sessionDir: dir });
      let step = 0;
      const kernel = new OnlyLoopsKernel({
        cwd: dir,
        sessionDir: dir,
        sessionId: "fl_test_cw",
        transport: {
          async complete(provider, req) {
            step += 1;
            const first = step === 1;
            return {
              text: first ? "" : "final text",
              toolCalls: first ? [{ id: "tc_1", name: "bash", arguments: { command: "echo ok" } }] : [],
              usage: first
                ? { inputTokens: 500, cachedInputTokens: 0, cacheWriteTokens: 1500, outputTokens: 20 }
                : { inputTokens: 200, cachedInputTokens: 1500, cacheWriteTokens: 300, outputTokens: 40 },
              stopReason: first ? "tool_calls" : "stop",
              providerId: provider.id,
              model: req.model,
            };
          },
        },
        defaultTarget: { provider: OPENAI_PROVIDER, model: "claude-sonnet-4-5" },
        modules: [meterMod],
      });
      await kernel.run("check cacheWrite");
      const rows = fs.readFileSync(path.join(dir, "log", "meter.jsonl"), "utf-8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ turn: 1, toolCalls: 1, totalCacheWriteTokens: 1500 });
      expect(rows[0].line).toContain("cacheWrite 1.5k");
      expect(rows[1]).toMatchObject({
        turn: 2,
        toolCalls: 0,
        usage: { inputTokens: 200, cachedInputTokens: 1500, cacheWriteTokens: 300, outputTokens: 40 },
        totalCacheWriteTokens: 1800,
      });
      expect(rows[1].line).toContain("cacheWrite 1.8k");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requests and replays encrypted reasoning items across turns without item IDs while preserving prompt_cache_key", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-reasoning-"));
    const capturedBodies: Array<Record<string, unknown>> = [];
    let callNum = 0;

    const turn1Sse = [
      "data: " + JSON.stringify({
        type: "response.output_item.done",
        item: {
          type: "reasoning",
          id: "rs_conn1_abc",
          summary: [{ type: "summary_text", text: "Need to inspect directory" }],
          encrypted_content: "enc_turn1_blob",
        },
      }) + "\n\n",
      "data: " + JSON.stringify({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          id: "fc_1",
          call_id: "call_ls",
          name: "bash",
          arguments: JSON.stringify({ command: "echo hi_reason" }),
        },
      }) + "\n\n",
      "data: " + JSON.stringify({
        type: "response.completed",
        response: {
          output: [
            {
              type: "reasoning",
              id: "rs_conn1_abc",
              summary: [{ type: "summary_text", text: "Need to inspect directory" }],
              encrypted_content: "enc_turn1_blob",
            },
            {
              type: "function_call",
              id: "fc_1",
              call_id: "call_ls",
              name: "bash",
              arguments: JSON.stringify({ command: "echo hi_reason" }),
            },
          ],
          usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 0 }, output_tokens: 30 },
        },
      }) + "\n\n",
    ].join("");

    const turn2Sse = [
      "data: " + JSON.stringify({
        type: "response.output_item.done",
        item: {
          type: "reasoning",
          id: "rs_conn2_def",
          summary: [],
          encrypted_content: "enc_turn2_blob",
        },
      }) + "\n\n",
      "data: " + JSON.stringify({ type: "response.output_text.delta", delta: "all done" }) + "\n\n",
      "data: " + JSON.stringify({
        type: "response.completed",
        response: {
          usage: { input_tokens: 700, input_tokens_details: { cached_tokens: 480 }, output_tokens: 20 },
        },
      }) + "\n\n",
    ].join("");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        callNum += 1;
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        const payload = callNum === 1 ? turn1Sse : turn2Sse;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(payload));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }),
    );

    try {
      const kernel = new OnlyLoopsKernel({
        cwd: dir,
        sessionDir: dir,
        sessionId: "fl_reason_1",
        transport: new HttpModelTransport(),
        defaultTarget: { provider: OPENAI_PROVIDER, model: "demo/gpt-5" },
        reasoningEffort: "medium",
        promptCacheKey: "fl_reason_1",
      });

      const res = await kernel.run("check echo");
      expect(res.text).toBe("all done");
      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[0]?.include).toEqual(["reasoning.encrypted_content"]);
      expect(capturedBodies[1]?.include).toEqual(["reasoning.encrypted_content"]);
      expect(capturedBodies[1]?.prompt_cache_key).toBe("fl_reason_1");

      const turn2Input = capturedBodies[1]?.input as Array<Record<string, unknown>>;
      expect(turn2Input.map((i) => i.type)).toEqual(["message", "reasoning", "function_call", "function_call_output"]);
      expect(turn2Input[1]).toEqual({
        type: "reasoning",
        summary: [{ type: "summary_text", text: "Need to inspect directory" }],
        encrypted_content: "enc_turn1_blob",
      });
      expect("id" in (turn2Input[1] ?? {})).toBe(false);

      // Turn 2 reasoning item from output_item.done (when response.completed omits output) is also stored on disk
      const stored = JSON.parse(fs.readFileSync(path.join(dir, "transcript.json"), "utf-8")) as { items: Array<Record<string, unknown>> };
      const storedReasoning = stored.items.filter((i) => i.type === "reasoning");
      expect(storedReasoning).toHaveLength(2);
      expect(storedReasoning[1]).toEqual({
        type: "reasoning",
        summary: [],
        encrypted_content: "enc_turn2_blob",
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters unencrypted reasoning items, extracts non-streaming reasoning, and ignores reasoning on Chat/Anthropic failover", async () => {
    const capturedInputs: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedInputs.push({ url, body });
        if (url.endsWith("/responses")) {
          return new Response(
            JSON.stringify({
              output: [
                { type: "reasoning", id: "rs_nonstream", summary: [], encrypted_content: "enc_json_blob" },
                { type: "message", content: [{ type: "output_text", text: "json ok" }] },
              ],
              usage: { input_tokens: 100, output_tokens: 10 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith("/chat/completions")) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: "chat ok" } }], usage: { prompt_tokens: 50, completion_tokens: 5 } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ content: [{ type: "text", text: "anthropic ok" }], usage: { input_tokens: 50, output_tokens: 5 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const transport = new HttpModelTransport();
    const mixedItems = [
      { type: "message" as const, role: "user" as const, content: "hi" },
      { type: "reasoning" as const, summary: "no blob should be dropped" },
      { type: "reasoning" as const, summary: "legacy string summary", encrypted_content: "enc_keep" },
    ];

    const respJson = await transport.complete(OPENAI_PROVIDER, {
      systemPrompt: "sys",
      items: mixedItems,
      tools: [],
      model: "demo/gpt-5",
    });
    expect(respJson.text).toBe("json ok");
    expect(respJson.reasoningItems).toEqual([{ type: "reasoning", summary: [], encrypted_content: "enc_json_blob" }]);
    const sentResponsesInput = capturedInputs[0]?.body.input as Array<Record<string, unknown>>;
    expect(sentResponsesInput).toEqual([
      { type: "message", role: "user", content: "hi" },
      { type: "reasoning", summary: [{ type: "summary_text", text: "legacy string summary" }], encrypted_content: "enc_keep" },
    ]);

    await transport.complete({ ...OPENAI_PROVIDER, api: "openai-chat" }, {
      systemPrompt: "sys",
      items: mixedItems,
      tools: [],
      model: "demo/gpt-5",
    });
    expect((capturedInputs[1]?.body.messages as Array<Record<string, unknown>>).map((m) => m.role)).toEqual(["system", "user"]);

    await transport.complete({ ...OPENAI_PROVIDER, api: "anthropic-messages" }, {
      systemPrompt: "sys",
      items: mixedItems,
      tools: [],
      model: "claude-sonnet-4-5",
    });
    expect(capturedInputs[2]?.body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }]);
  });

  it("drops null reasoning content and non-string encrypted_content while preserving array content", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            output: [
              { type: "reasoning", id: "rs_null", summary: [], content: null, encrypted_content: "enc_null_content" },
              {
                type: "reasoning",
                id: "rs_arr",
                summary: [{ type: "summary_text", text: "sum" }],
                content: [{ type: "reasoning_text", text: "step 1" }],
                encrypted_content: "enc_arr_content",
              },
              { type: "message", content: [{ type: "output_text", text: "ok" }] },
            ],
            usage: { input_tokens: 40, output_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const transport = new HttpModelTransport();
    const first = await transport.complete(OPENAI_PROVIDER, {
      systemPrompt: "sys",
      items: [
        { type: "message", role: "user", content: "hi" },
        { type: "reasoning", summary: [], content: null, encrypted_content: "enc_from_disk" },
        { type: "reasoning", summary: [], encrypted_content: 123 as unknown as string },
      ],
      tools: [],
      model: "demo/gpt-5",
    });

    // Extracted reasoning items omit content when upstream returned content: null, and keep array content.
    expect(first.reasoningItems).toEqual([
      { type: "reasoning", summary: [], encrypted_content: "enc_null_content" },
      {
        type: "reasoning",
        summary: [{ type: "summary_text", text: "sum" }],
        content: [{ type: "reasoning_text", text: "step 1" }],
        encrypted_content: "enc_arr_content",
      },
    ]);
    expect("content" in (first.reasoningItems?.[0] ?? {})).toBe(false);

    // Outgoing input omits content: null and skips non-string encrypted_content.
    const firstSent = capturedBodies[0]?.input as Array<Record<string, unknown>>;
    expect(firstSent).toEqual([
      { type: "message", role: "user", content: "hi" },
      { type: "reasoning", summary: [], encrypted_content: "enc_from_disk" },
    ]);
    expect("content" in (firstSent[1] ?? {})).toBe(false);

    // Replay extracted items on the next turn and verify content: null stays absent while array content passes through.
    await transport.complete(OPENAI_PROVIDER, {
      systemPrompt: "sys",
      items: [
        { type: "message", role: "user", content: "hi" },
        ...(first.reasoningItems ?? []),
        { type: "message", role: "assistant", content: "ok" },
        { type: "message", role: "user", content: "next" },
      ],
      tools: [],
      model: "demo/gpt-5",
    });
    const secondSent = capturedBodies[1]?.input as Array<Record<string, unknown>>;
    expect(secondSent[1]).toEqual({ type: "reasoning", summary: [], encrypted_content: "enc_null_content" });
    expect("content" in (secondSent[1] ?? {})).toBe(false);
    expect(secondSent[2]).toEqual({
      type: "reasoning",
      summary: [{ type: "summary_text", text: "sum" }],
      content: [{ type: "reasoning_text", text: "step 1" }],
      encrypted_content: "enc_arr_content",
    });
  });

  it("separates the byte warning from context usage even with large inline images", () => {
    const meter = new SessionMeter(272_000);
    const usage = { inputTokens: 2600, cachedInputTokens: 54000, cacheWriteTokens: 0, outputTokens: 200 };
    meter.recordTurn(usage, "demo", 0, 272_000, { transcriptBytes: 1_272_400 });
    expect(meter.snapshot().contextTokens).toBe(56_800);
    expect(meter.buildContextHint()).toBeUndefined();
    meter.recordTurn(usage, "demo", 0, 272_000, { transcriptBytes: 2_800_000 });
    const line = meter.formatStatusLine({ transcriptPath: "/tmp/s/transcript.json" });
    expect(line).toContain("transcript 2.67MB");
    expect(line).toContain("cold-replay risk");
    expect(line).toContain("/tmp/s/transcript.json");
    expect(line).not.toContain("estimated context");
  });

  it("detects overflow errors, excludes 429/quota/image errors, and recovers across consecutive overflow retries without rolling back", async () => {
    expect(isContextOverflowError(new Error("HTTP 400: replay history exceeds 4 MiB limit (4194304 bytes)"))).toBe(true);
    expect(isContextOverflowError(new Error("HTTP 400: does not fit a new example session (524288 bytes)"))).toBe(true);
    expect(parseOverflowByteLimit(new Error("replay history exceeds 4 MiB limit"))).toBe(4 * 1024 * 1024);
    expect(parseOverflowByteLimit(new Error("payload 5.87 MB exceeds 4 MB limit"))).toBe(4 * 1024 * 1024);
    expect(parseOverflowByteLimit(new Error("replay 6.2 MiB exceeds 4 MiB limit"))).toBe(4 * 1024 * 1024);
    expect(parseOverflowByteLimit(new Error("does not fit a new example session (524288 bytes)"))).toBe(524_288);
    expect(isContextOverflowError(new Error("HTTP 401: invalid api key"))).toBe(false);
    expect(isContextOverflowError(new Error("HTTP 429: exceeds rate limit"))).toBe(false);
    expect(isContextOverflowError(Object.assign(new Error("context exceeds limit"), { status: 429 }))).toBe(false);
    expect(isContextOverflowError(new Error("HTTP 400: account exceeds monthly limit"))).toBe(false);
    expect(isContextOverflowError(new Error("HTTP 400: image exceeds 20 MB limit"))).toBe(false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-overflow-"));
    try {
      // Seed an oversized transcript with 12 paired reasoning + tool calls
      const seedItems: TranscriptItem[] = [];
      for (let i = 0; i < 12; i++) {
        seedItems.push({ type: "message", role: "user", content: `old task ${i}` });
        seedItems.push({ type: "reasoning", summary: `thinking ${i}`, encrypted_content: `enc_${i}` });
        seedItems.push({ type: "function_call", call_id: `call_${i}`, name: "bash", arguments: JSON.stringify({ command: `echo ${i}` }) });
        seedItems.push({ type: "function_call_output", call_id: `call_${i}`, output: `output_${i}_` + "x".repeat(4000) });
        seedItems.push({ type: "message", role: "assistant", content: `finished ${i}` });
      }
      const originalRaw = JSON.stringify({ items: seedItems }, null, 2) + "\n";
      fs.writeFileSync(path.join(dir, "transcript.json"), originalRaw, "utf-8");

      const seenCalls: TranscriptItem[][] = [];
      let attempt = 0;
      const transport: ModelTransport = {
        async complete(provider, req): Promise<ModelTurnResponse> {
          attempt += 1;
          seenCalls.push([...req.items]);
          if (attempt === 1) {
            throw new Error("HTTP 400: does not fit a new example session (4194304 bytes)");
          }
          if (attempt === 2) {
            throw new Error("HTTP 400: context_length_exceeded: maximum context length reached");
          }
          return {
            text: "recovered after 2 trims",
            toolCalls: [],
            usage: { inputTokens: 1000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20 },
            stopReason: "stop",
            providerId: provider.id,
            model: req.model,
          };
        },
      };

      const meterMod = createMeterXRayModule({
        sessionDir: dir,
        contextWindow: 12_000, // 1st trim -> 93% of window; 2nd trim -> 55% progressive shrink without rollback ping-pong
      });
      const kernel = new OnlyLoopsKernel({
        cwd: dir,
        sessionDir: dir,
        sessionId: "fl_overflow_1",
        transport,
        defaultTarget: { provider: OPENAI_PROVIDER, model: "demo/gpt-5" },
        modules: [meterMod],
      });

      const res = await kernel.run("latest urgent question");
      expect(res.text).toBe("recovered after 2 trims");
      expect(seenCalls).toHaveLength(3);
      // Strictly shrinking across consecutive overflow retries (no rollback back to attempt 0 size)
      expect(seenCalls[1]!.length).toBeLessThan(seenCalls[0]!.length);
      expect(seenCalls[2]!.length).toBeLessThan(seenCalls[1]!.length);

      // Recovery hint is injected, latest user prompt is preserved, and no orphan reasoning/call split
      const retryItems = seenCalls[2]!;
      expect(retryItems.some((it) => it.type === "message" && it.role === "developer" && String(it.content).includes("[onlyloops:overflow-recovery]"))).toBe(true);
      expect(retryItems.some((it) => it.type === "message" && it.role === "user" && it.content === "latest urgent question")).toBe(true);
      expect(retryItems.some((it) => it.type === "message" && it.role === "user" && it.content === "old task 0")).toBe(false);

      // Original full pre-trim backup is preserved across both recovery passes
      const stateFiles = fs.readdirSync(path.join(dir, ".state"));
      const backupFile = stateFiles.find((f) => f.startsWith("overflow-backup-turn-"));
      expect(backupFile).toBeDefined();
      const backupContent = fs.readFileSync(path.join(dir, ".state", backupFile!), "utf-8");
      expect(backupContent).toContain("old task 0");
      expect(backupContent).toContain("latest urgent question");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accounts for pretty-printed JSON size and hint overhead when trimming near the 4 MiB boundary", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-pretty-4mib-"));
    try {
      // Build a pretty-printed transcript just over 4 MiB (~4.13 MiB) with many items so minified size is much smaller.
      const items: TranscriptItem[] = [];
      for (let i = 0; i < 7200; i++) {
        items.push({ type: "message", role: "user", content: `item ${i} ` + "a".repeat(520) });
      }
      const transcriptPath = path.join(dir, "transcript.json");
      const raw = JSON.stringify({ items }, null, 2) + "\n";
      fs.writeFileSync(transcriptPath, raw, "utf-8");
      const bytesBefore = Buffer.byteLength(raw, "utf-8");
      expect(bytesBefore).toBeGreaterThan(4 * 1024 * 1024);

      const res = trimTranscriptForOverflowRecovery({
        transcriptPath,
        sessionDir: dir,
        turn: 1,
        error: new Error("HTTP 400: replay 4.13 MiB exceeds 4 MiB limit"),
        contextWindow: 2_000_000,
      });
      expect(res.trimmed).toBe(true);
      expect(res.droppedItems).toBeGreaterThan(0);
      expect(res.bytesAfter).toBeLessThanOrEqual(Math.floor(4 * 1024 * 1024 * 0.93));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends Anthropic adaptive thinking + effort, replays thinking/signature/redacted_thinking, sets multi-turn cache breakpoints, and uses model maxOutputTokens", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-anth-"));
    const capturedBodies: Array<Record<string, unknown>> = [];
    const capturedHeaders: Array<Record<string, string>> = [];
    let callNum = 0;

    const anthropicProvider: ProviderConfig = {
      id: "examplegw",
      name: "Example Anthropic",
      source: "onlyloops",
      api: "anthropic-messages",
      baseUrl: "http://127.0.0.1:9998",
      apiKey: "sk-anth",
      authMode: "api_key",
      models: [{ id: "demo/claude-opus-4-6", contextWindow: 1_000_000, maxOutputTokens: 128_000, forceAdaptiveThinking: true }],
      defaultModel: "demo/claude-opus-4-6",
      priority: 90,
    };

    const turn1Sse = [
      "data: " + JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 500, cache_creation_input_tokens: 400, cache_read_input_tokens: 0 } } }) + "\n\n",
      "data: " + JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }) + "\n\n",
      "data: " + JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1: check pwd" } }) + "\n\n",
      "data: " + JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_part_1_" } }) + "\n\n",
      "data: " + JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "part_2" } }) + "\n\n",
      "data: " + JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "redacted_blob_xyz" } }) + "\n\n",
      "data: " + JSON.stringify({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "bash", input: {} } }) + "\n\n",
      "data: " + JSON.stringify({ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: "echo anth_ok" }) } }) + "\n\n",
      "data: " + JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 60 } }) + "\n\n",
    ].join("");

    const turn2Sse = [
      "data: " + JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 50, cache_creation_input_tokens: 100, cache_read_input_tokens: 900 } } }) + "\n\n",
      "data: " + JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) + "\n\n",
      "data: " + JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "All done" } }) + "\n\n",
      "data: " + JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } }) + "\n\n",
    ].join("");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        callNum += 1;
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        capturedHeaders.push((init?.headers ?? {}) as Record<string, string>);
        const payload = callNum === 1 ? turn1Sse : turn2Sse;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(payload));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }),
    );

    const meterMod = createMeterXRayModule({ sessionDir: dir });
    const kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir: dir,
      sessionId: "fl_anth_1",
      transport: new HttpModelTransport({ maxRetries: 0 }),
      defaultTarget: { provider: anthropicProvider, model: "demo/claude-opus-4-6" },
      reasoningEffort: "high",
      modules: [meterMod],
    });

    const result = await kernel.run("Run echo anth_ok");
    expect(result.text).toBe("All done");
    expect(capturedBodies).toHaveLength(2);
    expect(meterMod.meter.snapshot().contextWindow).toBe(1_000_000);

    // Turn 1 request checks: adaptive thinking, effort, 128k max_tokens, system+tools+messages cache breakpoints
    const req1 = capturedBodies[0]!;
    expect(req1.max_tokens).toBe(128_000);
    expect(req1.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(req1.output_config).toEqual({ effort: "high" });
    expect(capturedHeaders[0]?.["anthropic-beta"]).toBeUndefined();
    const tools1 = req1.tools as Array<Record<string, unknown>>;
    expect(tools1[tools1.length - 1]?.cache_control).toEqual({ type: "ephemeral" });
    const msgs1 = req1.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(msgs1[msgs1.length - 1]!.content[msgs1[msgs1.length - 1]!.content.length - 1]?.cache_control).toEqual({ type: "ephemeral" });

    // Turn 2 request checks: assistant message replays thinking+signature and redacted_thinking BEFORE tool_use, and tail tool_result has cache_control
    const req2 = capturedBodies[1]!;
    const msgs2 = req2.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const asstMsg = msgs2.find((m) => m.role === "assistant")!;
    expect(asstMsg.content[0]).toEqual({ type: "thinking", thinking: "Step 1: check pwd", signature: "sig_part_1_part_2" });
    expect(asstMsg.content[1]).toEqual({ type: "redacted_thinking", data: "redacted_blob_xyz" });
    expect(asstMsg.content[2]).toMatchObject({ type: "tool_use", id: "toolu_1", name: "bash" });
    const lastUserMsg = msgs2[msgs2.length - 1]!;
    expect(lastUserMsg.role).toBe("user");
    expect(lastUserMsg.content[lastUserMsg.content.length - 1]?.cache_control).toEqual({ type: "ephemeral" });

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("uses legacy budget_tokens + interleaved beta on Claude 4.5, handles max_tokens stopReason, and retries transient 529", async () => {
    let attempts = 0;
    let capturedBody: Record<string, unknown> | undefined;
    let capturedHeaders: Record<string, string> | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        attempts += 1;
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: { type: "overloaded_error" } }), { status: 529 });
        }
        const sse = [
          "data: " + JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 100 } } }) + "\n\n",
          "data: " + JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) + "\n\n",
          "data: " + JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial..." } }) + "\n\n",
          "data: " + JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_cut", name: "bash", input: {} } }) + "\n\n",
          "data: " + JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"command\":\"echo trun" } }) + "\n\n",
          "data: " + JSON.stringify({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 8192 } }) + "\n\n",
        ].join("");
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(new TextEncoder().encode(sse)); c.close(); },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );

    const transport = new HttpModelTransport({ maxRetries: 2, retryBaseDelayMs: 10 });
    const res = await transport.complete(
      {
        id: "anth-legacy",
        name: "Anthropic Legacy",
        source: "env",
        api: "anthropic-messages",
        baseUrl: "http://127.0.0.1:9997",
        apiKey: "sk-anth",
        authMode: "api_key",
        models: [{ id: "claude-sonnet-4-5" }],
        priority: 80,
      },
      {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "claude-sonnet-4-5",
        reasoningEffort: "high",
      },
    );

    expect(attempts).toBe(2);
    expect(capturedBody?.thinking).toEqual({ type: "enabled", budget_tokens: 16384 });
    expect(capturedBody?.output_config).toBeUndefined();
    expect(capturedHeaders?.["anthropic-beta"]).toBe("interleaved-thinking-2025-05-14");
    expect(res.stopReason).toBe("max_tokens");
    // Truncated invalid JSON tool_use must be ignored rather than executed as empty command
    expect(res.toolCalls).toEqual([]);
  });

  it("honors caller and model max_tokens ceilings for legacy thinking and small non-thinking requests", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 2 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const transport = new HttpModelTransport({ maxRetries: 0 });
    const legacyProvider: ProviderConfig = {
      id: "anth-cap",
      name: "Anthropic Cap",
      source: "env",
      api: "anthropic-messages",
      baseUrl: "http://127.0.0.1:9996",
      apiKey: "sk-anth",
      authMode: "api_key",
      models: [{ id: "claude-sonnet-4-5", maxOutputTokens: 8192 }],
      priority: 80,
    };

    // 1. Small explicit caller maxOutputTokens with thinking disabled is preserved verbatim (no 1024 floor)
    await transport.complete(legacyProvider, {
      systemPrompt: "sys",
      items: [{ type: "message", role: "user", content: "hi" }],
      tools: [],
      model: "claude-sonnet-4-5",
      maxOutputTokens: 256,
    });
    expect(capturedBodies[0]?.max_tokens).toBe(256);
    expect(capturedBodies[0]?.thinking).toBeUndefined();

    // 2. Legacy high effort fits thinking budget inside 8192 ceiling instead of raising max_tokens to 20480
    await transport.complete(legacyProvider, {
      systemPrompt: "sys",
      items: [{ type: "message", role: "user", content: "hi" }],
      tools: [],
      model: "claude-sonnet-4-5",
      reasoningEffort: "high",
    });
    expect(capturedBodies[1]?.max_tokens).toBe(8192);
    expect(capturedBodies[1]?.thinking).toEqual({ type: "enabled", budget_tokens: 6144 });

    // 2b. Caller maxOutputTokens (32000) above known model ceiling (8192) clamps to model ceiling (8192)
    await transport.complete(legacyProvider, {
      systemPrompt: "sys",
      items: [{ type: "message", role: "user", content: "hi" }],
      tools: [],
      model: "claude-sonnet-4-5",
      maxOutputTokens: 32_000,
      reasoningEffort: "high",
    });
    expect(capturedBodies[2]?.max_tokens).toBe(8192);
    expect(capturedBodies[2]?.thinking).toEqual({ type: "enabled", budget_tokens: 6144 });

        // 2c. ID-only claude-3-5-haiku-20241022 (and unknown ID-only models) with no caller cap preserve the 8192 fallback
    await transport.complete(
      {
        ...legacyProvider,
        models: [{ id: "claude-3-5-haiku-20241022" }, { id: "claude-custom-unknown" }],
      },
      {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "claude-3-5-haiku-20241022",
      },
    );
    expect(capturedBodies[3]?.max_tokens).toBe(8192);
    expect(capturedBodies[3]?.thinking).toBeUndefined();

    await transport.complete(
      {
        ...legacyProvider,
        models: [{ id: "claude-custom-unknown" }],
      },
      {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "claude-custom-unknown",
      },
    );
    expect(capturedBodies[4]?.max_tokens).toBe(8192);

        // 3. Explicit caller ceiling too small to fit Anthropic minimum 1024 thinking budget fails cleanly
    await expect(
      transport.complete(legacyProvider, {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "claude-sonnet-4-5",
        maxOutputTokens: 1024,
        reasoningEffort: "low",
      }),
    ).rejects.toThrow(/max_tokens > 1024/);
  });

  it("drops empty bash tool_use blocks on max_tokens in both streaming SSE and non-streaming JSON", async () => {
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call += 1;
        if (call === 1) {
          // Streaming SSE hitting max_tokens right after content_block_start with no input_json_delta
          const sse = [
            "data: " + JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } }) + "\n\n",
            "data: " + JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_empty_sse", name: "bash", input: {} } }) + "\n\n",
            "data: " + JSON.stringify({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 100 } }) + "\n\n",
          ].join("");
          return new Response(
            new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(sse)); c.close(); } }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        // Non-streaming JSON response truncated at max_tokens with empty input
        return new Response(
          JSON.stringify({
            stop_reason: "max_tokens",
            content: [{ type: "tool_use", id: "toolu_empty_json", name: "bash", input: {} }],
            usage: { input_tokens: 10, output_tokens: 100 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const transport = new HttpModelTransport({ maxRetries: 0 });
    const provider: ProviderConfig = {
      id: "anth-trunc",
      name: "Anthropic Trunc",
      source: "env",
      api: "anthropic-messages",
      baseUrl: "http://127.0.0.1:9995",
      apiKey: "sk-anth",
      authMode: "api_key",
      models: [{ id: "demo/claude-opus-4-6" }],
      priority: 80,
    };

    const r1 = await transport.complete(provider, {
      systemPrompt: "sys",
      items: [{ type: "message", role: "user", content: "hi" }],
      tools: [],
      model: "demo/claude-opus-4-6",
    });
    expect(r1.stopReason).toBe("max_tokens");
    expect(r1.toolCalls).toEqual([]);

    const r2 = await transport.complete(provider, {
      systemPrompt: "sys",
      items: [{ type: "message", role: "user", content: "hi" }],
      tools: [],
      model: "demo/claude-opus-4-6",
    });
    expect(r2.stopReason).toBe("max_tokens");
    expect(r2.toolCalls).toEqual([]);
  });

  it("does not retry early when Retry-After (delta-seconds or HTTP-date) exceeds local retry budget", async () => {
    let deltaAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        deltaAttempts += 1;
        return new Response("rate limited", { status: 429, headers: { "retry-after": "60" } });
      }),
    );
    const transport = new HttpModelTransport({ maxRetries: 2, retryBaseDelayMs: 10 });
    await expect(
      transport.complete(OPENAI_PROVIDER, {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "demo/gpt-5",
      }),
    ).rejects.toThrow(/HTTP 429/);
    expect(deltaAttempts).toBe(1);

    let dateAttempts = 0;
    const futureDate = new Date(Date.now() + 60_000).toUTCString();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        dateAttempts += 1;
        return new Response("rate limited", { status: 429, headers: { "retry-after": futureDate } });
      }),
    );
    await expect(
      transport.complete(OPENAI_PROVIDER, {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "demo/gpt-5",
      }),
    ).rejects.toThrow(/HTTP 429/);
    expect(dateAttempts).toBe(1);
  });
});
