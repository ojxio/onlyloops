import { fakeFeishu } from "./fixtures/feishu.js";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { ApprovalGate, ChatBindingStore, FeishuSessionBridge } from "../src/index.js";
import { FeishuInbox } from "../src/modules/protocol-im/feishu-inbox.js";
import { chatPolicy, checkBot, parseFeishuArgs, serveFeishu } from "../src/feishu-cli.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("parses repeated filters and requires both dimensions even with a binding", () => {
  vi.stubEnv("LARK_CLI_PROFILE", "named");
  const opts = parseFeishuArgs(["start", "--allow-chat", "a", "--allow-chat=b", "--allow-user=x", "--allow-user", "y",
    "--cwd", ".", "--model", "demo", "--sandbox", "read-only", "--no-net", "--sessions-dir", "sessions", "--chats-file", "chats"]);
  expect(opts).toMatchObject({ profile: "named", sandbox: "read-only", "no-net": true, model: "demo", "sessions-dir": "sessions", "chats-file": "chats" });
  const { authorize } = chatPolicy(opts, new ChatBindingStore({ filePath: "/dev/null" }));
  expect(authorize("a", "y")).toBe(true);
  expect(authorize("b", "x")).toBe(true);
  expect(authorize("a", "z")).toBe(false);
  expect(authorize("c", "x")).toBe(false);
  for (const arg of ["--allow-user=", "--allow-chat", "--allow-chats", "--sandbox=invalid"]) {
    expect(() => parseFeishuArgs(["start", arg])).toThrow();
  }
});

it("requires wired chats and respects the collaborator list by default", () => {
  const store = new ChatBindingStore({ filePath: "/dev/null" });
  const { authorize } = chatPolicy(parseFeishuArgs(["start"]), store);
  expect(authorize("a", "x")).toBe(false);
  const binding = { wired: true, collaborators: ["x"] };
  vi.spyOn(store, "get").mockReturnValue(binding as any);
  expect(authorize("a", "x")).toBe(true);
  expect(authorize("a", "z")).toBe(false);
  binding.collaborators = [];
  expect(authorize("a", "z")).toBe(true);
  binding.wired = false;
  expect(authorize("a", "x")).toBe(false);
});

it("checks profile and bot API without echoing command output", () => {
  const run = vi.fn().mockReturnValue({ status: 0, stdout: '{"ok":true}' });
  expect(() => checkBot("test", run)).toThrow("no open_id");
  expect(run.mock.calls[1]?.[0]).toContain("bot");
  run.mockReturnValueOnce({ error: { code: "ENOENT" } });
  expect(() => checkBot("test", run)).toThrow("npm install");
  run.mockReturnValueOnce({ status: 3 });
  expect(() => checkBot("test", run)).toThrow("config show");
  run.mockReturnValue({ status: 0, stdout: "private" });
  expect(() => checkBot("test", run)).toThrow(/api GET .*'test'$/);
});

it.each(["SIGTERM", "SIGINT"])("retains dedupe across retries and cancels backoff on %s", async signal => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const signals = new EventEmitter();
  const handle = vi.fn(async () => "card");
  const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(),
    messenger: { sendCard: handle, replyCard: handle, async patchCard() {} },
    createSession: () => ({ subscribe: () => () => {}, abort() {}, async run() { throw Error(); } }),
  });
  const children: any[] = [];
  const done = serveFeishu(bridge, { authorize: () => true, spawn() {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    children.push(child);
    return child as any;
  } }, signals);
  const line = JSON.stringify({ chat_id: "a", sender_id: "x", message_id: "one", sender_type: "user", message_type: "text", content: "/model" }) + "\n";
  children[0].stdout.write(line);
  children[0].emit("close", 1);
  expect(children[1].kill).toHaveBeenCalled();
  vi.advanceTimersByTime(1000);
  children[2].stdout.write(line);
  expect(handle).toHaveBeenCalledTimes(1);
  children[3].emit("close", 1);
  vi.advanceTimersByTime(1999);
  expect(children).toHaveLength(4);
  if (signal === "SIGINT") vi.advanceTimersByTime(1);
  signals.emit(signal);
  await done;
  vi.advanceTimersByTime(60000);
  expect(children).toHaveLength(signal === "SIGINT" ? 6 : 4);
  expect(children.at(-2).kill).toHaveBeenCalled();
  expect(signals.listenerCount(signal)).toBe(0);
});

it("cancels the running turn and drains the final card before returning", async () => {
  const started = Promise.withResolvers<void>();
  const turn = Promise.withResolvers<{ text: string; stopReason: "cancelled" }>();
  const sendCard = vi.fn(async () => "card");
  const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(),
    messenger: { sendCard, async replyCard() { return "reply"; }, async patchCard() {} },
    createSession: () => ({ subscribe: () => () => {}, run() { started.resolve(); return turn.promise; },
      abort() { turn.resolve({ text: "", stopReason: "cancelled" }); } }),
  });
  const signals = new EventEmitter();
  const fake = fakeFeishu();
  const done = serveFeishu(bridge, { authorize: () => true, spawn: fake.spawn }, signals);
  fake.message({ chat_id: "a", sender_id: "x", message_type: "text", content: "hello" });
  await started.promise;
  signals.emit("SIGTERM");
  await done;
  expect(sendCard).toHaveBeenCalledOnce();
  expect(JSON.stringify(sendCard.mock.calls)).toContain("Stopped");
});

it.each([
  { ok: true, data: { open_id: "self" } },
  { ok: true, data: { bot: { open_id: "self" } } },
  { code: 0, bot: { open_id: "self" } },
])("recognizes bot identity in each supported API envelope", body => {
  const run = vi.fn().mockReturnValue({ status: 0, stdout: JSON.stringify(body) });
  expect(checkBot("test", run)).toEqual(["self"]);
});

it("admits only mentions of this bot and filters self echoes and unaddressed apps", async () => {
  const signals = new EventEmitter();
  const fake = fakeFeishu();
  const createSession = vi.fn(() => ({ subscribe: () => () => {}, abort() {},
    async run() { return { text: "done", stopReason: "completed" as const }; },
  }));
  const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(), createSession,
    messenger: { async sendCard() { return "card"; }, async replyCard() { return "reply"; }, async patchCard() {} },
  });
  const admit = vi.spyOn(FeishuInbox.prototype, "admit");
  const run = vi.fn().mockReturnValue({ status: 0, stdout: '{"ok":true,"data":{"open_id":"self"}}' });
  const done = serveFeishu(bridge, { botIds: checkBot("test", run), authorize: () => true, spawn: fake.spawn }, signals);
  const send = (sender_id: string, sender_type: string, id: string) => {
    fake.message({ chat_id: "a", chat_type: "group", sender_id, sender_type,
      message_type: "text", content: "hello", mentions: [{ id }] });
  };
  send("human", "user", "someone-else");
  send("self", "app", "self");
  send("other-app", "app", "someone-else");
  expect(admit).toHaveBeenCalledOnce();
  expect(admit.mock.calls[0]?.[0].senderId).toBe("human");
  expect(createSession).not.toHaveBeenCalled();
  send("human", "user", "self");
  expect(createSession).toHaveBeenCalledOnce();
  signals.emit("SIGTERM");
  await done;
});

it("parses unified send/recall options, allows --json, and rejects misplaced flags", async () => {
  const { parseFeishuArgs } = await import("../src/feishu-cli.js");
  expect(parseFeishuArgs(["send", "--as", "bot", "--to", "oc_123", "--text", "hi", "--reply-to", "om_1", "--in-thread", "--mention", "ou_1:Alice", "--json"]))
    .toMatchObject({ command: "send", as: "bot", to: "oc_123", text: "hi", "reply-to": "om_1", "in-thread": true, mention: ["ou_1:Alice"], json: true });
  expect(parseFeishuArgs(["recall", "--as", "bot", "--message-id", "om_1", "--json"]))
    .toMatchObject({ command: "recall", as: "bot", "message-id": "om_1", json: true });
  expect(() => parseFeishuArgs(["groups", "--to", "oc_123"])).toThrow(/Send options require/);
  expect(() => parseFeishuArgs(["send", "--message-id", "om_1"])).toThrow(/--message-id requires/);
});
