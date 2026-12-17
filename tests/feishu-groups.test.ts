import { fakeFeishu } from "./fixtures/feishu.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { ApprovalGate, ChatBindingStore, FeishuSessionBridge } from "../src/index.js";
import { chatPolicy, parseFeishuArgs, startArgs } from "../src/feishu-cli.js";
import { chooseGroups, resolveGroups, sendSetupCards } from "../src/feishu-groups.js";

let home: string;
const id = "cli_0123456789abcdef";
beforeEach(() => { home = mkdtempSync(path.join(os.tmpdir(), "ol-bot-")); });
afterEach(() => { vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });

function run(args: string[], exit = 0) {
  const result = spawnSync(process.execPath, [path.resolve("dist/cli.js"), "feishu", ...args, "--json"], {
    cwd: home, env: { HOME: home, ONLYLOOPS_HOME: home, PATH: home, OPENAI_API_KEY: "offline-test" }, encoding: "utf8", timeout: 4000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(exit);
  const rows = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(rows.at(-1)).toMatchObject({ event: "result", exit_code: exit, ok: !exit });
  return rows;
}

function provider() {
  mkdirSync(path.join(home, "feishu"));
  writeFileSync(path.join(home, "feishu/provider.mjs"), `
    import fs from 'node:fs';
    class Client {
      async request({url,params,data}) {
        if (url.endsWith('/info')) return {code:0,bot:{open_id:'ou_bot'}};
        fs.appendFileSync('calls', JSON.stringify({url,params,data})+'\\n');
        if (url.endsWith('/chats')) return {code:0,data:{items:[{name:'Team Infra',chat_id:'oc_a'}, {name:'release',chat_id:'oc_b'}],has_more:!params.page_token,page_token:'page-2'}};
        return {code:0,data:{message_id:'om_card'}};
      }
    }
    export default () => ({ appId:'${id}', clientAssertionProvider:{retrieveToken(){}},
      sdk:{ Client, DefaultCache:class{}, WSClient:class{}, EventDispatcher:class{} } });`);
}

it("handles missing keyless auth and returns bounded pages under a saved identity", () => {
  writeFileSync(path.join(home, "settings.json"), JSON.stringify({ feishu: { appId: id } }));
  const error = run(["up"], 4)[0];
  expect(error.code).toBe("feishu_keyless_unavailable");
  expect(error.next_commands.join(" ")).toContain("--profile");
  provider();
  const access = run(["up"], 3)[0];
  expect(access.data.access_options.map((a: {id:string}) => a.id)).toEqual(["all_chats", "send_setup_card", "allow_chat", "pair"]);
  const args = ["groups", "--query", "INFRA", "--limit", "2"];
  const page = run(args)[0].data;
  expect(page).toMatchObject({ items: [{ name: "Team Infra", chat_id: "oc_a" }], next_cursor: "page-2", truncated: true });
  expect(run([...args, "--cursor", page.next_cursor])[0].data.next_cursor).toBeNull();
  const calls = readFileSync(path.join(home, "calls"), "utf8").trim().split("\n").map(row => JSON.parse(row));
  expect(calls).toHaveLength(2);
  expect(calls[1].params).toMatchObject({ page_size: 2, page_token: "page-2" });
  expect(run(["groups", "--limit", "101"], 2)[0].code).toBe("usage_error");
});

it("posts one event per unique target without creating any bindings", () => {
  provider();
  expect(run(["setup-card", "--app-id", id, "--chat", "oc_a"], 2)[0].code).toBe("usage_error");
  expect(existsSync(path.join(home, "calls"))).toBe(false);
  const rows = run(["setup-card", "--app-id", id, "--owner", "ou_me", "--chat", "oc_a", "--chat", "oc_b", "--chat", "oc_a"]);
  expect(rows.map(row => row.event)).toEqual(["setup_card_sent", "setup_card_sent", "result"]);
  expect(rows[2].data.count).toBe(2);
  const requests = readFileSync(path.join(home, "calls"), "utf8").trim().split("\n").map(row => JSON.parse(row));
  expect(requests).toMatchObject(["oc_a", "oc_b"].map(chat_id => ({
    url: "/open-apis/ephemeral/v1/send", data: { chat_id, open_id: "ou_me", msg_type: "interactive" },
  })));
  expect(existsSync(path.join(home, "feishu", id, "chats.json"))).toBe(false);
  expect(run(["setup-card", "--app-id", id, "--owner", "ou_me", "--chat", "Team Infra"], 3)[0].code).toBe("feishu_chat_not_found");
  expect(run(["setup-card", ...Array(6).fill("--chat=oc_a")], 2)[0].code).toBe("usage_error");
});

it("selects named groups across pages with no repeated discovery or IDs in prompts", async () => {
  const { bot } = fakeFeishu([[{ chat_id: "oc_a", name: "Alpha" }], [{ chat_id: "oc_b", name: "Beta" }]]);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const answers = ["", "1", "n", "1", "y"];
  expect(await chooseGroups(bot, async () => answers.shift()!)).toEqual(["oc_a", "oc_b"]);
  expect(bot.listBotChats).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(log.mock.calls)).not.toContain("oc_");
  const single = fakeFeishu([[{ chat_id: "oc_b", name: "Beta" }]]);
  expect(await resolveGroups(single.bot, ["Beta"], "search")).toEqual(["oc_b"]);
  const duplicate = fakeFeishu([[{ chat_id: "oc_b", name: "Beta" }, { chat_id: "oc_c", name: "Beta" }]]);
  await expect(resolveGroups(duplicate.bot, ["Beta"], "search")).rejects.toMatchObject({ code: "feishu_chat_not_found" });
});

it("accepts only a matching owner submission and persists the group settings", async () => {
  const store = new ChatBindingStore({ filePath: path.join(home, "chats.json") });
  const options = parseFeishuArgs(["up", "--owner", "ou_me", "--setup-card", "oc_a"]);
  const args = startArgs(options);
  expect(args).toEqual(["--owner=ou_me"]);
  const { wiring, authorize } = chatPolicy(parseFeishuArgs(["start", ...args]), store);
  const { bot } = fakeFeishu();
  vi.spyOn(console, "log").mockImplementation(() => {});
  await sendSetupCards(bot, ["oc_a"], options.owner, false);
  expect(bot.sendCard).not.toHaveBeenCalled();
  const card = bot.sendEphemeralCard.mock.calls[0]![2] as any;
  const fields = card.body.elements.find((item: any) => item.tag === "form").elements;
  expect(fields.map((f: any) => f.name)).not.toContain("cwd");
  expect(card.config.summary.i18n_content).toEqual({ en_us: "Group setup (only visible to you)", zh_cn: "群配置（仅你可见）" });
  expect(fields.find((f: any) => f.name === "model").placeholder.i18n_content).toEqual({ en_us: "Default model", zh_cn: "默认模型" });
  const value = fields.find((f: any) => f.name === "wire_submit").behaviors[0].value;
  const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(), wiring, createSession() { throw new Error("unexpected session"); } });
  const submit = (actor: string, chat: string) => bridge.handleCardCallback({ operator: { open_id: actor },
    context: { open_chat_id: chat }, action: { value, form_value: { collaborators: ["ou_friend"], model: "demo", sandbox_mode: "strict", require_mention: "false" } } });
  expect(authorize("oc_a", "ou_me")).toBe(true);
  expect(authorize("oc_a", "ou_friend")).toBe(false);
  expect((await submit("ou_other", "oc_a")).toast.type).toBe("error");
  expect((await submit("ou_me", "oc_b")).toast.type).toBe("error");
  expect(store.list()).toEqual([]);
  expect((await submit("ou_me", "oc_a")).toast.type).toBe("info");
  expect(new ChatBindingStore({ filePath: store.path }).get("oc_a")).toMatchObject({ wired: true, collaborators: ["ou_friend"], model: "demo", sandboxMode: "strict", requireMention: false });
  expect(authorize("oc_a", "ou_friend")).toBe(true);
  expect(authorize("oc_b", "ou_friend")).toBe(false);
  expect((await submit("ou_me", "oc_a")).toast.type).toBe("error");
});

it.runIf(process.platform === "linux")("pins the keyless owner, sends setup cards once and remembers the app", () => {
  provider();
  writeFileSync(path.join(home, "systemctl"), '#!/bin/sh\necho "ActiveState=active"\n', { mode: 0o700 });
  const events = run(["up", "--app-id", id, "--owner", "ou_me", "--setup-card", "oc_a"]);
  expect(events.map(row => row.event)).toEqual(["service_start_requested", "setup_card_sent", "result"]);
  expect(JSON.parse(readFileSync(path.join(home, "calls"), "utf8"))).toMatchObject({
    url: "/open-apis/ephemeral/v1/send", data: { chat_id: "oc_a", open_id: "ou_me" },
  });
  const service = readFileSync(path.join(home, ".config/systemd/user", `onlyloops-feishu-${id}.service`), "utf8");
  expect(service).toContain("--owner=ou_me");
  expect(service).not.toContain("--setup-card");
  expect(run(["doctor"])[0].data.listener.status).toBe("running");
  expect(run(["groups"])[0].data.items).toHaveLength(2);
  expect(run(["up", "--pair", "--pair-scope", "dm", "--setup-card", "oc_a"], 2)[0].code).toBe("usage_error");
});

it.runIf(process.platform === "linux")("retains runtime constraints but drops app-specific grants and paths on interactive fallback", async () => {
  writeFileSync(path.join(home, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(path.join(home, "lark-cli"), `#!/bin/sh
    echo '{"code":0,"bot":{"open_id":"ou_work"}}'
  `, { mode: 0o700 });
  writeFileSync(path.join(home, "chats.json"), JSON.stringify({ chats: { oc_work: { cwd: home, wired: true } } }));
  const args = ["up", "--app-id", id, "--sandbox", "read-only", "--no-net", "--model", "demo", "--no-native-cot",
    "--cwd", "a b", "--owner", "ou_original", "--setup-card", "oc_original", "--mentions-file", "app-mentions"];
  expect(run(["up", "--no-net", "--sandbox", "read-only"], 4)[0].next_commands.join(" ")).toContain("--no-net");
  const failure = run(args, 4)[0];
  expect(failure.next_commands.join(" ")).toContain("--sandbox=read-only");
  const cli = spawn(process.execPath, ["--import", "data:text/javascript,process.stdin.isTTY=process.stderr.isTTY=true",
    path.resolve("dist/cli.js"), "feishu", ...args], { cwd: home, env: { HOME: home, ONLYLOOPS_HOME: home, PATH: home,
      OPENAI_API_KEY: "offline-test" }, timeout: 4000 });
  let output = "";
  const steps = [["setup link", ""], ["Enter cancels", "work"]] as const;
  let index = 0;
  cli.stderr.setEncoding("utf8").on("data", data => {
    output += data;
    const step = steps[index];
    if (step && output.includes(step[0])) {
      index++;
      cli.stdin.write(step[1] + "\n");
    }
  });
  const [status] = await once(cli, "close");
  expect(index, output).toBe(steps.length);
  expect(status, output).toBe(0);
  const unit = readFileSync(path.join(home, ".config/systemd/user/onlyloops-feishu-work.service"), "utf8");
  for (const flag of ["--profile=work", "--sandbox=read-only", "--no-net", "--model=demo", "--cwd=a b", "--no-native-cot"]) {
    expect(unit).toContain(`"${flag}"`);
  }
  expect(unit).not.toMatch(/--(?:app-id|owner|allow-|setup-card|mentions-file|chats-file|sessions-dir|bot-provider)|ou_original|oc_original/);
});

it.runIf(process.platform === "linux")("uses the same selector across service operations and refuses ambiguous defaults", () => {
  provider();
  writeFileSync(path.join(home, "systemctl"), '#!/bin/sh\necho "$@" >> "$HOME/ctl"\necho "ActiveState=active"\n', { mode: 0o700 });
  writeFileSync(path.join(home, "lark-cli"), `#!/bin/sh
    if [ "$1" = profile ]; then echo '[{"name":"work","active":true}]'
    else echo '{"code":0,"bot":{"open_id":"ou_work"}}'; fi
  `, { mode: 0o700 });
  const cli = (...args: string[]) => spawnSync(process.execPath, [path.resolve("dist/cli.js"), "feishu", ...args], {
    cwd: home, env: { HOME: home, ONLYLOOPS_HOME: home, PATH: `${home}:/usr/bin:/bin` }, encoding: "utf8", timeout: 4000,
  });
  run(["up", "--app-id", id, "--owner", "ou_me", "--setup-card", "oc_a"]);
  const calls = () => readFileSync(path.join(home, "ctl"), "utf8");
  expect(run(["status"])[0].data.status).toContain(id);
  expect(cli("restart").status).toBe(0);
  expect(calls().trim().split("\n").at(-1)).toContain(`restart onlyloops-feishu-${id}.service`);
  run(["up", "--profile", "work", "--owner", "ou_work"]);
  const before = calls();
  expect(run(["status"], 3)[0].code).toBe("feishu_service_ambiguous");
  for (const command of ["status", "restart", "logs", "stop", "uninstall"]) {
    const result = cli(command);
    expect(result.status, result.stderr).toBe(3);
    expect(result.stderr).toContain("--app-id or --profile");
  }
  expect(calls()).toBe(before);
  for (const [flag, value] of [["--profile", "work"], ["--app-id", id]]) {
    expect(run(["status", flag, value])[0].data.status).toContain(`Profile: ${value}`);
    expect(cli("restart", flag, value).status).toBe(0);
    expect(calls().trim().split("\n").at(-1)).toContain(`restart onlyloops-feishu-${value}.service`);
  }
  expect(readFileSync(path.join(home, "calls"), "utf8").trim().split("\n")).toHaveLength(1);
});

it("never posts to the group if private delivery fails or is unsupported", async () => {
  const { bot } = fakeFeishu();
  bot.sendEphemeralCard.mockRejectedValueOnce(new Error("delivery failed"));
  await expect(sendSetupCards(bot, ["oc_a"], "ou_me", false)).rejects.toThrow("delivery failed");
  const bridge = new FeishuSessionBridge({
    gate: new ApprovalGate(),
    messenger: { sendCard: bot.sendCard, replyCard: vi.fn(), patchCard: vi.fn() },
    wiring: { store: new ChatBindingStore({ filePath: path.join(home, "chats.json") }), ownerIds: ["ou_me"] },
    createSession() { throw new Error("unexpected session"); },
  });
  await expect(bridge.handleMessage({ chatId: "oc_a", chatType: "group", senderType: "user", senderId: "ou_me",
    mentioned: true, messageId: "om_1", text: "/wire" })).rejects.toThrow("ephemeral");
  expect(bot.sendCard).not.toHaveBeenCalled();
});

it.each([
  { publicSetup: true },
  { publicSetup: true, initialSetup: false },
  { publicSetup: false, initialSetup: true },
  { publicSetup: true, initialSetup: true },
])("keeps setup forms restricted through the package export with %j", async flags => {
  const { renderFeishuWiringCard, parseFeishuCardCallback } = await import("onlyloops");
  const card = renderFeishuWiringCard({
    ...flags, chatId: "oc_a", mode: "offer", profiles: ["private-role"], workspacePresets: ["/private/preset"],
    binding: { cwd: "/private/test", profile: "private-role", collaborators: [], requireMention: true, sandboxMode: "off" },
  });
  const raw = JSON.stringify(card);
  for (const secret of ["/private/test", "/private/preset", "private-role"]) expect(raw).not.toContain(secret);
  if (flags.publicSetup) expect(raw).not.toContain("only visible to you");
  const fields = card.body.elements.find(el => el.tag === "form")!.elements;
  expect(fields).not.toContainEqual(expect.objectContaining({ name: "cwd" }));
  expect(fields).not.toContainEqual(expect.objectContaining({ name: "profile" }));
  const value = fields.find(el => el.tag === "button")!.behaviors[0].value;
  expect(value).toMatchObject({ kind: "wire_submit", publicSetup: true });
  expect(parseFeishuCardCallback({ action: { value } })).toBeNull();
  expect(parseFeishuCardCallback({ context: { open_chat_id: "oc_a" }, action: { value } })).toMatchObject({ publicSetup: true });
});
