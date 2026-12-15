import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpServer,
  OnlyLoopsKernel,
  isPidAlive,
  killDetachedJob,
  listDetachedJobs,
  pollDetachedJob,
  readDetachedJob,
  resolveJobCursorPath,
  runBashProcess,
  type KernelEvent,
  type ModelTransport,
  type ProviderConfig,
} from "../src/index.js";

const MOCK_PROVIDER: ProviderConfig = {
  id: "mock",
  name: "Mock",
  source: "custom",
  api: "openai-responses",
  baseUrl: "http://mock",
  authMode: "none",
  models: [{ id: "mock-model" }],
  defaultModel: "mock-model",
  priority: 100,
};

const cleanupDirs: string[] = [];
const cleanupPids: number[] = [];

function makeTempDir(prefix = "onlyloops-steer-detach-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function trackPid(pid?: number | null): void {
  if (pid && Number.isInteger(pid) && pid > 0) cleanupPids.push(pid);
}

afterEach(() => {
  while (cleanupPids.length > 0) {
    const pid = cleanupPids.pop()!;
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  while (cleanupDirs.length > 0) {
    fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Codex-style detach-on-steer for long-running bash & detached job inspection", () => {
  it("detaches a running bash immediately on kernel.steer(), preserves live output, and lets the model re-poll and observe exit", async () => {
    const base = makeTempDir();
    const cwd = path.join(base, "work");
    const sessionDir = path.join(base, "session");
    fs.mkdirSync(cwd, { recursive: true });

    let turn = 0;
    let capturedToolOutput = "";
    let capturedSteerUser = "";
    const toolEndEvents: Array<Extract<KernelEvent, { type: "tool_end" }>> = [];
    let kernel!: OnlyLoopsKernel;

    const transport: ModelTransport = {
      async complete(provider, req) {
        turn += 1;
        if (turn === 1) {
          return {
            text: "Running long job",
            toolCalls: [{
              id: "call_long_1",
              name: "bash",
              arguments: {
                command: `echo "phase-1-before-detach"; sleep 1.5; echo "phase-2-after-detach"; exit 0`,
                description: "Run two-phase job",
              },
            }],
            usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
            stopReason: "tool_calls",
            providerId: provider.id,
            model: req.model,
          };
        }
        const toolOut = req.items.find((i) => i.type === "function_call_output" && i.call_id === "call_long_1");
        if (toolOut && toolOut.type === "function_call_output") capturedToolOutput = toolOut.output;
        const users = req.items.filter((i) => i.type === "message" && i.role === "user");
        capturedSteerUser = String(users.at(-1)?.type === "message" ? users.at(-1)!.content : "");
        return {
          text: "Steer handled immediately while job continues in background.",
          toolCalls: [],
          usage: { inputTokens: 20, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 8 },
          stopReason: "stop",
          providerId: provider.id,
          model: req.model,
        };
      },
    };

    kernel = new OnlyLoopsKernel({
      cwd,
      sessionDir,
      sessionId: "s_detach_1",
      transport,
      defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
    });

    let steered = false;
    kernel.subscribe((ev) => {
      if (ev.type === "tool_delta" && !steered && ev.chunk.includes("phase-1-before-detach")) {
        steered = true;
        kernel.steer("Actually answer my quick question first!");
      }
      if (ev.type === "tool_end") toolEndEvents.push(ev);
    });

    const t0 = Date.now();
    const res = await kernel.run("Start the job");
    const elapsedMs = Date.now() - t0;

    expect(res.stopReason).toBe("completed");
    expect(res.text).toBe("Steer handled immediately while job continues in background.");
    expect(elapsedMs).toBeLessThan(1400);
    expect(capturedSteerUser).toBe("Actually answer my quick question first!");

    const ev = toolEndEvents[0]!;
    expect(ev.result.detached).toBe(true);
    expect(ev.result.exitCode).toBeNull();
    expect(ev.result.aborted).toBe(false);
    expect(ev.result.jobId).toMatch(/^job_[a-f0-9]{8}$/);
    expect(ev.result.pid).toBeGreaterThan(0);
    trackPid(ev.result.pid);

    expect(capturedToolOutput).toContain("phase-1-before-detach");
    expect(capturedToolOutput).toContain("[detached to background due to user steer");
    expect(capturedToolOutput).toContain(ev.result.jobId!);
    expect(capturedToolOutput).toContain(`onlyloops jobs poll ${ev.result.jobId}`);

    // Detached job is listed and still running immediately after steer
    const listed = listDetachedJobs(sessionDir);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.id).toBe(ev.result.jobId);

    // Poll with --wait catches phase-2 output and natural exit (exitCode 0)
    const polled1 = await pollDetachedJob(sessionDir, ev.result.jobId!, { waitSeconds: 3 });
    expect(polled1.output).toContain("phase-2-after-detach");
    expect(polled1.output).not.toContain("phase-1-before-detach");

    // Wait briefly for exit record if output flushed slightly before exit event
    let finalJob = readDetachedJob(sessionDir, ev.result.jobId!)!;
    if (finalJob.status === "running") {
      await pollDetachedJob(sessionDir, ev.result.jobId!, { waitSeconds: 3 });
      finalJob = readDetachedJob(sessionDir, ev.result.jobId!)!;
    }
    expect(finalJob.status).toBe("exited");
    expect(finalJob.exitCode).toBe(0);

    // Consecutive poll sees no duplicate output; --from-start reads both phases
    const polled2 = await pollDetachedJob(sessionDir, ev.result.jobId!);
    expect(polled2.output).toBe("");
    const fullPoll = await pollDetachedJob(sessionDir, ev.result.jobId!, { fromStart: true, updateCursor: false });
    expect(fullPoll.output).toContain("phase-1-before-detach");
    expect(fullPoll.output).toContain("phase-2-after-detach");
  });

  it("ignores empty steer strings, detaches on non-empty steer, and kills cleanly on hard abort()", async () => {
    const base = makeTempDir();
    const sessionDir = path.join(base, "session");
    fs.mkdirSync(sessionDir, { recursive: true });

    // 1. Hard abort kills the process group (aborted: true, detached: undefined)
    const abortAc = new AbortController();
    const abortRun = runBashProcess({
      callId: "c_abort",
      command: "echo start-abort; sleep 20",
      cwd: base,
      sessionDir,
      timeoutSeconds: 30,
      maxOutputChars: 10000,
      env: process.env,
      signal: abortAc.signal,
      onChunk(chunk) {
        if (chunk.includes("start-abort")) abortAc.abort();
      },
    });
    const abortRes = await abortRun;
    expect(abortRes.aborted).toBe(true);
    expect(abortRes.detached).toBeUndefined();

    // 2. Steer detach keeps process alive until killDetachedJob terminates its process group
    const detachAc = new AbortController();
    const detachRes = await runBashProcess({
      callId: "c_detach_kill",
      command: "echo alive-marker; sleep 30",
      cwd: base,
      sessionDir,
      timeoutSeconds: 30,
      maxOutputChars: 10000,
      env: process.env,
      detachSignal: detachAc.signal,
      onChunk(chunk) {
        if (chunk.includes("alive-marker")) detachAc.abort();
      },
    });
    expect(detachRes.detached).toBe(true);
    expect(detachRes.pid).toBeGreaterThan(0);
    trackPid(detachRes.pid);
    expect(isPidAlive(detachRes.pid)).toBe(true);

    const killed = killDetachedJob(sessionDir, detachRes.jobId!, "SIGKILL");
    expect(killed.killed).toBe(true);
    expect(killed.alreadyExited).toBe(false);

    // Confirm process actually terminated
    const deadline = Date.now() + 2000;
    while (isPidAlive(detachRes.pid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(isPidAlive(detachRes.pid)).toBe(false);

    // Second kill is idempotent (alreadyExited: true)
    const secondKill = killDetachedJob(sessionDir, detachRes.jobId!, "SIGTERM");
    expect(secondKill.alreadyExited).toBe(true);
  });

  it("skips queued unstarted tools in a sequential batch when steer arrives during the first tool", async () => {
    const base = makeTempDir();
    const cwd = path.join(base, "work");
    const sessionDir = path.join(base, "session");
    fs.mkdirSync(cwd, { recursive: true });
    const markerFile = path.join(cwd, "should-not-exist.txt");

    let turn = 0;
    let outputsSeen: Array<{ call_id: string; output: string }> = [];
    let kernel!: OnlyLoopsKernel;

    const transport: ModelTransport = {
      async complete(provider, req) {
        turn += 1;
        if (turn === 1) {
          return {
            text: "Running two sequential commands",
            toolCalls: [
              { id: "c1", name: "bash", arguments: { command: "echo c1-started; sleep 15", description: "first long" } },
              { id: "c2", name: "bash", arguments: { command: `echo bad > ${JSON.stringify(markerFile)}`, description: "second skipped" } },
            ],
            usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
            stopReason: "tool_calls",
            providerId: provider.id,
            model: req.model,
          };
        }
        outputsSeen = req.items
          .filter((i): i is Extract<typeof i, { type: "function_call_output" }> => i.type === "function_call_output")
          .map((i) => ({ call_id: i.call_id, output: i.output }));
        return {
          text: "Switched course",
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
          stopReason: "stop",
          providerId: provider.id,
          model: req.model,
        };
      },
    };

    kernel = new OnlyLoopsKernel({
      cwd,
      sessionDir,
      sessionId: "s_seq_skip",
      toolExecution: "sequential",
      transport,
      defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
    });

    let steered = false;
    kernel.subscribe((ev) => {
      if (ev.type === "tool_delta" && ev.callId === "c1" && !steered && ev.chunk.includes("c1-started")) {
        steered = true;
        kernel.steer("   "); // whitespace-only must NOT detach
        kernel.steer("Stop and do something else");
      }
      if (ev.type === "tool_end" && ev.result.pid) trackPid(ev.result.pid);
    });

    const res = await kernel.run("Do both");
    expect(res.text).toBe("Switched course");
    expect(outputsSeen).toHaveLength(2);
    expect(outputsSeen[0]!.call_id).toBe("c1");
    expect(outputsSeen[0]!.output).toContain("[detached to background due to user steer");
    expect(outputsSeen[1]!.call_id).toBe("c2");
    expect(outputsSeen[1]!.output).toContain("skipped: user sent a steering message");
    expect(fs.existsSync(markerFile)).toBe(false);
  });

  it("exposes onlyloops jobs list/poll/kill CLI via ONLYLOOPS_SESSION and rejects invalid job IDs", async () => {
    const base = makeTempDir();
    const sessionDir = path.join(base, "session");
    fs.mkdirSync(sessionDir, { recursive: true });

    const detachAc = new AbortController();
    const res = await runBashProcess({
      callId: "c_cli",
      command: `echo "初始输出"; sleep 0.3; echo "中文后续输出-完"; sleep 20`,
      cwd: base,
      sessionDir,
      timeoutSeconds: 30,
      maxOutputChars: 10000,
      env: process.env,
      detachSignal: detachAc.signal,
      onChunk(chunk) {
        if (chunk.includes("初始输出")) detachAc.abort();
      },
    });
    expect(res.detached).toBe(true);
    trackPid(res.pid);

    const cliPath = path.resolve("dist/cli.js");
    const env = { ...process.env, ONLYLOOPS_SESSION: sessionDir };

    // 1. jobs list --json
    const listOut = spawnSync(process.execPath, [cliPath, "jobs", "list", "--json"], { env, encoding: "utf8", timeout: 10_000 });
    expect(listOut.status, listOut.stderr).toBe(0);
    const listJson = JSON.parse(listOut.stdout) as { jobs: Array<{ id: string; status: string }> };
    expect(listJson.jobs.some((j) => j.id === res.jobId && j.status === "running")).toBe(true);

    // 2. jobs poll --wait 3 --max-bytes 10 --json (also verifies UTF-8 multi-byte boundary safety!)
    const poll1 = spawnSync(process.execPath, [cliPath, "jobs", "poll", res.jobId!, "--wait", "3", "--max-bytes", "10", "--json"], { env, encoding: "utf8", timeout: 10_000 });
    expect(poll1.status, poll1.stderr).toBe(0);
    const poll1Json = JSON.parse(poll1.stdout) as { output: string; hasMore: boolean };
    expect(poll1Json.output).not.toContain("\uFFFD");
    expect(poll1Json.hasMore).toBe(true);

    const poll2 = spawnSync(process.execPath, [cliPath, "jobs", "poll", res.jobId!, "--json"], { env, encoding: "utf8", timeout: 10_000 });
    expect(poll2.status, poll2.stderr).toBe(0);
    const poll2Json = JSON.parse(poll2.stdout) as { output: string };
    expect(poll1Json.output + poll2Json.output).toContain("中文后续输出-完");

    // 3. jobs poll --from-start <jobId> (flag BEFORE positional jobId must not swallow jobId!)
    const pollFull = spawnSync(process.execPath, [cliPath, "jobs", "poll", "--from-start", "--no-advance", res.jobId!, "--json"], { env, encoding: "utf8", timeout: 10_000 });
    expect(pollFull.status, pollFull.stderr).toBe(0);
    const pollFullJson = JSON.parse(pollFull.stdout) as { output: string };
    expect(pollFullJson.output).toContain("初始输出");
    expect(pollFullJson.output).toContain("中文后续输出-完");

    // 4. jobs kill <jobId> --signal KILL --json
    const killOut = spawnSync(process.execPath, [cliPath, "jobs", "kill", res.jobId!, "--signal", "KILL", "--json"], { env, encoding: "utf8", timeout: 10_000 });
    expect(killOut.status, killOut.stderr).toBe(0);
    const killJson = JSON.parse(killOut.stdout) as { killed: boolean };
    expect(killJson.killed).toBe(true);

    // 5. Path traversal jobId is rejected
    expect(() => readDetachedJob(sessionDir, "../outside")).toThrow(/Invalid job ID/);
  });

  it("detaches active parallel bash jobs and skips queued jobs beyond maxParallelTools, and reconciles stale PIDs", async () => {
    const base = makeTempDir("onlyloops-parallel-detach-");
    const cwd = path.join(base, "work");
    const sessionDir = path.join(base, "session");
    fs.mkdirSync(cwd, { recursive: true });
    const queuedMarker = path.join(cwd, "queued-3-ran.txt");

    let turn = 0;
    let outputsSeen: Array<{ call_id: string; output: string }> = [];
    let kernel!: OnlyLoopsKernel;

    const transport: ModelTransport = {
      async complete(provider, req) {
        turn += 1;
        if (turn === 1) {
          return {
            text: "Running 3 parallel commands with maxParallelTools=2",
            toolCalls: [
              { id: "p1", name: "bash", arguments: { command: "echo p1-ready; sleep 20", description: "parallel 1" } },
              { id: "p2", name: "bash", arguments: { command: "echo p2-ready; sleep 20", description: "parallel 2" } },
              { id: "p3", name: "bash", arguments: { command: `echo ran > ${JSON.stringify(queuedMarker)}`, description: "queued 3" } },
            ],
            usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
            stopReason: "tool_calls",
            providerId: provider.id,
            model: req.model,
          };
        }
        outputsSeen = req.items
          .filter((i): i is Extract<typeof i, { type: "function_call_output" }> => i.type === "function_call_output")
          .map((i) => ({ call_id: i.call_id, output: i.output }));
        return {
          text: "Pivoted after parallel detach",
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
          stopReason: "stop",
          providerId: provider.id,
          model: req.model,
        };
      },
    };

    kernel = new OnlyLoopsKernel({
      cwd,
      sessionDir,
      sessionId: "s_par_detach",
      toolExecution: "parallel",
      maxParallelTools: 2,
      transport,
      defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
    });

    const seenReady = new Set<string>();
    let steered = false;
    kernel.subscribe((ev) => {
      if (ev.type === "tool_delta") {
        if (ev.chunk.includes("p1-ready")) seenReady.add("p1");
        if (ev.chunk.includes("p2-ready")) seenReady.add("p2");
        if (!steered && seenReady.size === 2) {
          steered = true;
          kernel.steer("Pause both and switch focus");
        }
      }
      if (ev.type === "tool_end" && ev.result.pid) trackPid(ev.result.pid);
    });

    const res = await kernel.run("Run all three");
    expect(res.text).toBe("Pivoted after parallel detach");
    expect(outputsSeen.map((o) => o.call_id)).toEqual(["p1", "p2", "p3"]);
    expect(outputsSeen[0]!.output).toContain("[detached to background due to user steer");
    expect(outputsSeen[1]!.output).toContain("[detached to background due to user steer");
    expect(outputsSeen[2]!.output).toContain("skipped: user sent a steering message");
    expect(fs.existsSync(queuedMarker)).toBe(false);

    // Simulate a job file whose recorded status is still "running" after parent restart with a dead PID
    const jobsDir = path.join(sessionDir, "log", "jobs");
    const stalePath = path.join(jobsDir, "job_deadbeef.json");
    fs.writeFileSync(stalePath, JSON.stringify({
      id: "job_deadbeef",
      pid: 99999999,
      pgid: 99999999,
      command: "echo stale",
      cwd,
      backend: "native",
      logPath: null,
      detachedAtOffset: 0,
      lastReadOffset: 0,
      startedAt: new Date(Date.now() - 5000).toISOString(),
      detachedAt: new Date(Date.now() - 4000).toISOString(),
      status: "running",
      exitCode: null,
      signal: null,
      finishedAt: null,
    }));
    const reconciled = readDetachedJob(sessionDir, "job_deadbeef")!;
    expect(reconciled.alive).toBe(false);
    expect(reconciled.status).toBe("exited");
  });

  it("detaches a running bash over ACP session/steer and emits completed tool_call_update with detached metadata", async () => {
    const base = makeTempDir("onlyloops-acp-detach-");
    const cwd = path.join(base, "work");
    fs.mkdirSync(cwd, { recursive: true });

    let turn = 0;
    const transport: ModelTransport = {
      async complete(provider, req) {
        turn += 1;
        if (turn === 1) {
          return {
            text: "Starting long command",
            toolCalls: [{ id: "call_acp_1", name: "bash", arguments: { command: "echo acp-live; sleep 20", description: "long acp bash" } }],
            usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
            stopReason: "tool_calls",
            providerId: provider.id,
            model: req.model,
          };
        }
        return {
          text: "Handled steer over ACP",
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
          stopReason: "stop",
          providerId: provider.id,
          model: req.model,
        };
      },
    };

    const input = new PassThrough();
    const output = new PassThrough();
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    let server!: AcpServer;
    let sessionId = "";
    let steered = false;

    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) {
        if (!l.trim()) continue;
        const msg = JSON.parse(l) as Record<string, unknown>;
        messages.push(msg);
        const update = (msg.params as { update?: Record<string, unknown> } | undefined)?.update;
        if (
          !steered &&
          sessionId &&
          update?.sessionUpdate === "tool_call_update" &&
          update.status === "in_progress" &&
          JSON.stringify(update).includes("acp-live")
        ) {
          steered = true;
          void server.handleMessage({
            jsonrpc: "2.0",
            id: 99,
            method: "session/steer",
            params: { sessionId, prompt: [{ type: "text", text: "Pivot now" }] },
          });
        }
      }
    });

    server = new AcpServer({
      sessionsRoot: path.join(base, "sessions"),
      input,
      output,
      factory: {
        createSession: ({ sessionId: sid, cwd: scwd, sessionDir }) =>
          new OnlyLoopsKernel({
            cwd: scwd,
            sessionDir,
            sessionId: sid,
            transport,
            defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
          }),
      },
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd } });
    sessionId = (messages.find((m) => m.id === 2)?.result as { sessionId: string }).sessionId;

    const t0 = Date.now();
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "Run long bash" }] },
    });
    expect(Date.now() - t0).toBeLessThan(3000);

    const toolDone = messages
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as { update: Record<string, unknown> }).update)
      .find((u) => u.sessionUpdate === "tool_call_update" && u.toolCallId === "call_acp_1" && u.status === "completed");

    expect(toolDone).toBeDefined();
    const rawOut = toolDone?.rawOutput as { detached?: boolean; jobId?: string; pid?: number; logPath?: string };
    expect(rawOut.detached).toBe(true);
    expect(rawOut.jobId).toMatch(/^job_[a-f0-9]{8}$/);
    expect(rawOut.pid).toBeGreaterThan(0);
    expect(rawOut.logPath).toBeTruthy();
    trackPid(rawOut.pid);
  });

  it("P1 regression: poll cursor updates never erase kernel exitCode 7 under interleaved writes (both orderings)", async () => {
    const base = makeTempDir("onlyloops-p1-race-");
    const sessionDir = path.join(base, "session");
    fs.mkdirSync(sessionDir, { recursive: true });
    const goFile = path.join(base, "go-exit-7");

    // Child prints phase-1, waits for goFile, prints phase-2, and exits with code 7
    const detachAc = new AbortController();
    const res = await runBashProcess({
      callId: "c_exit7",
      command: `node -e 'const fs=require("fs"); console.log("phase1"); const t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(goFile)})){ clearInterval(t); console.log("phase2"); process.exit(7); } }, 20);'`,
      cwd: base,
      sessionDir,
      timeoutSeconds: 30,
      maxOutputChars: 10000,
      env: process.env,
      detachSignal: detachAc.signal,
      onChunk(chunk) {
        if (chunk.includes("phase1")) detachAc.abort();
      },
    });
    expect(res.detached).toBe(true);
    trackPid(res.pid);

    const jobId = res.jobId!;
    const cursorPath = resolveJobCursorPath(sessionDir, jobId);

    // Ordering A: simulate a separate poll staging a temp cursor rename while child exits with code 7,
    // then completing the cursor rename AFTER the kernel persisted exitCode=7 in <jobId>.json.
    const stagedTmp = `${cursorPath}.paused.tmp`;
    fs.writeFileSync(stagedTmp, JSON.stringify({ lastReadOffset: res.outputOffset! + 7 }) + "\n", { mode: 0o600 });

    fs.writeFileSync(goFile, "go");
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const cur = readDetachedJob(sessionDir, jobId)!;
      if (cur.status === "exited" && cur.exitCode === 7) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const beforeResume = readDetachedJob(sessionDir, jobId)!;
    expect(beforeResume.status).toBe("exited");
    expect(beforeResume.exitCode).toBe(7);
    expect(beforeResume.finishedAt).toBeTruthy();

    // Resume the paused cursor rename -> must NOT clobber <jobId>.json exitCode=7 or finishedAt!
    fs.renameSync(stagedTmp, cursorPath);
    const afterResume = readDetachedJob(sessionDir, jobId)!;
    expect(afterResume.status).toBe("exited");
    expect(afterResume.exitCode).toBe(7);
    expect(afterResume.finishedAt).toBe(beforeResume.finishedAt);
    expect(afterResume.lastReadOffset).toBe(res.outputOffset! + 7);

    // Ordering B: poll updates cursor BEFORE a second job exits with code 7 -> kernel exit write must NOT roll back cursor!
    const goFile2 = path.join(base, "go-exit-7-b");
    const detachAc2 = new AbortController();
    const res2 = await runBashProcess({
      callId: "c_exit7_b",
      command: `node -e 'const fs=require("fs"); console.log("init"); setTimeout(()=>console.log("mid-output"), 80); const t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(goFile2)})){ clearInterval(t); process.exit(7); } }, 20);'`,
      cwd: base,
      sessionDir,
      timeoutSeconds: 30,
      maxOutputChars: 10000,
      env: process.env,
      detachSignal: detachAc2.signal,
      onChunk(chunk) {
        if (chunk.includes("init")) detachAc2.abort();
      },
    });
    expect(res2.detached).toBe(true);
    trackPid(res2.pid);

    const polledMid = await pollDetachedJob(sessionDir, res2.jobId!, { waitSeconds: 3 });
    expect(polledMid.output).toContain("mid-output");
    const cursorAfterMid = polledMid.nextOffset;
    expect(cursorAfterMid).toBeGreaterThan(res2.outputOffset!);

    fs.writeFileSync(goFile2, "go");
    const deadline2 = Date.now() + 3000;
    while (Date.now() < deadline2) {
      const cur = readDetachedJob(sessionDir, res2.jobId!)!;
      if (cur.status === "exited" && cur.exitCode === 7) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const final2 = readDetachedJob(sessionDir, res2.jobId!)!;
    expect(final2.status).toBe("exited");
    expect(final2.exitCode).toBe(7);
    expect(final2.lastReadOffset).toBe(cursorAfterMid);
    const pollFinal2 = await pollDetachedJob(sessionDir, res2.jobId!);
    expect(pollFinal2.output).toBe("");
  });

  it("P2 regression: retains incomplete UTF-8 across live polls, --wait, tiny --max-bytes, and across detach", async () => {
    const base = makeTempDir("onlyloops-p2-utf8-");
    const sessionDir = path.join(base, "session");
    fs.mkdirSync(sessionDir, { recursive: true });

    // 1. Split across detach boundary (child writes "pre" + byte 0xE4, waits past pollTimer tick, then steers/detaches, then writes 0xB8 0xAD + "post")
    const resumeDetachFile = path.join(base, "resume-detach");
    const detachAc = new AbortController();
    let sawPre = false;
    const detachedRes = await runBashProcess({
      callId: "c_utf8_detach",
      command: `node -e 'const fs=require("fs"); process.stdout.write(Buffer.from([0x70,0x72,0x65,0xe4])); const t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(resumeDetachFile)})){ clearInterval(t); process.stdout.write(Buffer.from([0xb8,0xad,0x70,0x6f,0x73,0x74])); process.exit(0); } }, 20);'`,
      cwd: base,
      sessionDir,
      timeoutSeconds: 30,
      maxOutputChars: 10000,
      env: process.env,
      detachSignal: detachAc.signal,
      onChunk(chunk) {
        if (!sawPre && chunk.includes("pre")) {
          sawPre = true;
          // Wait >70ms so pollTimer ticks at least once while byte 0xE4 is sitting at EOF before detach
          setTimeout(() => detachAc.abort(), 80);
        }
      },
    });
    expect(detachedRes.detached).toBe(true);
    trackPid(detachedRes.pid);
    expect(detachedRes.output).toContain("pre");
    expect(detachedRes.output).not.toContain("\uFFFD");
    // readPos must stop right before 0xE4 (byte index 3 = "pre".length)
    expect(detachedRes.outputOffset).toBe(3);

    // Poll while STILL running and ONLY 0xE4 is unread -> must return empty without advancing cursor!
    const pollPartial = await pollDetachedJob(sessionDir, detachedRes.jobId!);
    expect(pollPartial.output).toBe("");
    expect(pollPartial.nextOffset).toBe(3);

    // Start a --wait poll, then release 0xB8 0xAD + "post" after 120ms -> --wait must wait for complete "中" (not wake early on 0xE4!)
    setTimeout(() => fs.writeFileSync(resumeDetachFile, "go"), 120);
    const pollWaited = await pollDetachedJob(sessionDir, detachedRes.jobId!, { waitSeconds: 3 });
    expect(pollWaited.output).toBe("中post");
    expect(pollWaited.output).not.toContain("\uFFFD");

    // 2. Short --max-bytes=1 and --max-bytes=2 across multi-byte CJK (3B) + Emoji (4B) + ASCII must make forward progress without splitting chars
    const fullLog = path.join(base, "utf8-small.log");
    fs.writeFileSync(fullLog, "中🎉ok", "utf8");
    const jobsDir = path.join(sessionDir, "log", "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.writeFileSync(path.join(jobsDir, "job_11223344.json"), JSON.stringify({
      id: "job_11223344", pid: null, pgid: null, command: "echo", cwd: base, backend: "native",
      logPath: fullLog, detachedAtOffset: 0, lastReadOffset: 0,
      startedAt: new Date().toISOString(), detachedAt: new Date().toISOString(),
      status: "exited", exitCode: 0, signal: null, finishedAt: new Date().toISOString(),
    }));
    let assembled = "";
    for (let step = 0; step < 10; step++) {
      const chunk = await pollDetachedJob(sessionDir, "job_11223344", { maxBytes: 1 });
      expect(chunk.output).not.toContain("\uFFFD");
      assembled += chunk.output;
      if (!chunk.hasMore) break;
    }
    expect(assembled).toBe("中🎉ok");

    // 3. Truncated lone 0xE4 at EOF after process exits must flush (no infinite stall)
    const truncLog = path.join(base, "utf8-trunc.log");
    fs.writeFileSync(truncLog, Buffer.from([0xe4]));
    fs.writeFileSync(path.join(jobsDir, "job_55667788.json"), JSON.stringify({
      id: "job_55667788", pid: null, pgid: null, command: "echo", cwd: base, backend: "native",
      logPath: truncLog, detachedAtOffset: 0, lastReadOffset: 0,
      startedAt: new Date().toISOString(), detachedAt: new Date().toISOString(),
      status: "exited", exitCode: 1, signal: null, finishedAt: new Date().toISOString(),
    }));
    const flushed = await pollDetachedJob(sessionDir, "job_55667788");
    expect(flushed.nextOffset).toBe(1);
    expect(flushed.hasMore).toBe(false);
    expect(flushed.output).toBe("\uFFFD");
  });
});
