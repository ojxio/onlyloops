import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDetachedJobsModule, listDetachedJobs, OnlyLoopsKernel, pollDetachedJob,
  readDetachedJob, runBashProcess, type BashRunRequest, type ProviderConfig,
} from "../src/index.js";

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

describe("automatic Bash background jobs", () => {
  it("keeps short commands and deadlines at the foreground limit synchronous", async () => {
    const req = request("echo quick");
    const result = await runBashProcess({ ...req, foregroundMs: 2000 });
    expect(result.output).toContain("quick");
    expect(result.exitCode).toBe(0);
    const timeout = await runBashProcess({ ...req, command: "sleep 8", foregroundMs: 1000, timeoutSeconds: 1 });
    expect(timeout.timedOut).toBe(true);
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

  it.each([true, false])("preserves group termination after returning (cancel=%s)", async (cancel) => {
    const req = request("sleep 8 & wait");
    const controller = new AbortController();
    const onJobExit = vi.fn();
    const result = await runBashProcess({
      ...req, timeoutSeconds: cancel ? 5 : 1, signal: controller.signal, onJobExit,
    });
    expect(result.detached).toBe(true);
    expect(result.exitCode).toBeNull();
    if (cancel) controller.abort();
    await vi.waitFor(() => expect(onJobExit).toHaveBeenCalledTimes(1), { timeout: 2500 });
    expect(readDetachedJob(req.cwd, result.jobId!)).toMatchObject({
      status: "exited", timedOut: !cancel, aborted: cancel, signal: "SIGKILL",
    });
  });

  it("reports a nonzero exit once on a later tool turn without replaying the log", async () => {
    const { cwd } = request("");
    const provider: ProviderConfig = {
      id: "mock", name: "Mock", source: "custom", api: "openai-responses", baseUrl: "http://mock",
      authMode: "none", models: [{ id: "test" }], defaultModel: "test", priority: 1,
    };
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
});
