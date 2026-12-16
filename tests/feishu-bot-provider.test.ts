import { spawnSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadBotProvider } from "../src/feishu-bot-provider.js";
import { renderService, servicePaths } from "../src/feishu-service.js";
import { feishuCommand, parseFeishuArgs, startArgs } from "../src/feishu-cli.js";
import { LarkCliEventSource, LarkCliMessenger, type FeishuSubscription } from "../src/index.js";

it("persists only the explicit provider path and requires a named profile", () => {
  expect(() => parseFeishuArgs(["start", "--bot-provider", "x"])).toThrow(/explicit/);
  const opts = parseFeishuArgs(["up", "--profile", "test", "--bot-provider", "bot.mjs"]);
  expect(startArgs(opts)).toEqual([`--bot-provider=${path.resolve("bot.mjs")}`]);
});

it("pins the app, provider and isolated state across service launches without inheriting a CLI profile", () => {
  const id = "cli_0123456789abcdef";
  const home = path.join(tmpdir(), "bot home");
  vi.stubEnv("ONLYLOOPS_HOME", home);
  vi.stubEnv("LARK_CLI_PROFILE", "unrelated");
  try {
    const options = parseFeishuArgs(["up", "--app-id", id]);
    expect(options).toMatchObject({ profile: id, "bot-provider": path.join(home, "feishu", "provider.mjs"),
      "chats-file": path.join(home, "feishu", id, "chats.json"), "sessions-dir": path.join(home, "feishu", id, "sessions") });
    const args = startArgs(options);
    for (const platform of ["linux", "darwin"] as const) {
      const service = renderService(servicePaths(id, platform, home), args);
      expect(service).toContain(`--app-id=${id}`);
      expect(service).not.toContain("--profile=");
    }
    expect(parseFeishuArgs(["start", ...args])).toEqual({ ...options, command: "start" });
    for (const command of ["status", "stop", "restart", "logs", "uninstall"]) {
      const service = parseFeishuArgs([command, "--app-id", id]);
      expect(service.profile).toBe(id);
      expect(service["bot-provider"]).toBeUndefined();
    }
    expect(() => parseFeishuArgs(["auth", "--app-id", id, "--profile", "another"])).toThrow(/either/);
    expect(() => parseFeishuArgs(["auth", "--app-id", "../other"])).toThrow(/hex/);
  } finally { vi.unstubAllEnvs(); }
});

it("fails closed when the default provider is missing or selects another app", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "feishu-provider-"));
  vi.stubEnv("ONLYLOOPS_HOME", home);
  try {
    const args = ["doctor", "--app-id", "cli_0123456789abcdef"];
    await expect(feishuCommand(args)).rejects.toThrow(/Missing Feishu provider/);
    const file = path.join(home, "wrong.mjs");
    await writeFile(file, `export let closed = false;
      export default () => ({appId: "cli_1111111111111111", clientAssertionProvider: { close() { closed = true; } }});`);
    await expect(feishuCommand([...args, "--bot-provider", file])).rejects.toThrow(/different app ID/);
    expect((await import(pathToFileURL(file).href)).closed).toBe(true);
  } finally { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); }
});

it("uses one assertion provider for bot requests and the socket, and cleans up on failure", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bot-provider-"));
  const file = path.join(dir, "provider.mjs");
  try {
    await writeFile(file, `
      export const calls = [];
      export default profile => {
        const clientAssertionProvider = { retrieveToken() {}, close() { calls.push('closed'); } };
        class Client {
          constructor(o) { if (o.clientAssertionProvider !== clientAssertionProvider || 'appSecret' in o) throw Error(); }
          async request({method,url,params,data}) {
            calls.push([method,url,params,data]);
            if (profile === 'fail') throw Error('private diagnostic');
            return url.endsWith('/info') ? {code:0,bot:{open_id:'ou_bot'}} : {code:0,data:{message_id:'m'}};
          }
        }
        class WSClient extends Client {
          constructor(o) { super(o); this.ready = o.onReady; }
          async start({eventDispatcher}) { calls.push(Object.keys(eventDispatcher)); this.ready(); }
          close() { calls.push('stopped'); }
        }
        class EventDispatcher { register(handlers) { return handlers; } }
        return {appId:'cli_0123456789abcdef',clientAssertionProvider,sdk:{Client, WSClient, EventDispatcher, DefaultCache: class {}}};
      };`);
    const bot = await loadBotProvider(file, "good");
    expect(bot.details.botIds).toEqual(["ou_bot"]);
    const messenger = new LarkCliMessenger({ runner: bot.runner });
    expect(await messenger.sendText("room", "ok")).toEqual(expect.objectContaining({ messageId: "m" }));
    const ready = vi.fn();
    const stop = bot.subscribe({ ready, event: vi.fn(), disconnected: vi.fn() });
    expect(ready).toHaveBeenCalledOnce();
    stop();
    await bot.close();
    await expect(loadBotProvider(file, "fail")).rejects.toThrow(/^Feishu bot provider verification failed\.[^.]+\.$/);
    const { calls } = await import(pathToFileURL(file).href);
    expect(calls).toEqual([
      ["GET", "/open-apis/bot/v3/info", {}, undefined],
      ["POST", "/open-apis/im/v1/messages", { receive_id_type: "chat_id" }, expect.objectContaining({ receive_id: "room" })],
      ["im.message.receive_v1", "card.action.trigger"], "stopped", "closed",
      ["GET", "/open-apis/bot/v3/info", {}, undefined], "closed",
    ]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("authorizes and deduplicates SDK events, ignores stale callbacks and never spawns the CLI", () => {
  const spawn = vi.fn(), stop = vi.fn(), onExit = vi.fn();
  const streams: Parameters<FeishuSubscription>[0][] = [];
  const source = new LarkCliEventSource({ spawn, onExit, subscribe(callbacks) { streams.push(callbacks); return stop; },
    authorize: (chat, actor) => chat === "room" && actor === "owner" });
  const handlers = { handleMessage: vi.fn(), handleCardCallback: vi.fn() };
  source.start(handlers);
  const first = streams[0]!;
  const message = { chat_id: "room", message_id: "m", message_type: "text", content: '{"text":"ok"}' };
  const send = (id: string) => first.event("im.message.receive_v1", { message, sender: { sender_type: "user", sender_id: { open_id: id } } });
  send("other"); send("owner"); send("owner");
  const click = { context: { open_chat_id: "room" }, operator: { open_id: "owner" }, action: { value: {} }, event_id: "e" };
  first.event("card.action.trigger", click);
  first.disconnected();
  source.start(handlers);
  first.event("card.action.trigger", { ...click, event_id: "stale" });
  streams[1]!.event("card.action.trigger", click);
  source.stop();
  expect(handlers.handleMessage).toHaveBeenCalledOnce();
  expect(handlers.handleCardCallback).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledTimes(2);
  expect(onExit).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["human", "json", "failure"])("finishes doctor after provider cleanup despite SDK timers (%s)", async mode => {
  const home = await mkdtemp(path.join(tmpdir(), "doctor-exit-"));
  try {
    const file = path.join(home, "provider.mjs");
    await writeFile(file, `
      import { setTimeout as wait } from 'node:timers/promises';
      export default appId => {
        setTimeout(() => {}, 30000);
        class Client {
          async request() {
            return { code: ${mode === "failure" ? 1 : 0}, bot: {open_id:'ou_bot', app_name:'x'.repeat(256 * 1024) + 'end'} };
          }
        }
        return { appId, sdk: { Client, DefaultCache:class{}, WSClient:class{}, EventDispatcher:class{} },
          clientAssertionProvider:{ retrieveToken(){}, async close(){ await wait(20); console.error('closed'); } } };
      };
    `);
    const args = [path.resolve("dist/cli.js"), "feishu", ...(mode === "human" ? [] : ["--json"]),
      "doctor", "--app-id", "cli_0123456789abcdef", "--bot-provider", file];
    const result = spawnSync(process.execPath, args, {
      cwd: home, env: { HOME: home, ONLYLOOPS_HOME: home }, timeout: 4000, encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(mode === "failure" ? 4 : 0);
    expect(result.stderr.trim()).toBe("closed");
    if (mode === "human") expect(result.stdout).toContain("end\nOpen bot chat:");
    else if (mode === "json") expect(JSON.parse(result.stdout).data.name.endsWith("end")).toBe(true);
    else expect(JSON.parse(result.stdout).exit_code).toBe(4);
  } finally { await rm(home, { recursive: true, force: true }); }
});
