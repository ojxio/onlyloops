import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";

const cases = [
  ["acp", "SIGTERM"], ["acp", "SIGINT"], ["acp", "EOF"],
  ["daemon", "SIGTERM"], ["daemon", "SIGINT"],
] as const;

it.concurrent.each(cases)("persists the automatic job outcome after %s end_turn on %s", async (host, action) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ol-host-close-"));
  const sessions = path.join(cwd, "sessions");
  const marker = path.join(cwd, "marker");
  const args = { command: "echo ready; (sleep 14; echo late >marker; echo done) & wait", description: "Run slow job", yield_s: 1 };
  let calls = 0;
  const model = http.createServer((req, res) => {
    req.resume();
    const first = ++calls === 1;
    const message = first ? { role: "assistant", content: null, tool_calls: [
      { id: "job", type: "function", function: { name: "bash", arguments: JSON.stringify(args) } },
    ] } : { role: "assistant", content: "Finished turn" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message, finish_reason: first ? "tool_calls" : "stop" }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const addr = model.address();
  if (!addr || typeof addr === "string") throw new Error("No model port");
  fs.writeFileSync(path.join(cwd, "models.json"), JSON.stringify({ providers: { fixture: {
    api: "openai-chat", baseUrl: `http://127.0.0.1:${addr.port}/v1`, models: [{ id: "fixture-model" }],
  } } }));
  const child = spawn(process.execPath, [path.resolve("dist/cli.js"), host, "--sessions-dir", sessions,
    ...(host === "daemon" ? ["--port", "0"] : [])], {
    cwd, env: { PATH: process.env.PATH, HOME: cwd, ONLYLOOPS_HOME: cwd }, timeout: 22_000,
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let errors = "";
  child.stderr.on("data", chunk => { errors = (errors + chunk).slice(-2000); });
  async function read(id?: number) {
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error(`Host closed: ${errors}`);
      const msg = JSON.parse(line.value);
      if (id === undefined) return msg;
      if (msg.id !== id) continue;
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    }
  }
  let pgid: number | undefined;
  try {
    let sessionId: string;
    if (host === "acp") {
      const rpc = (id: number, method: string, params: object) => {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        return read(id);
      };
      sessionId = (await rpc(1, "session/new", { cwd })).sessionId;
      const result = await rpc(2, "session/prompt", { sessionId, prompt: [{ type: "text", text: "run" }] });
      expect(result.stopReason, errors).toBe("end_turn");
    } else {
      const { url, authToken } = await read();
      async function post(route: string, body: object) {
        const res = await fetch(url + route, { method: "POST", body: JSON.stringify(body),
          headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" } });
        if (!res.ok) throw new Error(await res.text());
        return res.json();
      }
      sessionId = (await post("/sessions", { cwd })).sessionId;
      expect((await post(`/sessions/${sessionId}/prompt`, { prompt: "run" })).stopReason).toBe("completed");
    }
    expect(calls).toBe(2);
    const dir = path.join(sessions, sessionId, "log/jobs");
    const [file] = fs.readdirSync(dir);
    // Read the raw record so PID reconciliation cannot hide a stale running state.
    const status = () => JSON.parse(fs.readFileSync(path.join(dir, file!), "utf8"));
    const job = status();
    pgid = job.pgid;
    expect(job.status).toBe("running");
    if (action === "EOF") child.stdin.end();
    else child.kill(action);
    expect(await exited).toEqual([0, null]);
    expect(status()).toMatchObject({ status: "exited", signal: "SIGKILL", finishedAt: expect.any(String),
      aborted: true, timedOut: false });
    pgid = undefined;
    await delay(Math.max(0, Date.parse(job.startedAt) + 15_000 - Date.now()));
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    if (pgid) { try { process.kill(-pgid, "SIGKILL"); } catch { /* already exited */ } }
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    model.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

async function startAutoDetachFixture(command: string) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ol-cli-close-"));
  const sessions = path.join(cwd, "sessions");
  const args = { command, description: "Run slow job", yield_s: 1 };
  let calls = 0;
  const model = http.createServer((req, res) => {
    req.resume();
    const first = ++calls === 1;
    const message = first ? { role: "assistant", content: null, tool_calls: [
      { id: "job", type: "function", function: { name: "bash", arguments: JSON.stringify(args) } },
    ] } : { role: "assistant", content: `Finished turn ${calls}` };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message, finish_reason: first ? "tool_calls" : "stop" }] }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const addr = model.address();
  if (!addr || typeof addr === "string") throw new Error("No model port");
  fs.writeFileSync(path.join(cwd, "models.json"), JSON.stringify({ providers: { fixture: {
    api: "openai-chat", baseUrl: `http://127.0.0.1:${addr.port}/v1`, models: [{ id: "fixture-model" }],
  } } }));
  const env = { PATH: process.env.PATH, HOME: cwd, ONLYLOOPS_HOME: cwd };
  return { cwd, sessions, env, model, getCalls: () => calls };
}

it.concurrent.each([["-p"], ["--feishu-json"]] as const)(
  "closes auto-detached jobs promptly after headless %s completion",
  async (mode) => {
    const { cwd, sessions, env, model, getCalls } = await startAutoDetachFixture(
      "echo ready; (sleep 14; echo late >marker; echo done) & wait",
    );
    const marker = path.join(cwd, "marker");
    const sessionId = `headless-${mode.replace(/[^a-z]/g, "")}`;
    const cliArgs = [path.resolve("dist/cli.js"), "--sessions-dir", sessions, "--session", sessionId, "-p", "run"];
    if (mode === "--feishu-json") cliArgs.push("--feishu-json");
    const started = Date.now();
    const child = spawn(process.execPath, cliArgs, { cwd, env, timeout: 12_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    let pgid: number | undefined;
    try {
      const [code, signal] = await once(child, "exit");
      expect([code, signal], stderr).toEqual([0, null]);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(getCalls()).toBe(2);
      if (mode === "--feishu-json") {
        expect(JSON.parse(stdout.trim())).toBeTruthy();
      } else {
        expect(stdout).toContain("Finished turn 2");
      }
      const dir = path.join(sessions, sessionId, "log/jobs");
      const [file] = fs.readdirSync(dir);
      const job = JSON.parse(fs.readFileSync(path.join(dir, file!), "utf8"));
      pgid = job.pgid;
      expect(job).toMatchObject({ status: "exited", signal: "SIGKILL", aborted: true, timedOut: false });
      pgid = undefined;
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      if (pgid) { try { process.kill(-pgid, "SIGKILL"); } catch { /* already exited */ } }
      if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
      model.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it.concurrent.each(["/exit", "EOF"] as const)(
  "keeps auto-detached jobs alive across REPL turns and cleans them up on %s",
  async (action) => {
    const { cwd, sessions, env, model } = await startAutoDetachFixture(
      "echo ready; (sleep 14; echo late >marker; echo done) & wait",
    );
    const marker = path.join(cwd, "marker");
    const sessionId = `repl-${action.replace(/[^a-z]/gi, "")}`;
    const child = spawn(process.execPath, [
      path.resolve("dist/cli.js"), "--sessions-dir", sessions, "--session", sessionId, "--no-net",
    ], { cwd, env, timeout: 15_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    let pgid: number | undefined;
    try {
      await vi.waitFor(() => expect(stdout).toContain("onlyloops> "), { timeout: 5000 });
      child.stdin.write("run\n");
      await vi.waitFor(() => expect(stdout).toContain("[meter] turn 2"), { timeout: 8000 });
      await vi.waitFor(() => expect(stdout.split("onlyloops> ").length).toBeGreaterThanOrEqual(3), { timeout: 5000 });
      const dir = path.join(sessions, sessionId, "log/jobs");
      const [file] = fs.readdirSync(dir);
      const readStatus = () => JSON.parse(fs.readFileSync(path.join(dir, file!), "utf8"));
      const duringRepl = readStatus();
      pgid = duringRepl.pgid;
      expect(duringRepl.status).toBe("running");
      // Second interactive turn must still see the background job alive.
      child.stdin.write("follow up\n");
      await vi.waitFor(() => expect(stdout).toContain("[meter] turn 3"), { timeout: 5000 });
      await vi.waitFor(() => expect(stdout.split("onlyloops> ").length).toBeGreaterThanOrEqual(4), { timeout: 5000 });
      expect(readStatus().status).toBe("running");

      const exited = once(child, "exit");
      const closeStart = Date.now();
      if (action === "EOF") child.stdin.end();
      else child.stdin.write("/exit\n");
      expect(await exited, stderr).toEqual([0, null]);
      expect(Date.now() - closeStart).toBeLessThan(6_000);
      expect(readStatus()).toMatchObject({ status: "exited", signal: "SIGKILL", aborted: true, timedOut: false });
      pgid = undefined;
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      if (pgid) { try { process.kill(-pgid, "SIGKILL"); } catch { /* already exited */ } }
      if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
      model.close();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);

it("finishes an in-flight piped REPL turn on early EOF before closing auto-detached jobs", async () => {
  const { cwd, sessions, env, model, getCalls } = await startAutoDetachFixture(
    "echo ready; (sleep 14; echo late >marker; echo done) & wait",
  );
  const marker = path.join(cwd, "marker");
  const sessionId = "repl-piped-eof";
  const child = spawn(process.execPath, [
    path.resolve("dist/cli.js"), "--sessions-dir", sessions, "--session", sessionId, "--no-net",
  ], { cwd, env, timeout: 15_000 });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  let pgid: number | undefined;
  try {
    const started = Date.now();
    child.stdin.end("run\n");
    expect(await once(child, "exit"), stderr).toEqual([0, null]);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(getCalls()).toBe(2);
    expect(stdout).toContain("[meter] turn 2");
    const dir = path.join(sessions, sessionId, "log/jobs");
    const [file] = fs.readdirSync(dir);
    const job = JSON.parse(fs.readFileSync(path.join(dir, file!), "utf8"));
    pgid = job.pgid;
    expect(job).toMatchObject({ status: "exited", signal: "SIGKILL", aborted: true, timedOut: false });
    pgid = undefined;
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    if (pgid) { try { process.kill(-pgid, "SIGKILL"); } catch { /* already exited */ } }
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    model.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it("cleans up auto-detached jobs and exits 143 when headless -p receives SIGTERM", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ol-cli-sigterm-"));
  const sessions = path.join(cwd, "sessions");
  const marker = path.join(cwd, "marker");
  const sessionId = "headless-sigterm";
  const args = { command: "echo ready; (sleep 14; echo late >marker; echo done) & wait", description: "Run slow job", yield_s: 1 };
  let calls = 0;
  const openRes: http.ServerResponse[] = [];
  const model = http.createServer((req, res) => {
    req.resume();
    if (++calls === 1) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: [
        { id: "job", type: "function", function: { name: "bash", arguments: JSON.stringify(args) } },
      ] }, finish_reason: "tool_calls" }] }));
      return;
    }
    // Hold turn 2 open while the auto-detached job is running so SIGTERM hits mid-run.
    openRes.push(res);
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const addr = model.address();
  if (!addr || typeof addr === "string") throw new Error("No model port");
  fs.writeFileSync(path.join(cwd, "models.json"), JSON.stringify({ providers: { fixture: {
    api: "openai-chat", baseUrl: `http://127.0.0.1:${addr.port}/v1`, models: [{ id: "fixture-model" }],
  } } }));
  const child = spawn(process.execPath, [
    path.resolve("dist/cli.js"), "--sessions-dir", sessions, "--session", sessionId, "-p", "run",
  ], { cwd, env: { PATH: process.env.PATH, HOME: cwd, ONLYLOOPS_HOME: cwd }, timeout: 15_000 });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  let pgid: number | undefined;
  try {
    const dir = path.join(sessions, sessionId, "log/jobs");
    await vi.waitFor(() => {
      expect(fs.existsSync(dir)).toBe(true);
      expect(fs.readdirSync(dir).length).toBeGreaterThan(0);
    }, { timeout: 6_000 });
    const [file] = fs.readdirSync(dir);
    const readStatus = () => JSON.parse(fs.readFileSync(path.join(dir, file!), "utf8"));
    pgid = readStatus().pgid;
    expect(readStatus().status).toBe("running");

    const exited = once(child, "exit");
    child.kill("SIGTERM");
    expect(await exited, stderr).toEqual([143, null]);
    expect(readStatus()).toMatchObject({ status: "exited", signal: "SIGKILL", aborted: true, timedOut: false });
    pgid = undefined;
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    for (const res of openRes) res.destroy();
    if (pgid) { try { process.kill(-pgid, "SIGKILL"); } catch { /* already exited */ } }
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    model.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

it("keeps auto-detached jobs alive across multiple ACP session/prompt turns until host close", async () => {
  const { cwd, sessions, env, model } = await startAutoDetachFixture(
    "echo ready; (sleep 14; echo late >marker; echo done) & wait",
  );
  const child = spawn(process.execPath, [path.resolve("dist/cli.js"), "acp", "--sessions-dir", sessions], {
    cwd, env, timeout: 15_000,
  });
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let errors = "";
  child.stderr.on("data", chunk => { errors = (errors + chunk).slice(-2000); });
  async function rpc(id: number, method: string, params: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error(`ACP closed: ${errors}`);
      const msg = JSON.parse(line.value);
      if (msg.id !== id) continue;
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    }
  }
  let pgid: number | undefined;
  try {
    const { sessionId } = await rpc(1, "session/new", { cwd });
    expect((await rpc(2, "session/prompt", { sessionId, prompt: [{ type: "text", text: "run" }] })).stopReason).toBe("end_turn");
    const dir = path.join(sessions, sessionId, "log/jobs");
    const [file] = fs.readdirSync(dir);
    const readStatus = () => JSON.parse(fs.readFileSync(path.join(dir, file!), "utf8"));
    pgid = readStatus().pgid;
    expect(readStatus().status).toBe("running");

    // Second prompt turn must not trigger onSessionClose or kill the background job.
    expect((await rpc(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: "next" }] })).stopReason).toBe("end_turn");
    expect(readStatus().status).toBe("running");

    child.stdin.end();
    expect(await exited).toEqual([0, null]);
    expect(readStatus()).toMatchObject({ status: "exited", signal: "SIGKILL", aborted: true, timedOut: false });
    pgid = undefined;
  } finally {
    if (pgid) { try { process.kill(-pgid, "SIGKILL"); } catch { /* already exited */ } }
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    model.close();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
