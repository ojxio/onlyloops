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
  ["daemon", "SIGTERM"], ["daemon", "SIGINT"], ["acp", "deadline"],
] as const;

it.concurrent.each(cases)("persists the automatic job outcome after %s end_turn on %s", async (host, action) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ol-host-close-"));
  const sessions = path.join(cwd, "sessions");
  const marker = path.join(cwd, "marker");
  const args = { command: "echo ready; (sleep 14; echo late >marker; echo done) & wait", description: "Run slow job", timeout_s: 12 };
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
    if (action === "deadline") {
      await vi.waitFor(() => expect(status().timedOut).toBe(true), { timeout: 4000 });
      child.kill("SIGTERM");
    } else if (action === "EOF") child.stdin.end();
    else child.kill(action);
    expect(await exited).toEqual([0, null]);
    expect(status()).toMatchObject({ status: "exited", signal: "SIGKILL", finishedAt: expect.any(String),
      aborted: action !== "deadline", timedOut: action === "deadline" });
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
