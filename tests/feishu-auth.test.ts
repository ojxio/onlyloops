import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupBot } from "../src/feishu-auth.js";
import { feishuCommand } from "../src/feishu-cli.js";

let dir: string;
function script(name: string, body: string) {
  writeFileSync(join(dir, name), `#!/bin/sh\ncd "$HOME" || exit 1\n${body}\n`, { mode: 0o755 });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "feishu-auth-"));
  vi.stubEnv("PATH", dir);
  vi.stubEnv("HOME", dir);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  script("npm", 'echo "$*" >install; /bin/mkdir -p "$4/bin"; /bin/mv stub "$4/bin/lark-cli"');
  script("stub", `echo "$*" >>calls
case "$1 $2" in
  'config show') [ -f ready ] || { echo '{"error":{"subtype":"not_configured"}}' >&2; exit 3; } ;;
  'config init') echo ok >ready ;;
  'profile list') echo '[]' ;;
  'api GET') echo '{"code":0,"bot":{"open_id":"self"}}' ;;
  *) exit 1 ;;
esac`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it("installs locally, opens native setup, rechecks access and finds the CLI on later runs", async () => {
  const prompt = vi.fn().mockResolvedValue("yes");
  expect((await setupBot("team", prompt)).botIds).toEqual(["self"]);
  expect(prompt).toHaveBeenCalledTimes(1);
  const prefix = join(dir, ".onlyloops", "lark-cli");
  expect(prompt).toHaveBeenCalledWith(expect.stringContaining(prefix));
  expect(readFileSync(join(dir, "install"), "utf8").trim()).toBe(`install -g --prefix ${prefix} @larksuite/cli`);
  expect(readFileSync(join(dir, "calls"), "utf8").trim().split("\n")).toEqual([
    "config show --profile team", "config init --name team", "config show --profile team",
    "api GET /open-apis/bot/v3/info --as bot --profile team",
  ]);
  vi.stubEnv("PATH", dir);
  await feishuCommand(["auth", "--profile", "team"]);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("bot API reachable"));
});

it("never installs unattended or on a default no", async () => {
  await expect(setupBot("team")).rejects.toThrow("npm install");
  await expect(setupBot("team", async () => "")).rejects.toThrow("installation cancelled");
  expect(existsSync(join(dir, "install"))).toBe(false);
});

it("does not start native setup unattended, on unreadable config or after cancellation", async () => {
  script("lark-cli", `if [ "$2" = show ]; then echo '{"error":{"subtype":"not_configured"}}' >&2; exit 3; fi
    echo init >>calls; exit 130`);
  await expect(setupBot("team")).rejects.toThrow("feishu auth");
  expect(existsSync(join(dir, "calls"))).toBe(false);
  const prompt = vi.fn();
  await expect(setupBot("team", prompt)).rejects.toThrow("setup cancelled");
  expect(readFileSync(join(dir, "calls"), "utf8")).toBe("init\n");
  script("lark-cli", "exit 3");
  await expect(setupBot("team", prompt)).rejects.toThrow("config show");
  expect(prompt).not.toHaveBeenCalled();
});

it.each([[1, "Local install failed"], [0, "still missing"]] as const)("does not loop after npm exits %s", async (status, message) => {
  script("npm", `exit ${status}`);
  const prompt = vi.fn().mockResolvedValue("y");
  await expect(setupBot("team", prompt)).rejects.toThrow(message);
  expect(prompt).toHaveBeenCalledTimes(1);
});

it("reports npm error codes without exposing raw output", async () => {
  script("npm", "echo 'npm error code EACCES' >&2; echo private >&2; exit 243");
  await expect(setupBot("team", async () => "y")).rejects.toThrow(/^Local install failed \(EACCES\).*npm cache\.$/);
  expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining("private"));
});

function profileStub() {
  vi.stubEnv("LARK_CLI_PROFILE", undefined);
  vi.stubEnv("LARKSUITE_CLI_PROFILE", undefined);
  script("lark-cli", `echo "$*" >>calls
case "$1 $2" in
  'profile list') echo '[{"name":"dev","active":true,"user":"private"},{"name":"prod","active":false}]' ;;
  'profile use') [ "$3" = -- ] && [ "$4" != unknown ] || exit 2 ;;
  'config show') exit 0 ;;
  'api GET') echo '{"code":0,"bot":{"open_id":"self"}}' ;;
  *) exit 1 ;;
esac`);
}

it("lists only profile names and supports named selection and toggle-back", async () => {
  profileStub();
  await feishuCommand(["profile"]);
  expect(console.log).toHaveBeenCalledWith("dev (current)");
  await feishuCommand(["profile", "list"]);
  expect(console.log).toHaveBeenCalledWith("dev (current)");
  expect(console.log).toHaveBeenCalledWith("prod");
  expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("private"));
  vi.stubEnv("LARK_CLI_PROFILE", "override");
  await feishuCommand(["profile", "use", "dev"]);
  await feishuCommand(["profile", "use", "-"]);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Environment override: override"));
  await expect(feishuCommand(["profile", "use", "unknown"])).rejects.toThrow("profile use failed");
  const calls = readFileSync(join(dir, "calls"), "utf8").split("\n");
  expect(calls.filter(call => call.startsWith("profile use"))).toEqual(["profile use -- dev", "profile use -- -", "profile use -- unknown"]);
});

it("resolves explicit, legacy environment, native environment and saved profiles in order", async () => {
  profileStub();
  await feishuCommand(["doctor"]);
  vi.stubEnv("LARKSUITE_CLI_PROFILE", "native");
  await feishuCommand(["doctor"]);
  vi.stubEnv("LARK_CLI_PROFILE", "legacy");
  await feishuCommand(["auth"]);
  await feishuCommand(["auth", "--profile", "explicit"]);
  const calls = readFileSync(join(dir, "calls"), "utf8").split("\n");
  expect(calls.filter(call => call === "profile list")).toHaveLength(1);
  expect(calls.filter(call => call.startsWith("config show"))).toEqual(
    ["dev", "native", "legacy", "explicit"].map(name => `config show --profile ${name}`));
});

it("uses default only for an empty list and rejects unreadable selections", async () => {
  profileStub();
  script("lark-cli", `echo "$*" >>calls
if [ "$1" = profile ]; then echo '[]'; else echo '{"code":0,"bot":{"open_id":"self"}}'; fi`);
  await feishuCommand(["doctor"]);
  expect(readFileSync(join(dir, "calls"), "utf8")).toContain("config show --profile default");
  script("lark-cli", `echo '[{"name":"dev","active":false}]'`);
  await expect(feishuCommand(["doctor"])).rejects.toThrow("No unique current profile");
  script("lark-cli", "echo private");
  await expect(feishuCommand(["doctor"])).rejects.toThrow("Unexpected lark-cli profile list output");
});

it("rejects invalid profile operations without running lark-cli", async () => {
  profileStub();
  for (const args of [["list", "extra"], ["use"], ["use", "  "], ["use", "dev", "prod"], ["list", "--profile", "prod"]]) {
    await expect(feishuCommand(["profile", ...args])).rejects.toThrow("Usage:");
  }
  expect(existsSync(join(dir, "calls"))).toBe(false);
});

it("explains each profile operation without requiring lark-cli", async () => {
  await feishuCommand(["profile", "--help"]);
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("onlyloops feishu profile use -"));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining("onlyloops feishu profile use <name>"));
});

it("identifies a missing curl during npm postinstall", async () => {
  script("npm", "echo 'npm error Failed to install lark-cli: spawnSync curl ENOENT' >&2; exit 1");
  await expect(setupBot("team", async () => "y")).rejects.toThrow("needs curl on PATH");
});

it.each([
  ['{"brand":"feishu","appId":"cli_test"}', "https://applink.feishu.cn/client/bot/open?appId=cli_test"],
  ['{"brand":"lark","appId":"cli_test"}', "https://applink.larksuite.com/client/bot/open?appId=cli_test"],
  ['{"appId":"cli_test&extra=1"}', undefined],
  ['{"appId":"ou_bot"}', undefined],
  ["unavailable", undefined],
])("builds a bot link only for a valid public app ID from %s", async (config, url) => {
  script("lark-cli", `if [ "$1" = config ]; then echo '${config}'; else echo '{"code":0,"bot":{"open_id":"ou_bot","app_name":"Example"}}'; fi`);
  const details = await setupBot("team");
  expect(details.chatUrl).toBe(url);
  expect(details.name).toBe("Example");
  expect(details.botIds).toEqual(["ou_bot"]);
});
