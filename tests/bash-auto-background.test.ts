import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildBashToolSpecs, createDetachedJobsModule, createSessionCloser, listDetachedJobs, OnlyLoopsKernel, pollDetachedJob,
  readDetachedJob, runBashProcess, type BashRunRequest, type ProviderConfig,
} from "../src/index.js";
import { parseBashToolCall } from "../src/providers/wire-format.js";

const dirs: string[] = [];
function request(command: string): BashRunRequest {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ol-background-"));
  dirs.push(cwd);
  return {
    command, cwd, sessionDir: cwd, env: process.env, callId: "call",
    timeoutSeconds: 5, foregroundMs: 100, maxOutputChars: 4096,
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const provider: ProviderConfig = {
  id: "mock", name: "Mock", source: "custom", api: "openai-responses", baseUrl: "http://mock",
  authMode: "none", models: [{ id: "test" }], defaultModel: "test", priority: 1,
};

describe("automatic Bash background jobs", () => {
  it("omits timeout_s from the bash tool schema and defaults automatic backgrounding to 60s", async () => {
    const [tool] = buildBashToolSpecs({ workdir: "/tmp/work" });
    const props = (tool?.parameters as { properties: Record<string, { description?: string }> }).properties;
    expect(props).toHaveProperty("yield_s");
    expect(props.yield_s?.description).toContain("default 60");
    expect(props).not.toHaveProperty("timeout_s");
    const req = request("true");
    const decision = await createDetachedJobsModule().beforeBash?.(req, {
      sessionId: "test", sessionDir: req.cwd, transcriptPath: "", cwd: req.cwd, turn: 1,
    });
    expect(decision?.request?.foregroundMs).toBe(60_000);
  });

  it("keeps short commands synchronous without creating a job", async () => {
    const req = request("echo quick");
    const result = await runBashProcess({ ...req, foregroundMs: 2000 });
    expect(result.output).toContain("quick");
    expect(result.exitCode).toBe(0);
    expect(listDetachedJobs(req.cwd)).toEqual([]);
  });

  it("stays in the foreground if job registration fails", async () => {
    const req = request("sleep 0.3; echo complete");
    fs.mkdirSync(path.join(req.cwd, "log"));
    fs.writeFileSync(path.join(req.cwd, "log/jobs"), "occupied");
    const result = await runBashProcess(req);
    expect(result.output).toContain("complete");
    expect(result.exitCode).toBe(0);
  });

  it("preserves group cancellation after returning to the background", async () => {
    const req = request("sleep 8 & wait");
    const controller = new AbortController();
    const onJobExit = vi.fn();
    const result = await runBashProcess({
      ...req, signal: controller.signal, onJobExit,
    });
    expect(result.detached).toBe(true);
    expect(result.exitCode).toBeNull();
    controller.abort();
    await vi.waitFor(() => expect(onJobExit).toHaveBeenCalledTimes(1), { timeout: 2500 });
    expect(readDetachedJob(req.cwd, result.jobId!)).toMatchObject({
      status: "exited", timedOut: false, aborted: true, signal: "SIGKILL",
    });
  });

  it("accepts zero and falls back to the module default for invalid or omitted waits", async () => {
    const req = request("true");
    const jobs = createDetachedJobsModule(750);
    const ctx = { sessionId: "test", sessionDir: req.cwd, transcriptPath: "", cwd: req.cwd, turn: 1 };
    for (const [value, expected] of [[0, 0], [60, 60_000], [undefined, 750], [-1, 750], [0.5, 750], ["1", 750], [1e13, 750], [1e20, 750]]) {
      const call = parseBashToolCall("c", JSON.stringify({ command: "true", yield_s: value }));
      const decision = await jobs.beforeBash?.({ ...req, yieldSeconds: call.arguments.yield_s }, ctx);
      expect(decision?.request?.foregroundMs).toBe(expected);
    }
  });

  it("keeps a long jobs poll in the foreground without creating a second job", async () => {
    const { cwd } = request("");
    let turn = 0;
    const kernel = new OnlyLoopsKernel({
      cwd, sessionDir: cwd, modules: [createDetachedJobsModule(50)], defaultTarget: { provider, model: "test" },
      transport: { async complete(_, req) {
        turn++;
        const jobs = listDetachedJobs(cwd);
        const args = turn === 1
          ? { command: "until test -f resume; do sleep 0.05; done; sleep 0.4; exit 7", yield_s: 0 }
          : { command: `touch resume && "${process.execPath}" "${path.resolve("dist/cli.js")}" jobs poll ${jobs[0]?.id} --wait 3`, yield_s: 5 };
        if (turn === 2) expect(jobs).toHaveLength(1);
        if (turn === 3) {
          expect(jobs).toHaveLength(1);
          expect(JSON.stringify(req.items)).toContain("exited (code=7)");
        }
        return {
          text: "", providerId: provider.id, model: req.model,
          usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
          toolCalls: turn < 3 ? [parseBashToolCall(`c${turn}`, JSON.stringify(args))] : [],
          stopReason: turn < 3 ? "tool_calls" : "stop",
        };
      } },
    });
    try {
      await kernel.run("run");
      expect(turn).toBe(3);
    } finally {
      await kernel.close();
    }
  });

  it("reports a nonzero exit once on a later tool turn without replaying the log", async () => {
    const { cwd } = request("");
    let turn = 0;
    const kernel = new OnlyLoopsKernel({
      cwd, sessionDir: cwd, modules: [createDetachedJobsModule(400)], defaultTarget: { provider, model: "test" },
      transport: { async complete(_, req) {
        turn++;
        const items = JSON.stringify(req.items);
        if (turn === 2) {
          const [job] = listDetachedJobs(cwd);
          expect(items).toContain(`job_id: ${job!.id}`);
          expect(items).toContain("ready");
          fs.writeFileSync(path.join(cwd, "resume"), "");
          const poll = await pollDetachedJob(cwd, job!.id, { waitSeconds: 2 });
          expect(poll.output).toBe("private-log\n");
          await vi.waitFor(() => expect(readDetachedJob(cwd, job!.id)?.exitCode).toBe(7));
        }
        if (turn >= 3) {
          expect(items.match(/finished: exit 7/g)).toHaveLength(1);
          expect(items).not.toContain("private-log");
        }
        const command = turn === 1 ? "echo ready; until test -f resume; do sleep 0.05; done; echo private-'log'; exit 7" : "true";
        return {
          text: "", providerId: provider.id, model: req.model,
          usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
          toolCalls: turn < 4 ? [{ id: `c${turn}`, name: "bash", arguments: { command, description: "Run command" } }] : [],
          stopReason: turn < 4 ? "tool_calls" : "stop",
        };
      } },
    });
    await kernel.run("run");
    expect(turn).toBe(4);
  });

  it("does not kill an auto-backgrounded job at defaultTimeoutSeconds", async () => {
    const { cwd } = request("");
    let turn = 0;
    const kernel = new OnlyLoopsKernel({
      cwd, sessionDir: cwd, defaultTimeoutSeconds: 1, modules: [createDetachedJobsModule(100)],
      defaultTarget: { provider, model: "test" },
      transport: { async complete(_, req) {
        turn++;
        const jobs = listDetachedJobs(cwd);
        const args = turn === 1
          ? { command: "echo start; sleep 1.4; echo survived", description: "Run longer than fallback timeout" }
          : { command: `"${process.execPath}" "${path.resolve("dist/cli.js")}" jobs poll ${jobs[0]?.id} --wait 3`, description: "Poll job", yield_s: 5 };
        if (turn === 2) expect(jobs).toHaveLength(1);
        if (turn === 3) {
          const items = JSON.stringify(req.items);
          expect(items).toContain("exited (code=0)");
          expect(items).toContain("survived");
          expect(readDetachedJob(cwd, jobs[0]!.id)).toMatchObject({ status: "exited", exitCode: 0, timedOut: false });
        }
        return {
          text: "", providerId: provider.id, model: req.model,
          usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
          toolCalls: turn < 3 ? [parseBashToolCall(`c${turn}`, JSON.stringify(args))] : [],
          stopReason: turn < 3 ? "tool_calls" : "stop",
        };
      } },
    });
    try {
      await kernel.run("run");
      expect(turn).toBe(3);
    } finally {
      await kernel.close();
    }
  });

  it("allows yield_s longer than defaultTimeoutSeconds without killing", async () => {
    const { cwd } = request("");
    let turn = 0;
    const kernel = new OnlyLoopsKernel({
      cwd, sessionDir: cwd, defaultTimeoutSeconds: 1, modules: [createDetachedJobsModule(100)],
      defaultTarget: { provider, model: "test" },
      transport: { async complete(_, req) {
        turn++;
        if (turn === 2) {
          const items = JSON.stringify(req.items);
          expect(items).toContain("fg-survived");
          expect(items).toContain("[exit_code: 0]");
          expect(listDetachedJobs(cwd)).toEqual([]);
        }
        return {
          text: "", providerId: provider.id, model: req.model,
          usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
          toolCalls: turn === 1 ? [parseBashToolCall("c1", JSON.stringify({
            command: "sleep 1.4; echo fg-survived", description: "Wait in foreground", yield_s: 3,
          }))] : [],
          stopReason: turn === 1 ? "tool_calls" : "stop",
        };
      } },
    });
    try {
      await kernel.run("run");
      expect(turn).toBe(2);
    } finally {
      await kernel.close();
    }
  });

  it("falls back to defaultTimeoutSeconds if auto-background registration fails or module is absent", async () => {
    const req = request("sleep 8 & wait");
    fs.mkdirSync(path.join(req.cwd, "log"));
    fs.writeFileSync(path.join(req.cwd, "log/jobs"), "occupied");
    const fallback = await runBashProcess({ ...req, timeoutSeconds: 1, foregroundMs: 100 });
    expect(fallback.timedOut).toBe(true);
    expect(fallback.detached).toBeUndefined();

    const { cwd } = request("");
    let turn = 0;
    const kernel = new OnlyLoopsKernel({
      cwd, sessionDir: cwd, defaultTimeoutSeconds: 1, modules: [],
      defaultTarget: { provider, model: "test" },
      transport: { async complete(_, r) {
        turn++;
        if (turn === 2) expect(JSON.stringify(r.items)).toContain("[timed out after 1s]");
        return {
          text: "", providerId: provider.id, model: r.model,
          usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
          toolCalls: turn === 1 ? [parseBashToolCall("c1", JSON.stringify({
            command: "sleep 8 & wait", description: "Sync command without detached-jobs",
          }))] : [],
          stopReason: turn === 1 ? "tool_calls" : "stop",
        };
      } },
    });
    await kernel.run("run");
    expect(turn).toBe(2);
  });

  it("bounds onSessionClose when a tracked auto job never settles", async () => {
    const req = request("true");
    const jobs = createDetachedJobsModule(100, 120);
    const decision = await jobs.beforeBash?.(req, {
      sessionId: "test", sessionDir: req.cwd, transcriptPath: "", cwd: req.cwd, turn: 1,
    });
    expect(decision?.request?.trackAutoJob?.(new Promise<void>(() => {}))).toBe(true);
    const started = Date.now();
    await jobs.onSessionClose?.();
    const elapsed = Date.now() - started;
    expect(decision?.request?.signal?.aborted).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(1500);
  });

  it("closes kernel before extension/MCP teardown and deduplicates concurrent close calls", async () => {
    const order: string[] = [];
    let kernelCalls = 0;
    let extCalls = 0;
    let mcpCalls = 0;
    const closeSession = createSessionCloser({
      kernel: {
        async close() {
          kernelCalls++;
          order.push("kernel:start");
          await new Promise((r) => setTimeout(r, 20));
          order.push("kernel:end");
        },
      },
      extensionRegistry: {
        async dispose() {
          extCalls++;
          order.push("ext");
          throw new Error("dispose failure should not skip mcp close");
        },
      },
      mcpRuntime: {
        async close() {
          mcpCalls++;
          order.push("mcp");
        },
      },
    });
    await Promise.all([closeSession(), closeSession()]);
    expect(kernelCalls).toBe(1);
    expect(extCalls).toBe(1);
    expect(mcpCalls).toBe(1);
    expect(order.slice(0, 2)).toEqual(["kernel:start", "kernel:end"]);
    expect(order.slice(2).sort()).toEqual(["ext", "mcp"]);
  });
});
