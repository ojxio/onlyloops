import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { discoverIds } from "../src/feishu-pairing.js";
import { parseFeishuArgs } from "../src/feishu-cli.js";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function listen(mode: "pair" | "ids", ready = true) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const spawn = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams);
  const signals = new EventEmitter();
  const chatUrl = "https://applink.feishu.cn/client/bot/open?appId=cli_test";
  const result = discoverIds("test", { botIds: ["ou_bot"], chatUrl }, mode, spawn, signals);
  expect(log).not.toHaveBeenCalledWith(chatUrl);
  expect(spawn).toHaveBeenCalledExactlyOnceWith("lark-cli", ["event", "consume", "im.message.receive_v1", "--as", "bot", "--profile", "test"]);
  expect(log.mock.calls.flat().join(" ")).not.toMatch(/onlyloops-[a-f0-9]{16}/);
  if (ready) {
    child.stderr.write("[event] re");
    child.stderr.write("ady\n");
    expect(log).toHaveBeenCalledWith(chatUrl);
  }
  const code = String(log.mock.calls.at(-1)?.[0]);
  if (ready) expect(code).toMatch(/^onlyloops-[a-f0-9]{16}$/);
  const send = (extra: object) => child.stdout.write(JSON.stringify({
    message_type: "text", chat_type: "p2p", chat_id: "oc_private", sender_type: "user", sender_id: "ou_user",
    message_id: "om_test", content: code, ...extra,
  }) + "\n");
  return { child, signals, code, send, result };
}

it("pairs only an exact private user challenge and stops immediately", async () => {
  const { child, send, result, signals, code } = listen("pair");
  send({ content: "unrelated" });
  send({ sender_type: "bot" });
  send({ sender_id: "ou_bot" });
  send({ sender_id: "cli_app" });
  send({ chat_type: "group", mentions: [{ id: "ou_bot" }] });
  expect(child.kill).not.toHaveBeenCalled();
  send({ content: JSON.stringify({ text: code }) });
  await expect(result).resolves.toEqual({ user: "ou_user", chat: "oc_private", type: "p2p" });
  expect(child.kill).toHaveBeenCalledOnce();
  expect(signals.listenerCount("SIGINT")).toBe(0);
});

it("looks up group IDs only when mentioned in ids mode", async () => {
  expect(parseFeishuArgs(["ids", "--profile", "test"]).profile).toBe("test");
  expect(() => parseFeishuArgs(["ids", "--allow-user", "ou_test"])).toThrow();
  const { child, send, result, code } = listen("ids");
  const group = { chat_type: "group", chat_id: "oc_group", content: `@_user_1 ${code}` };
  send({ ...group, mentions: [{ key: "@_user_1", id: "ou_other" }] });
  expect(child.kill).not.toHaveBeenCalled();
  send({ ...group, mentions: [{ key: "@_user_1", id: "ou_bot" }] });
  await expect(result).resolves.toEqual({ user: "ou_user", chat: "oc_group", type: "group" });
});

it.each(["SIGINT", "timeout", "exit"])("cleans up after %s", async action => {
  vi.useFakeTimers();
  const { child, signals, result } = listen("pair");
  if (action === "exit") child.emit("close", 1);
  else if (action === "timeout") vi.advanceTimersByTime(300_000);
  else signals.emit(action);
  await expect(result).rejects.toThrow(/cancelled|5 minutes|exited/);
  if (action !== "exit") expect(child.kill).toHaveBeenCalledOnce();
  expect(signals.listenerCount("SIGTERM")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("stops an unready listener without asking for a message", async () => {
  vi.useFakeTimers();
  const { child, result } = listen("pair", false);
  vi.advanceTimersByTime(30_000);
  await expect(result).rejects.toThrow("did not become ready");
  expect(child.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
