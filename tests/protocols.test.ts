import { spawn } from "node:child_process";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  AcpServer,
  createDiscoveryRouterModule,
  HttpModelTransport,
  OnlyLoopsDaemon,
  OnlyLoopsKernel,
  type ModelTransport,
  type ProviderConfig,
} from "../src/index.js";

const MOCK_PROVIDER: ProviderConfig = {
  id: "mock:proto",
  name: "Mock Proto",
  source: "custom",
  api: "openai-responses",
  baseUrl: "http://mock",
  authMode: "none",
  models: [{ id: "mock-model" }],
  defaultModel: "mock-model",
  priority: 100,
};

function makeEchoTransport(): ModelTransport {
  let step = 0;
  return {
    async complete(provider, req) {
      step += 1;
      if (step === 1) {
        return {
          text: "",
          toolCalls: [{ id: "tc_echo", name: "bash", arguments: { command: "echo proto_ok", description: "Print proto_ok" } }],
          usage: { inputTokens: 100, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 20 },
          stopReason: "tool_calls",
          providerId: provider.id,
          model: req.model,
        };
      }
      const reply = "protocol verified: proto_ok";
      req.onTextDelta?.(reply);
      return {
        text: reply,
        toolCalls: [],
        usage: { inputTokens: 150, cachedInputTokens: 100, cacheWriteTokens: 0, outputTokens: 15 },
        stopReason: "stop",
        providerId: provider.id,
        model: req.model,
      };
    },
  };
}

describe("ACP v1 protocol module", () => {
  it("passes standalone resource links to the model and replays references without reading the target", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-acp-link-"));
    const output = new PassThrough();
    const replies: string[] = [];
    output.on("data", (chunk) => replies.push(chunk.toString()));
    const seen: unknown[] = [];
    const server = new AcpServer({
      sessionsRoot: path.join(cwd, "sessions"), input: new PassThrough(), output,
      factory: {
        createSession: ({ sessionId, sessionDir }) => new OnlyLoopsKernel({
          cwd, sessionId, sessionDir, defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
          transport: {
            async complete(provider, req) {
              for (const item of req.items) if (item.type === "message" && item.role === "user") seen.push(item.content);
              return { text: "ok", toolCalls: [], stopReason: "stop", providerId: provider.id, model: req.model,
                usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } };
            },
          },
        }),
      },
    });
    const sessionId = "link-test";
    const call = (id: number, method: string, params: unknown) => server.handleMessage({ jsonrpc: "2.0", id, method, params });
    try {
      await call(1, "session/new", { cwd, mcpServers: [], _meta: { sessionId } });
      const link = { type: "resource_link", name: "notes\nfile", uri: "file:///missing/a%20b.md#L2",
        title: "Notes", description: "Read later", mimeType: "text/markdown", size: 0 };
      await call(2, "session/prompt", { sessionId, prompt: [{ ...link, _meta: { private: true }, text: "ignore" }] });
      expect(seen).toEqual([JSON.stringify(link)]);
      replies.length = 0;
      await call(3, "session/load", { cwd, sessionId, mcpServers: [] });
      const updates = replies.join("").trim().split("\n").map(line => JSON.parse(line).params?.update);
      expect(updates).toContainEqual({ sessionUpdate: "user_message_chunk", content: { type: "text", text: seen[0] } });
      for (const invalid of [{ ...link, uri: " " }, { ...link, name: undefined }]) {
        await call(4, "session/prompt", { sessionId, prompt: [{ type: "text", text: "before" }, invalid] });
        expect(JSON.parse(replies.at(-1)!).error?.code).toBe(-32602);
      }
      expect(seen).toHaveLength(1);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("handles initialize, session/new, session/prompt streaming, and session/load", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-acp-"));
    const cwd = path.join(base, "work");
    fs.mkdirSync(cwd, { recursive: true });

    const input = new PassThrough();
    const output = new PassThrough();
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf-8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) messages.push(JSON.parse(l) as Record<string, unknown>);
    });

    const server = new AcpServer({
      sessionsRoot: path.join(base, "sessions"),
      input,
      output,
      factory: {
        createSession: ({ sessionId, cwd: scwd, sessionDir }) =>
          new OnlyLoopsKernel({
            cwd: scwd,
            sessionDir,
            sessionId,
            transport: makeEchoTransport(),
            defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
          }),
      },
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const initResp = messages.find((m) => m.id === 1)?.result as Record<string, unknown>;
    expect(initResp.protocolVersion).toBe(1);
    expect(((initResp.agentCapabilities as Record<string, unknown>)._meta as Record<string, unknown>).steer).toBe(true);

    await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd } });
    const newResp = messages.find((m) => m.id === 2)?.result as { sessionId: string };
    expect(newResp.sessionId).toMatch(/^fl_/);

    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: newResp.sessionId, prompt: [{ type: "text", text: "run echo" }] },
    });
    const promptResp = messages.find((m) => m.id === 3)?.result as { stopReason: string };
    expect(promptResp.stopReason).toBe("end_turn");

    const updates = messages.filter((m) => m.method === "session/update");
    expect(updates.some((u) => ((u.params as Record<string, unknown>).update as Record<string, unknown>).sessionUpdate === "tool_call")).toBe(true);
    expect(updates.some((u) => ((u.params as Record<string, unknown>).update as Record<string, unknown>).sessionUpdate === "agent_message_chunk")).toBe(true);

    await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/load",
      params: { sessionId: newResp.sessionId, cwd },
    });
    expect((messages.find((m) => m.id === 4)?.result as { loaded: boolean }).loaded).toBe(true);
  });

  it("streams reasoning_delta as ACP agent_thought_chunk notifications and advertises thoughtChunk", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-acp-thought-"));
    const cwd = path.join(base, "work");
    fs.mkdirSync(cwd, { recursive: true });

    const input = new PassThrough();
    const output = new PassThrough();
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf-8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) messages.push(JSON.parse(l) as Record<string, unknown>);
    });

    let turn = 0;
    const thoughtTransport: ModelTransport = {
      async complete(provider, req) {
        turn += 1;
        if (turn === 1) {
          req.onReasoningDelta?.("Inspecting ");
          req.onReasoningDelta?.("");
          req.onReasoningDelta?.("workspace");
          return {
            text: "",
            toolCalls: [{ id: "call_t1", name: "bash", arguments: { command: "echo hi", description: "Say hi" } }],
            usage: { inputTokens: 20, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10 },
            stopReason: "tool_calls",
            providerId: provider.id,
            model: req.model,
          };
        }
        req.onReasoningDelta?.("Summarizing result");
        req.onTextDelta?.("Done: hi");
        return {
          text: "Done: hi",
          toolCalls: [],
          usage: { inputTokens: 30, cachedInputTokens: 10, cacheWriteTokens: 0, outputTokens: 12 },
          stopReason: "stop",
          providerId: provider.id,
          model: req.model,
        };
      },
    };

    const server = new AcpServer({
      sessionsRoot: path.join(base, "sessions"),
      input,
      output,
      factory: {
        createSession: ({ sessionId, cwd: scwd, sessionDir }) =>
          new OnlyLoopsKernel({
            cwd: scwd,
            sessionDir,
            sessionId,
            transport: thoughtTransport,
            defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
          }),
      },
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const initResp = messages.find((m) => m.id === 1)?.result as {
      agentCapabilities: { _meta: Record<string, unknown> };
    };
    expect(initResp.agentCapabilities._meta.thoughtChunk).toBe(true);

    await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd } });
    const sessionId = (messages.find((m) => m.id === 2)?.result as { sessionId: string }).sessionId;

    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "check" }] },
    });

    const updates = messages
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as { update: Record<string, unknown> }).update);
    const thoughtTexts = updates
      .filter((u) => u.sessionUpdate === "agent_thought_chunk")
      .map((u) => ((u.content as { text?: string })?.text ?? ""));
    expect(thoughtTexts).toEqual(["Inspecting ", "workspace", "Summarizing result"]);

    const kinds = updates.map((u) => String(u.sessionUpdate));
    expect(kinds.indexOf("agent_thought_chunk")).toBeLessThan(kinds.indexOf("tool_call"));
    expect(kinds.indexOf("tool_call")).toBeLessThan(kinds.lastIndexOf("agent_thought_chunk"));
    expect(kinds.lastIndexOf("agent_thought_chunk")).toBeLessThan(kinds.indexOf("agent_message_chunk"));
  });

  it("preserves rawOutput.blocked on blocked tool_end even when beforeBash throws an empty Error", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-acp-blocked-"));
    const cwd = path.join(base, "work");
    fs.mkdirSync(cwd, { recursive: true });

    const input = new PassThrough();
    const output = new PassThrough();
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf-8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) messages.push(JSON.parse(l) as Record<string, unknown>);
    });

    let turn = 0;
    const blockedTransport: ModelTransport = {
      async complete(provider, req) {
        turn += 1;
        if (turn === 1) {
          return {
            text: "",
            toolCalls: [
              { id: "call_empty_err", name: "bash", arguments: { command: "echo blocked-empty" } },
              { id: "call_with_reason", name: "bash", arguments: { command: "echo blocked-reason" } },
            ],
            usage: { inputTokens: 20, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10 },
            stopReason: "tool_calls",
            providerId: provider.id,
            model: req.model,
          };
        }
        return {
          text: "handled",
          toolCalls: [],
          usage: { inputTokens: 30, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 8 },
          stopReason: "stop",
          providerId: provider.id,
          model: req.model,
        };
      },
    };

    const server = new AcpServer({
      sessionsRoot: path.join(base, "sessions"),
      input,
      output,
      factory: {
        createSession: ({ sessionId, cwd: scwd, sessionDir }) =>
          new OnlyLoopsKernel({
            cwd: scwd,
            sessionDir,
            sessionId,
            transport: blockedTransport,
            defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
            modules: [
              {
                name: "test-guard",
                beforeBash(req) {
                  if (req.command.includes("blocked-empty")) throw new Error();
                  if (req.command.includes("blocked-reason")) return { allow: false, reason: "policy denied" };
                },
              },
            ],
          }),
      },
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd } });
    const sessionId = (messages.find((m) => m.id === 2)?.result as { sessionId: string }).sessionId;

    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "run blocked commands" }] },
    });

    const toolUpdates = messages
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as { update: Record<string, unknown> }).update)
      .filter((u) => u.sessionUpdate === "tool_call_update");

    const emptyErrUpdate = toolUpdates.find((u) => u.toolCallId === "call_empty_err");
    expect(emptyErrUpdate?.status).toBe("failed");
    expect(emptyErrUpdate?.rawOutput).toMatchObject({ blocked: true });
    expect("reason" in ((emptyErrUpdate?.rawOutput as Record<string, unknown>) ?? {})).toBe(false);

    const reasonUpdate = toolUpdates.find((u) => u.toolCallId === "call_with_reason");
    expect(reasonUpdate?.status).toBe("failed");
    expect(reasonUpdate?.rawOutput).toMatchObject({ blocked: true, reason: "policy denied" });
  });

  it("supports session/fork preserving transcript and model/effort config without mutating parent", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-acp-fork-"));
    const cwd = path.join(base, "work");
    const sessionsRoot = path.join(base, "sessions");
    fs.mkdirSync(cwd, { recursive: true });

    const input = new PassThrough();
    const output = new PassThrough();
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf-8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) messages.push(JSON.parse(l) as Record<string, unknown>);
    });

    const seenBySession = new Map<string, number>();
    const makeTransport = (sid: string): ModelTransport => ({
      async complete(provider, req) {
        const userCount = req.items.filter((i) => i.type === "message" && i.role === "user").length;
        seenBySession.set(sid, userCount);
        const reply = `[${sid}] users=${userCount} model=${req.model} effort=${req.reasoningEffort ?? "none"}`;
        req.onTextDelta?.(reply);
        return {
          text: reply,
          toolCalls: [],
          usage: { inputTokens: 25, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10 },
          stopReason: "stop",
          providerId: provider.id,
          model: req.model,
        };
      },
    });

    const server = new AcpServer({
      sessionsRoot,
      input,
      output,
      factory: {
        createSession: ({ sessionId, cwd: scwd, sessionDir }) => ({
          kernel: new OnlyLoopsKernel({
            cwd: scwd,
            sessionDir,
            sessionId,
            transport: makeTransport(sessionId),
            defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
          }),
          availableModels: ["mock-model", "alt-model"],
        }),
      },
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const initResp = messages.find((m) => m.id === 1)?.result as {
      agentCapabilities: { sessionCapabilities?: { fork?: Record<string, unknown> }; _meta: Record<string, unknown> };
    };
    expect(initResp.agentCapabilities.sessionCapabilities?.fork).toEqual({});
    expect(initResp.agentCapabilities._meta.fork).toBe(true);

    await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd } });
    const parentId = (messages.find((m) => m.id === 2)?.result as { sessionId: string }).sessionId;
    await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "session/set_model", params: { sessionId: parentId, modelId: "alt-model" } });
    await server.handleMessage({ jsonrpc: "2.0", id: 4, method: "session/set_config_option", params: { sessionId: parentId, configId: "reasoning_effort", value: "high" } });
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "session/prompt",
      params: { sessionId: parentId, prompt: [{ type: "text", text: "parent turn 1" }] },
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 6, method: "session/fork", params: { sessionId: parentId } });
    const forkResp = messages.find((m) => m.id === 6)?.result as {
      sessionId: string;
      forkedFrom: string;
      models: { currentModelId: string };
      configOptions: Array<{ id: string; currentValue: string }>;
    };
    expect(forkResp.sessionId).toMatch(/^fl_/);
    expect(forkResp.sessionId).not.toBe(parentId);
    expect(forkResp.forkedFrom).toBe(parentId);
    expect(forkResp.models.currentModelId).toBe("alt-model");
    expect(forkResp.configOptions.find((o) => o.id === "reasoning_effort")?.currentValue).toBe("high");

    await server.handleMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "session/prompt",
      params: { sessionId: forkResp.sessionId, prompt: [{ type: "text", text: "child turn 2" }] },
    });
    expect(seenBySession.get(forkResp.sessionId)).toBe(2);

    const parentTranscript = JSON.parse(fs.readFileSync(path.join(sessionsRoot, parentId, "transcript.json"), "utf-8")) as Array<{ content?: unknown }>;
    expect(JSON.stringify(parentTranscript)).not.toContain("child turn 2");
    expect(JSON.stringify(parentTranscript)).toContain("parent turn 1");

    await server.handleMessage({ jsonrpc: "2.0", id: 8, method: "session/fork", params: { sessionId: "fl_missing" } });
    expect((messages.find((m) => m.id === 8)?.error as { code: number }).code).toBe(-32004);
    await server.handleMessage({ jsonrpc: "2.0", id: 9, method: "session/fork", params: { sessionId: "../escape" } });
    expect((messages.find((m) => m.id === 9)?.error as { code: number }).code).toBe(-32602);
  });

  it("exclusively reserves requested child IDs across competing fork requests without deleting the winner", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-acp-fork-race-"));
    const cwd = path.join(base, "work");
    const sessionsRoot = path.join(base, "sessions");
    fs.mkdirSync(cwd, { recursive: true });

    const makeServer = () => {
      const input = new PassThrough();
      const output = new PassThrough();
      const messages: Array<Record<string, unknown>> = [];
      let buf = "";
      output.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf-8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) messages.push(JSON.parse(l) as Record<string, unknown>);
      });
      const server = new AcpServer({
        sessionsRoot,
        input,
        output,
        factory: {
          createSession: ({ sessionId, cwd: scwd, sessionDir }) =>
            new OnlyLoopsKernel({
              cwd: scwd,
              sessionDir,
              sessionId,
              transport: makeEchoTransport(),
              defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
            }),
        },
      });
      return { server, messages };
    };

    const a = makeServer();
    const b = makeServer();
    await a.server.handleMessage({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
    await b.server.handleMessage({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
    await a.server.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd } });
    const parentId = (a.messages.find((m) => m.id === 1)?.result as { sessionId: string }).sessionId;
    await a.server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: parentId, prompt: [{ type: "text", text: "parent turn" }] },
    });

    await Promise.all([
      a.server.handleMessage({
        jsonrpc: "2.0",
        id: 10,
        method: "session/fork",
        params: { sessionId: parentId, _meta: { sessionId: "shared_child_id" } },
      }),
      b.server.handleMessage({
        jsonrpc: "2.0",
        id: 20,
        method: "session/fork",
        params: { sessionId: parentId, _meta: { sessionId: "shared_child_id" } },
      }),
    ]);

    const resA = a.messages.find((m) => m.id === 10);
    const resB = b.messages.find((m) => m.id === 20);
    const successes = [resA, resB].filter((r) => r && "result" in r && r.result);
    const errors = [resA, resB].filter((r) => r && "error" in r && r.error);
    expect(successes).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect((errors[0]!.error as { code: number; message: string }).code).toBe(-32602);
    expect((errors[0]!.error as { code: number; message: string }).message).toMatch(/already exists/i);

    const childDir = path.join(sessionsRoot, "shared_child_id");
    expect(fs.existsSync(path.join(childDir, "meta.json"))).toBe(true);
    expect(fs.existsSync(path.join(childDir, "transcript.json"))).toBe(true);
    const childMeta = JSON.parse(fs.readFileSync(path.join(childDir, "meta.json"), "utf-8")) as {
      sessionId: string;
      forkedFrom: string;
    };
    expect(childMeta.sessionId).toBe("shared_child_id");
    expect(childMeta.forkedFrom).toBe(parentId);

    // Also exercise two independent OS processes racing on the same requested child ID when built.
    const distFork = path.resolve("dist/modules/protocol-acp/fork.js");
    if (fs.existsSync(distFork)) {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const execFileAsync = promisify(execFile);
      const workerCode = `
        import { pathToFileURL } from "node:url";
        const { forkSessionStorage } = await import(pathToFileURL(process.argv[1]).href);
        try {
          const res = forkSessionStorage({
            sessionsRoot: process.argv[2],
            sourceSessionId: process.argv[3],
            requestedSessionId: "proc_race_child",
          });
          console.log(JSON.stringify({ ok: true, sessionId: res.sessionId }));
        } catch (err) {
          console.log(JSON.stringify({ ok: false, code: err?.code, message: err?.message }));
        }
      `;
      const [p1, p2] = await Promise.all([
        execFileAsync(process.execPath, ["--input-type=module", "-e", workerCode, distFork, sessionsRoot, parentId]),
        execFileAsync(process.execPath, ["--input-type=module", "-e", workerCode, distFork, sessionsRoot, parentId]),
      ]);
      const outcomes = [JSON.parse(p1.stdout.trim()), JSON.parse(p2.stdout.trim())] as Array<{
        ok: boolean;
        code?: number;
        message?: string;
      }>;
      expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
      expect(outcomes.filter((o) => !o.ok && o.code === -32602)).toHaveLength(1);
      expect(fs.existsSync(path.join(sessionsRoot, "proc_race_child", "meta.json"))).toBe(true);
      expect(fs.existsSync(path.join(sessionsRoot, "proc_race_child", "transcript.json"))).toBe(true);
    }
  });

  it("supports session/steer during an active prompt and rejects idle or unknown sessions safely", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-acp-steer-"));
    const cwd = path.join(base, "work");
    fs.mkdirSync(cwd, { recursive: true });

    let releaseTurn1!: () => void;
    let notifyTurn1Started!: () => void;
    const waitTurn1Started = new Promise<void>((r) => { notifyTurn1Started = r; });
    const turn1Gate = new Promise<void>((r) => { releaseTurn1 = r; });

    const seenUserMessages: string[][] = [];
    let callCount = 0;
    const steerTransport: ModelTransport = {
      async complete(provider, req) {
        callCount += 1;
        seenUserMessages.push(
          req.items
            .filter((i): i is Extract<typeof i, { type: "message" }> => i.type === "message" && i.role === "user")
            .map((i) => (typeof i.content === "string" ? i.content : "")),
        );
        if (callCount === 1) {
          notifyTurn1Started();
          await turn1Gate;
          req.onTextDelta?.("draft before steer");
          return {
            text: "draft before steer",
            toolCalls: [],
            usage: { inputTokens: 80, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 10 },
            stopReason: "stop",
            providerId: provider.id,
            model: req.model,
          };
        }
        const reply = "final after steer";
        req.onTextDelta?.(reply);
        return {
          text: reply,
          toolCalls: [],
          usage: { inputTokens: 120, cachedInputTokens: 60, cacheWriteTokens: 0, outputTokens: 12 },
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
    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf-8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) messages.push(JSON.parse(l) as Record<string, unknown>);
    });

    const server = new AcpServer({
      sessionsRoot: path.join(base, "sessions"),
      input,
      output,
      factory: {
        createSession: ({ sessionId, cwd: scwd, sessionDir }) =>
          new OnlyLoopsKernel({
            cwd: scwd,
            sessionDir,
            sessionId,
            transport: steerTransport,
            defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
          }),
      },
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd } });
    const sessionId = (messages.find((m) => m.id === 1)?.result as { sessionId: string }).sessionId;

    // Unknown session returns -32004
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/steer",
      params: { sessionId: "fl_missing", message: "hello" },
    });
    expect((messages.find((m) => m.id === 2)?.error as { code: number }).code).toBe(-32004);

    // Idle session returns steered: false without queueing stale steer
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/steer",
      params: { sessionId, message: "should not queue while idle" },
    });
    expect(messages.find((m) => m.id === 3)?.result).toEqual({ steered: false, active: false });

    // Start prompt, then steer while turn 1 is in flight
    const promptPromise = server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "initial task" }] },
    });
    await waitTurn1Started;

    // Concurrent session/prompt on the same active session is rejected cleanly
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "session/prompt",
      params: { sessionId, prompt: [{ type: "text", text: "concurrent" }] },
    });
    expect((messages.find((m) => m.id === 5)?.error as { code: number }).code).toBe(-32009);

    const link = { type: "resource_link", name: "doc", uri: "project://docs/a" };
    const correction = `change course now\n${JSON.stringify(link)}`;
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "session/steer",
      params: { sessionId, prompt: [{ type: "text", text: "change course now" }, link] },
    });
    expect(messages.find((m) => m.id === 6)?.result).toEqual({ steered: true, active: true });

    releaseTurn1();
    await promptPromise;

    const promptResp = messages.find((m) => m.id === 4)?.result as {
      stopReason: string;
      _meta: { turns: number; usage: { inputTokens: number; outputTokens: number } };
    };
    expect(promptResp.stopReason).toBe("end_turn");
    expect(promptResp._meta.turns).toBe(2);
    expect(promptResp._meta.usage.inputTokens).toBe(200);
    expect(seenUserMessages).toEqual([
      ["initial task"],
      ["initial task", correction],
    ]);

    const updates = messages
      .filter((m) => m.method === "session/update")
      .map((m) => (m.params as { update: Record<string, unknown> }).update);
    expect(updates.some((u) => u.sessionUpdate === "user_message_chunk" && (u.content as { text: string }).text === correction)).toBe(true);
    expect(updates.some((u) => u.sessionUpdate === "agent_message_chunk" && (u.content as { text: string }).text === "final after steer")).toBe(true);
  });
  it("supports session/set_model, session/set_config_option, and live model/effort updates", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-acp-cfg-"));
    const cwd = path.join(base, "work");
    fs.mkdirSync(cwd, { recursive: true });

    const seenRequests: Array<{ model: string; reasoningEffort?: string }> = [];
    const transport: ModelTransport = {
      async complete(_provider, req) {
        seenRequests.push({ model: req.model, reasoningEffort: req.reasoningEffort });
        req.onTextDelta?.(`ok:${req.model}:${req.reasoningEffort ?? "default"}`);
        return {
          text: `ok:${req.model}:${req.reasoningEffort ?? "default"}`,
          toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 },
          stopReason: "stop",
        };
      },
    };

    const output = new PassThrough();
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    output.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf-8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) if (l.trim()) messages.push(JSON.parse(l) as Record<string, unknown>);
    });

    const server = new AcpServer({
      sessionsRoot: path.join(base, "sessions"),
      input: new PassThrough(),
      output,
      availableModels: () => [
        { modelId: "model-alpha", name: "Model Alpha" },
        { modelId: "model-beta", name: "Model Beta" },
      ],
      factory: {
        createSession: ({ sessionId, cwd: scwd, sessionDir }) =>
          new OnlyLoopsKernel({
            cwd: scwd,
            sessionDir,
            sessionId,
            requestedModel: "model-alpha",
            reasoningEffort: "medium",
            transport,
            defaultTarget: { provider: MOCK_PROVIDER, model: "mock-default" },
          }),
      },
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const initResp = messages.find((m) => m.id === 1)?.result as {
      agentCapabilities: { _meta: Record<string, unknown> };
    };
    expect(initResp.agentCapabilities._meta).toMatchObject({
      steer: true,
      setModel: true,
      setConfigOption: true,
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd } });
    const newResp = messages.find((m) => m.id === 2)?.result as {
      sessionId: string;
      models: { currentModelId: string; availableModels: Array<{ modelId: string }> };
      configOptions: Array<{ id: string; currentValue: string }>;
    };
    expect(newResp.models.currentModelId).toBe("model-alpha");
    expect(newResp.models.availableModels.map((m) => m.modelId)).toEqual(["auto", "model-alpha", "model-beta"]);
    expect(newResp.configOptions.find((c) => c.id === "model")?.currentValue).toBe("model-alpha");
    expect(newResp.configOptions.find((c) => c.id === "reasoning_effort")?.currentValue).toBe("medium");

    // Turn 1 uses initial model + reasoningEffort
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: newResp.sessionId, prompt: [{ type: "text", text: "first" }] },
    });
    expect(seenRequests[0]).toEqual({ model: "model-alpha", reasoningEffort: "medium" });

    // Hot-switch model via session/set_model
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/set_model",
      params: { sessionId: newResp.sessionId, modelId: "model-beta" },
    });
    const setModelResp = messages.find((m) => m.id === 4)?.result as {
      modelId: string;
      configOptions: Array<{ id: string; currentValue: string }>;
    };
    expect(setModelResp.modelId).toBe("model-beta");
    expect(setModelResp.configOptions.find((c) => c.id === "model")?.currentValue).toBe("model-beta");

    // Hot-switch reasoning effort via session/set_config_option
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "session/set_config_option",
      params: { sessionId: newResp.sessionId, configId: "reasoning_effort", value: "high" },
    });
    const setEffortResp = messages.find((m) => m.id === 5)?.result as {
      configOptions: Array<{ id: string; currentValue: string }>;
    };
    expect(setEffortResp.configOptions.find((c) => c.id === "reasoning_effort")?.currentValue).toBe("high");

    // Invalid reasoning_effort returns -32602 and leaves state intact
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "session/set_config_option",
      params: { sessionId: newResp.sessionId, configId: "reasoning_effort", value: "ultra" },
    });
    const invalidErr = messages.find((m) => m.id === 6)?.error as { code: number; message: string };
    expect(invalidErr.code).toBe(-32602);
    expect(invalidErr.message).toContain("low, medium, high");

    // Turn 2 runs with hot-switched model-beta + high
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "session/prompt",
      params: { sessionId: newResp.sessionId, prompt: [{ type: "text", text: "second" }] },
    });
    expect(seenRequests[1]).toEqual({ model: "model-beta", reasoningEffort: "high" });

    // Switch back to auto model + default (cleared) effort via session/set_config_option
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 8,
      method: "session/set_config_option",
      params: { sessionId: newResp.sessionId, configId: "model", value: "auto" },
    });
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 9,
      method: "session/set_config_option",
      params: { sessionId: newResp.sessionId, configId: "reasoning_effort", value: "default" },
    });
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "session/prompt",
      params: { sessionId: newResp.sessionId, prompt: [{ type: "text", text: "third" }] },
    });
    expect(seenRequests[2]).toEqual({ model: "mock-default", reasoningEffort: undefined });

    const configUpdates = messages.filter(
      (m) =>
        m.method === "session/update" &&
        ((m.params as Record<string, unknown>).update as Record<string, unknown>).sessionUpdate === "config_option_update",
    );
    expect(configUpdates.length).toBeGreaterThanOrEqual(4);

    fs.rmSync(base, { recursive: true, force: true });
  });
  it("preserves provider pin, routes advertised models to serving provider, keeps Auto selected, validates catalog, persists across session/load, and sends Anthropic thinking", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-acp-model-"));
    const cwd = path.join(base, "work");
    const sessionsRoot = path.join(base, "sessions");
    fs.mkdirSync(cwd, { recursive: true });

    const providerA: ProviderConfig = {
      id: "prov-a",
      name: "Provider A",
      source: "env",
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:1/v1",
      authMode: "api_key",
      apiKey: "k-a",
      defaultModel: "model-a",
      models: [{ id: "model-a", name: "Model A" }],
      priority: 100,
    };
    const providerB: ProviderConfig = {
      id: "prov-b",
      name: "Provider B",
      source: "env",
      api: "openai-responses",
      baseUrl: "http://127.0.0.1:2/v1",
      authMode: "api_key",
      apiKey: "k-b",
      defaultModel: "model-b",
      models: [{ id: "model-b", name: "Model B" }],
      priority: 90,
    };

    const routedCalls: Array<{ providerId: string; model: string; effort?: string }> = [];
    const mockTransport: ModelTransport = {
      async complete(provider, req) {
        routedCalls.push({ providerId: provider.id, model: req.model, effort: req.reasoningEffort });
        req.onTextDelta?.(`${provider.id}:${req.model}:${req.reasoningEffort ?? "default"}`);
        return {
          text: `${provider.id}:${req.model}:${req.reasoningEffort ?? "default"}`,
          toolCalls: [],
          usage: { inputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
          stopReason: "stop",
        };
      },
    };

    const makeServer = (pinnedProviderId?: string) => {
      const output = new PassThrough();
      const messages: Array<Record<string, unknown>> = [];
      let buf = "";
      output.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf-8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) messages.push(JSON.parse(l) as Record<string, unknown>);
      });
      const server = new AcpServer({
        sessionsRoot,
        input: new PassThrough(),
        output,
        factory: {
          createSession: ({ sessionId, cwd: scwd, sessionDir }) => {
            const routerMod = createDiscoveryRouterModule({ providers: [providerA, providerB] });
            const kernel = new OnlyLoopsKernel({
              cwd: scwd,
              sessionDir,
              sessionId,
              requestedProviderId: pinnedProviderId,
              transport: mockTransport,
              modules: [routerMod],
            });
            const scoped = pinnedProviderId
              ? [providerA, providerB].filter((p) => p.id === pinnedProviderId)
              : [providerA, providerB];
            const availableModels = scoped.flatMap((p) => p.models.map((m) => ({ modelId: m.id, name: m.name })));
            return { kernel, availableModels };
          },
        },
      });
      return { server, messages };
    };

    // 1. Unpinned session: Auto resolves to provider A, keeps "auto" selected, then switching to model-b routes to provider B!
    const s1 = makeServer(undefined);
    await s1.server.handleMessage({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd } });
    const new1 = s1.messages.find((m) => m.id === 1)?.result as {
      sessionId: string;
      models: { currentModelId: string; availableModels: Array<{ modelId: string }> };
      configOptions: Array<{ id: string; currentValue: string; options: Array<{ value: string }> }>;
    };
    expect(new1.models.currentModelId).toBe("auto");
    const effortOpt = new1.configOptions.find((c) => c.id === "reasoning_effort")!;
    expect(effortOpt.currentValue).toBe("default");
    expect(effortOpt.options.map((o) => o.value)).toEqual(["default", "low", "medium", "high"]);

    // Turn 1 in Auto mode -> resolves to prov-a / model-a, config_option_update keeps currentValue="auto" & reports _meta.resolvedModel
    await s1.server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: { sessionId: new1.sessionId, prompt: [{ type: "text", text: "t1" }] },
    });
    expect(routedCalls[0]).toEqual({ providerId: "prov-a", model: "model-a", effort: undefined });
    const resolvedUpdate = s1.messages.find(
      (m) =>
        m.method === "session/update" &&
        ((m.params as Record<string, unknown>).update as Record<string, unknown>).sessionUpdate === "config_option_update",
    );
    const upd = ((resolvedUpdate?.params as Record<string, unknown>).update as Record<string, unknown>);
    expect((upd._meta as Record<string, unknown>).resolvedModel).toBe("model-a");
    expect((upd.configOptions as Array<{ id: string; currentValue: string }>).find((c) => c.id === "model")?.currentValue).toBe("auto");

    // Reject unknown model in catalog without mutating state
    await s1.server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_config_option",
      params: { sessionId: new1.sessionId, configId: "model", value: "nonexistent-model" },
    });
    expect((s1.messages.find((m) => m.id === 3)?.error as { code: number }).code).toBe(-32602);

    // Switch to model-b (only served by prov-b) + effort high -> MUST route to prov-b, NOT sticky prov-a!
    await s1.server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "session/set_model",
      params: { sessionId: new1.sessionId, modelId: "model-b" },
    });
    await s1.server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "session/set_config_option",
      params: { sessionId: new1.sessionId, configId: "reasoning_effort", value: "high" },
    });
    await s1.server.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "session/prompt",
      params: { sessionId: new1.sessionId, prompt: [{ type: "text", text: "t2" }] },
    });
    expect(routedCalls[1]).toEqual({ providerId: "prov-b", model: "model-b", effort: "high" });

    // 2. Reload same session on a fresh AcpServer instance -> restores persisted model-b + high!
    const s2 = makeServer(undefined);
    await s2.server.handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "session/load",
      params: { sessionId: new1.sessionId, cwd },
    });
    const loadResp = s2.messages.find((m) => m.id === 10)?.result as {
      models: { currentModelId: string };
      configOptions: Array<{ id: string; currentValue: string }>;
    };
    expect(loadResp.models.currentModelId).toBe("model-b");
    expect(loadResp.configOptions.find((c) => c.id === "reasoning_effort")?.currentValue).toBe("high");
    await s2.server.handleMessage({
      jsonrpc: "2.0",
      id: 11,
      method: "session/prompt",
      params: { sessionId: new1.sessionId, prompt: [{ type: "text", text: "t3" }] },
    });
    expect(routedCalls[2]).toEqual({ providerId: "prov-b", model: "model-b", effort: "high" });

    // 3. Provider-pinned session: changing model or resetting to auto preserves pinned provider prov-b!
    const sPinned = makeServer("prov-b");
    await sPinned.server.handleMessage({ jsonrpc: "2.0", id: 20, method: "session/new", params: { cwd } });
    const pinSid = (sPinned.messages.find((m) => m.id === 20)?.result as { sessionId: string }).sessionId;
    await sPinned.server.handleMessage({
      jsonrpc: "2.0",
      id: 21,
      method: "session/set_model",
      params: { sessionId: pinSid, modelId: "model-b" },
    });
    await sPinned.server.handleMessage({
      jsonrpc: "2.0",
      id: 22,
      method: "session/set_model",
      params: { sessionId: pinSid, modelId: "auto" },
    });
    await sPinned.server.handleMessage({
      jsonrpc: "2.0",
      id: 23,
      method: "session/prompt",
      params: { sessionId: pinSid, prompt: [{ type: "text", text: "t-pinned" }] },
    });
    expect(routedCalls[3]).toEqual({ providerId: "prov-b", model: "model-b", effort: undefined });

    // 4. Anthropic Messages transport sends thinking.budget_tokens when reasoningEffort is set
    let anthropicBody: Record<string, unknown> | undefined;
    const mockAnthropic = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      anthropicBody = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }));
    });
    await new Promise<void>((r) => mockAnthropic.listen(0, "127.0.0.1", r));
    const addr = mockAnthropic.address() as AddressInfo;
    try {
      const httpTransport = new HttpModelTransport();
      await httpTransport.complete(
        {
          id: "anth",
          name: "Anthropic",
          source: "env",
          api: "anthropic-messages",
          baseUrl: `http://127.0.0.1:${addr.port}`,
          authMode: "api_key",
          apiKey: "test-key",
          models: [],
          priority: 100,
        },
        {
          systemPrompt: "sys",
          items: [{ type: "message", role: "user", content: "hi" }],
          tools: [],
          model: "claude-sonnet-4-5",
          reasoningEffort: "high",
        },
      );
      expect(anthropicBody?.thinking).toEqual({ type: "enabled", budget_tokens: 16384 });
      expect(Number(anthropicBody?.max_tokens)).toBeGreaterThan(16384);
    } finally {
      await new Promise<void>((r) => mockAnthropic.close(() => r()));
    }

    fs.rmSync(base, { recursive: true, force: true });
  });
});

describe("Daemon-first App-Server module", () => {
  it("serves authenticated REST/RPC endpoints and streams live SSE events over TCP and Unix socket", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-daemon-"));
    const cwd = path.join(base, "work");
    fs.mkdirSync(cwd, { recursive: true });

    const daemon = new OnlyLoopsDaemon({
      sessionsRoot: path.join(base, "sessions"),
      authToken: "test-daemon-token",
      factory: {
        createSession: ({ sessionId, cwd: scwd, sessionDir }) =>
          new OnlyLoopsKernel({
            cwd: scwd,
            sessionDir,
            sessionId,
            transport: makeEchoTransport(),
            defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
          }),
      },
    });

    const { url } = await daemon.listenTcp(0);
    try {
      // Unauthenticated request must return 401
      const unauth = await fetch(`${url}/sessions`);
      expect(unauth.status).toBe(401);

      const headers = { authorization: "Bearer test-daemon-token", "content-type": "application/json" };

      // Create session via RPC
      const rpcRes = await fetch(`${url}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sessions.create", params: { cwd } }),
      });
      const rpcJson = (await rpcRes.json()) as { result: { sessionId: string } };
      const sessionId = rpcJson.result.sessionId;
      expect(sessionId).toMatch(/^fl_/);

      // Run prompt
      const promptRes = await fetch(`${url}/sessions/${sessionId}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "say hello" }),
      });
      expect(promptRes.status).toBe(200);
      const runResult = (await promptRes.json()) as { text: string; stopReason: string };
      expect(runResult.stopReason).toBe("completed");
      expect(runResult.text).toContain("proto_ok");

      // Verify sessions list reflects updated turn count and status
      const listRes = await fetch(`${url}/sessions`, { headers });
      const listJson = (await listRes.json()) as { sessions: Array<{ sessionId: string; status: string; turns: number }> };
      expect(listJson.sessions[0]?.status).toBe("done");
      expect(listJson.sessions[0]?.turns).toBe(2);
    } finally {
      await daemon.close();
    }

    // Verify Unix Domain Socket binding works as well
    const sockPath = path.join(base, "onlyloops.sock");
    const unixDaemon = new OnlyLoopsDaemon({
      sessionsRoot: path.join(base, "sessions-unix"),
      authToken: "unix-token",
      factory: {
        createSession: ({ sessionId, cwd: scwd, sessionDir }) =>
          new OnlyLoopsKernel({
            cwd: scwd,
            sessionDir,
            sessionId,
            transport: makeEchoTransport(),
            defaultTarget: { provider: MOCK_PROVIDER, model: "mock-model" },
          }),
      },
    });
    await unixDaemon.listenUnix(sockPath);
    try {
      const healthBody = await new Promise<string>((resolve, reject) => {
        const req = http.request({ socketPath: sockPath, path: "/health", method: "GET" }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => resolve(data));
        });
        req.on("error", reject);
        req.end();
      });
      expect(JSON.parse(healthBody)).toEqual({ ok: true, sessions: 0 });
    } finally {
      await unixDaemon.close();
    }
  });
});

describe("daemon CLI bash environment", () => {
  it("injects the scoped session environment and masks the token before publishing output", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-env-"));
    let toolOutput: string | undefined;
    const model = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { input } = JSON.parse(Buffer.concat(chunks).toString());
      toolOutput = input.find((item: { type: string }) => item.type === "function_call_output")?.output;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(toolOutput === undefined ? { output: [{
        type: "function_call", name: "bash", call_id: "read-env",
        arguments: { command: 'printf "%s|%s|%s|" "$ONLYLOOPS_DAEMON_URL" "$ONLYLOOPS_SESSION_ID" "$ONLYLOOPS_DAEMON_TOKEN"; cat "$ONLYLOOPS_SESSION/runtime.json"' },
      }] } : { output_text: "done" }));
    });
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    const address = model.address() as AddressInfo;
    const proc = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", "daemon", "--port=0", "--sessions-dir", dir], {
      env: { PATH: process.env.PATH, HOME: dir, OPENAI_BASE_URL: `http://127.0.0.1:${address.port}`, OPENAI_API_KEY: "test-provider-key" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = once(proc, "exit");
    try {
      const lines = createInterface({ input: proc.stdout });
      const [line] = await Promise.race([once(lines, "line"), exited.then(() => { throw new Error("Daemon exited before listening"); })]);
      const { url, authToken } = JSON.parse(line);
      const headers = { authorization: `Bearer ${authToken}` };
      const created = await fetch(`${url}/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: dir }) });
      expect(created.status).toBe(201);
      const { sessionId } = await created.json();
      const base = `${url}/sessions/${sessionId}`;
      const turn = await fetch(`${base}/prompt`, { method: "POST", headers, body: JSON.stringify({ prompt: "Inspect the session environment" }) });
      expect((await turn.json()).text).toBe("done");
      expect(toolOutput).toContain("|||");
      expect(toolOutput).toContain(url);
      expect(toolOutput).toContain(sessionId);
      expect(toolOutput).toContain("[REDACTED:secret]");
      const events = await fetch(`${base}/events`, { headers });
      const reader = events.body!.getReader();
      let text = "";
      try {
        while (!text.includes("event: tool_end")) {
          const chunk = await reader.read();
          if (chunk.done) break;
          text += new TextDecoder().decode(chunk.value);
        }
        expect(text).toContain("event: tool_end");
        expect(text).not.toContain("event: tool_delta");
      } finally { await reader.cancel(); }
    } finally {
      proc.kill(); await exited;
      await new Promise<void>(resolve => model.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
