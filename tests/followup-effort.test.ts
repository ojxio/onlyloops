import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OnlyLoopsKernel,
  HttpModelTransport,
  type ModelTransport,
  type ModelTurnRequest,
  type ModelTurnResponse,
  type ProviderConfig,
  type ReasoningEffort,
} from "../src/index.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const DUMMY_PROVIDER: ProviderConfig = {
  id: "mock",
  name: "Mock",
  source: "custom",
  api: "openai-responses",
  baseUrl: "http://127.0.0.1:1",
  authMode: "none",
  models: [{ id: "m1" }],
  priority: 100,
};

describe("OnlyLoopsKernel followUp queue & full ReasoningEffort spectrum", () => {
  it("defers followUp() until the active tool loop completes (unlike steer()), draining one-at-a-time by default", async () => {
    const dir = makeTmpDir("fl-fu-one-");
    const seenUserMessagesPerTurn: string[][] = [];
    let call = 0;

    let kernel!: OnlyLoopsKernel;
    const transport: ModelTransport = {
      async complete(_p, req): Promise<ModelTurnResponse> {
        call += 1;
        seenUserMessagesPerTurn.push(
          req.items
            .filter((it): it is Extract<typeof it, { type: "message" }> => it.type === "message" && it.role === "user")
            .map((it) => String(it.content)),
        );
        if (call === 1) {
          // Enqueue 2 follow-ups while the first tool turn is running; neither may interrupt turn 2
          kernel.followUp("follow-up 1");
          kernel.followUp("follow-up 2");
          return {
            text: "calling bash",
            toolCalls: [{ id: "c1", name: "bash", arguments: { command: "echo hi" } }],
            usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
            stopReason: "tool_calls",
            providerId: "mock",
            model: "m1",
          };
        }
        return {
          text: `done-${call}`,
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
          stopReason: "stop",
          providerId: "mock",
          model: "m1",
        };
      },
    };

    kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir: path.join(dir, "s"),
      transport,
      defaultTarget: { provider: DUMMY_PROVIDER, model: "m1" },
    });

    const res = await kernel.run("initial task");
    expect(res.stopReason).toBe("completed");
    expect(res.text).toBe("done-4");
    expect(seenUserMessagesPerTurn).toEqual([
      ["initial task"],
      ["initial task"], // tool loop turn 2: follow-ups MUST NOT interrupt
      ["initial task", "follow-up 1"], // after turn 2 completed: first follow-up delivered
      ["initial task", "follow-up 1", "follow-up 2"], // after turn 3 completed: second follow-up delivered
    ]);
  });

  it("supports followUpMode='all' and steeringMode='one-at-a-time'", async () => {
    const dir = makeTmpDir("fl-fu-all-");
    const seenUsers: string[][] = [];
    let call = 0;

    let kernel!: OnlyLoopsKernel;
    const transport: ModelTransport = {
      async complete(_p, req): Promise<ModelTurnResponse> {
        call += 1;
        seenUsers.push(
          req.items
            .filter((it): it is Extract<typeof it, { type: "message" }> => it.type === "message" && it.role === "user")
            .map((it) => String(it.content)),
        );
        if (call === 1) {
          kernel.steer("steer-1");
          kernel.steer("steer-2");
          kernel.followUp("fu-a");
          kernel.followUp("fu-b");
        }
        return {
          text: `resp-${call}`,
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
          stopReason: "stop",
          providerId: "mock",
          model: "m1",
        };
      },
    };

    kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir: path.join(dir, "s"),
      transport,
      steeringMode: "one-at-a-time",
      followUpMode: "all",
      defaultTarget: { provider: DUMMY_PROVIDER, model: "m1" },
    });

    const res = await kernel.run("start");
    expect(res.text).toBe("resp-4");
    expect(seenUsers).toEqual([
      ["start"],
      ["start", "steer-1"],
      ["start", "steer-1", "steer-2"],
      ["start", "steer-1", "steer-2", "fu-a", "fu-b"],
    ]);
  });

  it("maps all 6 ReasoningEffort levels (off/minimal/low/medium/high/xhigh) across OpenAI and Anthropic transports", async () => {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        captured.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        const isAnthropic = url.includes("/messages");
        const isChat = url.includes("/chat/completions");
        const payload = isAnthropic
          ? { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }
          : isChat
            ? { choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
            : { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } };
        return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const transport = new HttpModelTransport({ maxRetries: 0 });
    const baseReq = (model: string, reasoningEffort: ReasoningEffort): ModelTurnRequest => ({
      systemPrompt: "sys",
      items: [{ type: "message", role: "user", content: "hi" }],
      tools: [],
      model,
      reasoningEffort,
    });

    const openaiResp: ProviderConfig = { id: "o1", name: "O1", source: "env", api: "openai-responses", baseUrl: "http://127.0.0.1:9901", apiKey: "k", authMode: "api_key", models: [{ id: "gpt-5" }], priority: 1 };
    const openaiChat: ProviderConfig = { id: "o2", name: "O2", source: "env", api: "openai-chat", baseUrl: "http://127.0.0.1:9902", apiKey: "k", authMode: "api_key", models: [{ id: "gpt-5" }], priority: 1 };
    const anthAdaptive: ProviderConfig = { id: "a1", name: "A1", source: "env", api: "anthropic-messages", baseUrl: "http://127.0.0.1:9903", apiKey: "k", authMode: "api_key", models: [{ id: "claude-opus-4-6", maxOutputTokens: 64_000 }], priority: 1 };
    const anthLegacy: ProviderConfig = { id: "a2", name: "A2", source: "env", api: "anthropic-messages", baseUrl: "http://127.0.0.1:9904", apiKey: "k", authMode: "api_key", models: [{ id: "claude-sonnet-4-5", maxOutputTokens: 64_000 }], priority: 1 };

    // "off" omits reasoning / thinking everywhere
    await transport.complete(openaiResp, baseReq("gpt-5", "off"));
    await transport.complete(openaiChat, baseReq("gpt-5", "off"));
    await transport.complete(anthAdaptive, baseReq("claude-opus-4-6", "off"));
    expect(captured[0]?.body.reasoning).toBeUndefined();
    expect(captured[1]?.body.reasoning_effort).toBeUndefined();
    expect(captured[2]?.body.thinking).toBeUndefined();

    // "minimal" and "xhigh"
    await transport.complete(openaiResp, baseReq("gpt-5", "xhigh"));
    await transport.complete(openaiChat, baseReq("gpt-5", "minimal"));
    await transport.complete(anthAdaptive, baseReq("claude-opus-4-6", "xhigh"));
    await transport.complete(anthAdaptive, baseReq("claude-opus-4-6", "minimal"));
    await transport.complete(anthLegacy, baseReq("claude-sonnet-4-5", "xhigh"));

    expect(captured[3]?.body.reasoning).toEqual({ effort: "xhigh" });
    expect(captured[4]?.body.reasoning_effort).toBe("minimal");
    expect(captured[5]?.body.output_config).toEqual({ effort: "max" });
    expect(captured[6]?.body.output_config).toEqual({ effort: "low" });
    expect(captured[7]?.body.thinking).toEqual({ type: "enabled", budget_tokens: 32768 });
  });

  it.each([
    { maxTurns: undefined, turns: 101, stopReason: "completed" },
    { maxTurns: 2, turns: 2, stopReason: "max_turns" },
  ])("respects only explicit turn limits (maxTurns=$maxTurns)", async ({ maxTurns, turns, stopReason }) => {
    const dir = makeTmpDir("fl-turns-");
    let calls = 0;
    const kernel = new OnlyLoopsKernel({
      cwd: dir, sessionDir: path.join(dir, "s"), maxTurns,
      defaultTarget: { provider: DUMMY_PROVIDER, model: "m1" },
      transport: {
        async complete(_provider, req) {
          const step = ++calls;
          if (step === 101) {
            expect(req.items.at(-1)).toMatchObject({ type: "function_call_output", call_id: "c100", output: expect.stringContaining("ok") });
          }
          return {
            text: step > 100 ? "done" : "",
            toolCalls: step > 100 ? [] : [{ id: `c${step}`, name: "bash", arguments: { command: "echo ok" } }],
            usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
            stopReason: step > 100 ? "stop" : "tool_calls", providerId: "mock", model: "m1",
          };
        },
      },
    });
    expect(await kernel.run("work")).toMatchObject({ turns, stopReason });
    expect(calls).toBe(turns);
  });

  it("preserves queued follow-up messages without dequeuing or firing onUserMessage when maxTurns is reached", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fl-fu-maxturns-"));
    try {
      const seenUserHooks: string[] = [];
      let calls = 0;
      let kernelRef!: OnlyLoopsKernel;
      const transport: ModelTransport = {
        async complete(_p, req) {
          calls += 1;
          if (calls === 1) {
            kernelRef.followUp("deferred follow-up");
            return {
              text: "turn 1 done",
              toolCalls: [],
              usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
              stopReason: "stop",
              providerId: "test",
              model: "m1",
            };
          }
          const lastUser = [...req.items].reverse().find((i) => i.type === "message" && i.role === "user");
          return {
            text: `handled:${lastUser?.type === "message" ? String(lastUser.content) : ""}`,
            toolCalls: [],
            usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
            stopReason: "stop",
            providerId: "test",
            model: "m1",
          };
        },
      };

      kernelRef = new OnlyLoopsKernel({
        cwd: dir,
        sessionDir: dir,
        transport,
        maxTurns: 1,
        modules: [
          {
            name: "router-and-observer",
            resolveTarget: () => ({
              provider: { id: "test", name: "t", source: "custom", api: "openai-responses", baseUrl: "http://127.0.0.1:0", authMode: "none", models: [{ id: "m1" }], priority: 1 },
              model: "m1",
            }),
            onUserMessage(text) {
              seenUserHooks.push(text);
            },
          },
        ],
      });

      const res1 = await kernelRef.run("first task");
      expect(res1.stopReason).toBe("max_turns");
      expect(res1.turns).toBe(1);
      // Queued follow-up must remain intact (not dropped into transcript or onUserMessage)
      expect(kernelRef.pendingFollowUps()).toBe(1);
      expect(seenUserHooks).toEqual(["first task"]);
      expect(kernelRef.transcript.getItems().some((i) => i.type === "message" && i.content === "deferred follow-up")).toBe(false);

      // Calling run() with an already-aborted AbortSignal must NOT dequeue or drop the pending follow-up
      const preAborted = new AbortController();
      preAborted.abort();
      const cancelledRes = await kernelRef.run(undefined, preAborted.signal);
      expect(cancelledRes.stopReason).toBe("cancelled");
      expect(kernelRef.pendingFollowUps()).toBe(1);
      expect(calls).toBe(1);
      expect(seenUserHooks).toEqual(["first task"]);

      // Calling abort() immediately after run() starts (during await adoptTranscript) must also preserve the queued follow-up
      const pendingRun = kernelRef.run();
      kernelRef.abort();
      const immediateAbortRes = await pendingRun;
      expect(immediateAbortRes.stopReason).toBe("cancelled");
      expect(kernelRef.pendingFollowUps()).toBe(1);
      expect(calls).toBe(1);
      expect(seenUserHooks).toEqual(["first task"]);

      // Calling run() on the EXACT SAME maxTurns=1 kernel instance executes the original queued follow-up exactly once
      const res2 = await kernelRef.run();
      expect(res2.stopReason).toBe("completed");
      expect(res2.text).toBe("handled:deferred follow-up");
      expect(kernelRef.pendingFollowUps()).toBe(0);
      expect(seenUserHooks).toEqual(["first task", "deferred follow-up"]);
      expect(calls).toBe(2);

      // A third run() with no queued follow-ups is a no-op (original message never re-delivered)
      const res3 = await kernelRef.run();
      expect(res3.stopReason).toBe("completed");
      expect(calls).toBe(2);

      // drainFollowUps() also allows callers to retrieve queued items directly
      kernelRef.followUp("manual drain item");
      expect(kernelRef.drainFollowUps()).toEqual(["manual drain item"]);
      expect(kernelRef.pendingFollowUps()).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles invalid /thinking arguments gracefully in the interactive REPL without exiting", async () => {
    const cliPath = path.resolve("dist/cli.js");
    if (!fs.existsSync(cliPath)) return;
    const { spawnSync } = await import("node:child_process");
    const res = spawnSync(process.execPath, [cliPath], {
      env: { ...process.env, OPENAI_API_KEY: "fixture" },
      input: "/thinking bogus\n/thinking xhigh\n/thinking\n/exit\n",
      encoding: "utf-8",
      timeout: 15_000,
    });
    expect(res.status).toBe(0);
    expect(res.stderr).toContain("expected off | minimal | low | medium | high | xhigh");
    expect(res.stdout).toContain("Set thinking effort to xhigh");
    expect(res.stdout).toContain("Current thinking effort: xhigh");
  });
});
