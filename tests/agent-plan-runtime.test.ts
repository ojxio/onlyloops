import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OnlyLoopsKernel } from "../src/core/kernel.js";
import { AuthStorage, discoverLocalProviders, logoutProvider, ProviderRouter } from "../src/modules/discovery-router/index.js";
import { agentPlanFile, authorizeAgentPlan, normalizeAgentPlanLink } from "../src/modules/discovery-router/agent-plan.js";
import { HttpModelTransport } from "../src/providers/http-transport.js";

let home: string;
let store: AuthStorage;
let file: string;
const discover = () => discoverLocalProviders({ onlyloopsHome: home, env: {} });
const request = { model: "agent-plan/new", systemPrompt: "test", items: [], tools: [] };
const event = (delta: object, finish_reason?: string) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;
const partial = event({ content: "partial" });
const done = "data: [DONE]\n\n";

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-agent-plan-"));
  store = new AuthStorage({ onlyloopsHome: home });
  file = agentPlanFile(store.authPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(file), "package.json"), '{"type":"module"}');
  fs.writeFileSync(file, `
    import fs from "node:fs";
    const home = ${JSON.stringify(home)};
    export async function AgentPlanPlugin() {
      return {
        provider: { id: "agent-plan", async models() { return [{ id: "new" }]; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            if (fs.existsSync(home + "/wait")) return {
              method: "auto", url: "https://example.invalid/authorize",
              callback: () => new Promise(() => fs.writeFileSync(home + "/waiting", "")),
              cancel: () => fs.writeFileSync(home + "/cancelled", ""),
            };
            return { method: "auto", callback: async () => ({ type: "success", key: "local" }) };
          }}],
          async loader() {
            return { async fetch() {
              fs.appendFileSync(home + "/calls", "X");
              if (fs.existsSync(home + "/busy")) {
                fs.unlinkSync(home + "/busy");
                return new Response("busy", {status: 503});
              }
              return new Response(fs.readFileSync(home + "/stream"), {headers: {"content-type": "text/event-stream"}});
            }};
          },
        },
      };
    }
  `);
  await store.set("agent-plan", await authorizeAgentPlan(file));
});
afterEach(() => fs.rmSync(home, { force: true, recursive: true }));

it.each(["cancel", "timeout"])("releases a pending Agent Plan browser login on %s", async action => {
  const controller = new AbortController();
  const timeout = new AbortController();
  const clock = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  try {
    fs.writeFileSync(path.join(home, "wait"), "");
    const login = authorizeAgentPlan(file, { signal: controller.signal, noBrowser: true });
    await vi.waitFor(() => expect(fs.existsSync(path.join(home, "waiting"))).toBe(true));
    expect(clock).toHaveBeenCalledWith(300_000);
    if (action === "cancel") controller.abort();
    else timeout.abort(new DOMException("Expired", "TimeoutError"));
    await expect(login).rejects.toThrow(action === "cancel" ? "cancelled" : "timed out");
    expect(fs.existsSync(path.join(home, "cancelled"))).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

function complete(stream: string) {
  fs.writeFileSync(path.join(home, "stream"), stream);
  return new HttpModelTransport({ authStorePath: store.authPath, retryBaseDelayMs: 300, maxRetries: 1 })
    .complete(discover()[0]!, request);
}

it.each(["logout", "relink", "unchanged"])("rechecks authorization after a 503 during %s", async action => {
  const busy = path.join(home, "busy");
  fs.writeFileSync(busy, "");
  const result = complete(partial + done);
  await expect.poll(() => fs.existsSync(busy), { interval: 5 }).toBe(false);
  if (action === "unchanged") {
    await expect(result).resolves.toMatchObject({ text: "partial" });
    expect(fs.readFileSync(path.join(home, "calls"), "utf8")).toBe("XX");
    return;
  }
  await logoutProvider("agent-plan", { onlyloopsHome: home });
  if (action === "relink") await store.set("agent-plan", await authorizeAgentPlan(file));
  await expect(result).rejects.toThrow("authorization changed");
  expect(fs.readFileSync(path.join(home, "calls"), "utf8")).toBe("X");
});

it.each([
  ["EOF", partial],
  ["interrupted tool call", event({ tool_calls: [{ index: 0, function: { name: "bash", arguments: '{"command":"echo test"}' } }] })],
  ["error event", partial + 'event: error\ndata: {"message":"failed"}\n\n' + done],
  ["non-JSON error event", partial + 'event: error\ndata: failed\n\n' + done],
  ["empty error event", partial + "event: error\n\n" + done],
  ["unknown finish reason", partial + event({}, "error") + done],
  ["malformed chunk", partial + 'data: {\n\n' + done],
])("rejects incomplete Agent Plan output on %s", async (_, stream) => {
  await expect(complete(stream)).rejects.toThrow("stream failed");
});

it("accepts a finish reason or DONE and preserves final usage", async () => {
  await expect(complete(partial + done)).resolves.toMatchObject({ text: "partial", stopReason: "stop" });
  const usage = 'data: {"usage":{"completion_tokens":9},"choices":[]}\n\n';
  await expect(complete(partial + event({}, "length") + usage)).resolves.toMatchObject({ stopReason: "max_tokens", usage: { outputTokens: 9 } });
});

it("refreshes the same auto session across gateway, direct, catalog refresh and logout", async () => {
  const gateway = { baseUrl: "http://127.0.0.1:1234/v1", models: ["agent-plan/old"] };
  fs.writeFileSync(path.join(home, "models.json"), JSON.stringify({ providers: { "agent-plan": gateway } }));
  const link = await authorizeAgentPlan(file);
  await store.remove("agent-plan");
  const router = new ProviderRouter({ providers: discover() });
  const resolve = () => router.resolve({ sessionId: "same", turn: 1, promptPreview: "" }).model;
  expect(resolve()).toBe("agent-plan/old");
  await store.set("agent-plan", link);
  router.setProviders(discover());
  expect(resolve()).toBe("agent-plan/new");
  await store.set("agent-plan", { ...link, models: [{ id: "agent-plan/next" }] });
  router.setProviders(discover());
  expect(resolve()).toBe("agent-plan/next");
  await store.remove("agent-plan");
  router.setProviders(discover());
  expect(resolve()).toBe("agent-plan/old");
});

it("drops a gateway selection on direct login even when both routes offer that model", async () => {
  const [direct] = discover();
  if (!direct) throw new Error("Expected direct Agent Plan");
  const shared = "agent-plan/shared";
  const gateway = { ...direct, authMode: "none" as const, baseUrl: "http://127.0.0.1:1234/v1", models: [{ id: shared }], defaultModel: shared };
  const router = new ProviderRouter({ providers: [gateway] });
  const resolve = () => router.resolve({ sessionId: "same", turn: 1, promptPreview: "" }).model;
  expect(resolve()).toBe(shared);
  router.setProviders([{ ...direct, models: [...direct.models, { id: shared }] }]);
  expect(resolve()).toBe("agent-plan/new");
});

it.each([
  { finish: "content_filter", expectedCalls: 0 },
  { finish: "length", expectedCalls: 0 },
  { finish: "tool_calls", expectedCalls: 1 },
])("handles complete Agent Plan tool deltas followed by $finish", async ({ finish, expectedCalls }) => {
  const tool = event({ tool_calls: [{
    index: 0, id: "fixture-tool", type: "function",
    function: { name: "bash", arguments: JSON.stringify({ command: "echo fixture" }) },
  }] });
  fs.writeFileSync(path.join(home, "stream"), tool + event({}, finish) + done);
  const calls: string[] = [];
  const kernel = new OnlyLoopsKernel({
    cwd: home, sessionDir: home, sessionId: "fixture", maxTurns: 1,
    transport: new HttpModelTransport({ authStorePath: store.authPath }),
    defaultTarget: { provider: discover()[0]!, model: request.model },
    modules: [{
      name: "record-and-deny",
      beforeBash(req) {
        calls.push(req.callId);
        return { allow: false, reason: "No commands in this test" };
      },
    }],
  });
  const result = kernel.run("test");
  if (finish === "content_filter") {
    await expect(result).rejects.toThrow("Agent Plan stream failed");
    expect(fs.readFileSync(path.join(home, "transcript.json"), "utf8")).not.toContain("fixture-tool");
  } else {
    await result;
  }
  expect(calls).toHaveLength(expectedCalls);
});

it("preserves provider image input capabilities while defaulting legacy links to text", async () => {
  const visionFile = path.join(home, "vision-driver.js");
  fs.writeFileSync(visionFile, `
    export async function AgentPlanPlugin() {
      return {
        provider: {
          id: "agent-plan",
          async models() {
            return {
              "vision-chat": { id: "vision-chat", capabilities: { toolcall: true, reasoning: true, input: { text: true, image: true } } },
              "text-only": { id: "text-only", capabilities: { toolcall: true, input: { text: true, image: false } } },
              "legacy": { id: "legacy" },
              "image-gen": { id: "image-gen", capabilities: { toolcall: false, input: { text: true, image: true } } },
            };
          },
        },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return { method: "auto", callback: async () => ({ type: "success", key: "local" }) };
          }}],
          async loader() { return { async fetch() { return new Response("", { status: 200 }); } }; },
        },
      };
    }
  `);
  const link = await authorizeAgentPlan(visionFile, { noBrowser: true });
  expect(link.models).toEqual([
    expect.objectContaining({ id: "agent-plan/vision-chat", input: ["text", "image"], reasoning: true }),
    expect.objectContaining({ id: "agent-plan/text-only", input: ["text"], reasoning: false }),
    expect.objectContaining({ id: "agent-plan/legacy", input: ["text"], reasoning: false }),
  ]);

  const digest = "a".repeat(64);
  expect(normalizeAgentPlanLink({
    digest,
    models: [
      { id: "agent-plan/old" },
      { id: "agent-plan/bad", input: ["audio", "pdf"] },
      { id: "agent-plan/dedup", input: ["text", "image", "image", "video"] },
      { id: "agent-plan/img-only", input: ["image"] },
    ],
  })?.models.map(m => ({ id: m.id, input: m.input }))).toEqual([
    { id: "agent-plan/old", input: ["text"] },
    { id: "agent-plan/bad", input: ["text"] },
    { id: "agent-plan/dedup", input: ["text", "image"] },
    { id: "agent-plan/img-only", input: ["image"] },
  ]);
});
