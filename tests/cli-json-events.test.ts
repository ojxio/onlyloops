import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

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

async function startMockResponsesServer(): Promise<{ url: string }> {
  let reqCount = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      reqCount += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (reqCount === 1) {
        const call = {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "bash",
          arguments: JSON.stringify({ command: "printf 'alpha\\n'; sleep 0.08; printf 'beta\\n'", description: "emit two lines" }),
        };
        const events = [
          { type: "response.reasoning_summary_text.delta", delta: "thinking step 1" },
          { type: "response.output_item.added", item: { ...call, arguments: "" } },
          { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: call.arguments },
          { type: "response.output_item.done", item: call },
          {
            type: "response.completed",
            response: {
              status: "completed",
              output: [call],
              usage: { input_tokens: 40, output_tokens: 12, input_tokens_details: { cached_tokens: 0 } },
            },
          },
        ];
        for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }

      const events = [
        { type: "response.reasoning_summary_text.delta", delta: "finalizing" },
        { type: "response.output_text.delta", delta: "All " },
        { type: "response.output_text.delta", delta: "done." },
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "All done." }] }],
            usage: { input_tokens: 60, output_tokens: 8, input_tokens_details: { cached_tokens: 20 } },
          },
        },
      ];
      for (const ev of events) res.write(`data: ${JSON.stringify(ev)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
  return { url: `http://127.0.0.1:${addr.port}/v1` };
}

describe("headless --json event stream", () => {
  it("omits text_delta, reasoning_delta, and tool_delta while preserving lifecycle events", async () => {
    const cliPath = path.resolve("dist/cli.js");
    const { url } = await startMockResponsesServer();
    const home = makeTempDir("onlyloops-json-home-");
    const workdir = makeTempDir("onlyloops-json-cwd-");

    fs.writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({
        providers: {
          mock: {
            name: "Mock Responses",
            baseUrl: url,
            api: "openai-responses",
            apiKey: "test-key",
            models: [{ id: "mock-model", name: "Mock Model", api: "openai-responses", reasoning: true }],
          },
        },
      }),
    );

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        cliPath,
        "-p", "run the command and finish",
        "--json",
        "--provider", "mock",
        "--model", "mock-model",
        "--cwd", workdir,
        "--sessions-dir", path.join(home, "sessions"),
        "--no-extensions",
        "--no-project-agents",
      ],
      {
        env: { ...process.env, ONLYLOOPS_HOME: home },
        encoding: "utf-8",
        timeout: 20_000,
      },
    );

    const events = stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; text?: string; result?: { output?: string } });

    const types = events.map((ev) => ev.type);
    expect(types).toContain("session_start");
    expect(types).toContain("turn_start");
    expect(types).toContain("tool_start");
    expect(types).toContain("tool_end");
    expect(types).toContain("turn_end");

    expect(types).not.toContain("text_delta");
    expect(types).not.toContain("reasoning_delta");
    expect(types).not.toContain("tool_delta");

    const toolEnd = events.find((ev) => ev.type === "tool_end");
    expect(toolEnd?.result?.output).toContain("alpha\nbeta");

    const finalTurn = events.filter((ev) => ev.type === "turn_end").at(-1);
    expect(finalTurn?.text).toBe("All done.");
  });
});
