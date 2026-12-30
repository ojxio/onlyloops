import { servicePair } from "./fixtures/workspace.js";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseFeishuArgs, startArgs } from "../src/feishu-cli.js";
import { manageService, renderService, servicePaths, showLogs } from "../src/feishu-service.js";

let home: string;
beforeEach(() => { home = mkdtempSync(path.join(tmpdir(), "feishu & 50% ")); });
afterEach(() => { vi.useRealTimers(); rmSync(home, { recursive: true, force: true }); });

it("round trips startup options and pins a profile independently of argv order", () => {
  const opts = parseFeishuArgs(["--profile", "team", "up", "--allow-user=a", "--allow-user", "b", "--allow-chat=c",
    "-m", "provider/model", "--cwd", "a b", "--no-net", "--no-native-cot", "--no-model-display", "-s", "read-only", "--sessions-dir=s", "--chats-file=f", "--mentions-file=people.json", "--personal-credentials=creds.json", "--personal-chats-file=chats-map.json"]);
  const args = startArgs(opts);
  expect(parseFeishuArgs(["start", "--profile=team", ...args])).toEqual({ ...opts, command: "start" });
  expect(renderService(servicePaths("team", "linux", home), args)).toContain('"feishu" "start" "--profile=team"');
  expect(parseFeishuArgs(["logs", "-n", "0", "-f"])).toMatchObject({ lines: "0", follow: true });
  for (const args of [["status", "-f"], ["logs", "-n", "-1"], ["restart", "--allow-user=a"], ["bad"]]) {
    expect(() => parseFeishuArgs(args)).toThrow();
  }
});

it("quotes systemd argv, literal specifiers, paths and environment separately", () => {
  const unit = renderService(servicePaths("team", "linux", home), ['--cwd=a "b"\\c %i $HOME'], home,
    { PATH: "/space here/%p", PRIVATE: "never-copy" });
  expect(unit).toContain('"--cwd=a \\"b\\"\\\\c %%i $$HOME"');
  expect(unit).toContain('Environment="PATH=/space here/%%p"');
  expect(unit).not.toContain("never-copy");
  expect(unit).toContain("Restart=always\nRestartSec=3");
  expect(unit).toContain(`StandardOutput=append:${home.replace("%", "%%")}/.onlyloops/logs/feishu-team.log`);
  expect(unit).toContain(`"${process.execPath}"`);
});

it("escapes plist arguments, paths and environment as XML", () => {
  const plist = renderService(servicePaths("team", "darwin", home), ["--model=a&<b>"], home, { PATH: "a&b" });
  expect(plist).toContain("<string>--model=a&amp;&lt;b&gt;</string>");
  expect(plist).toContain("<string>a&amp;b</string>");
  expect(plist).toContain("feishu &amp; 50%");
  expect(plist).toContain("<key>RunAtLoad</key><true/>");
  expect(plist).toContain("<key>KeepAlive</key><true/>");
  expect(plist.match(/feishu-team.log/g)).toHaveLength(2);
});

it("rejects ambiguous filenames and unsupported systems", () => {
  for (const name of ["", "../other", "a/b", "-bad", "a\nb", "a%p"]) expect(() => servicePaths(name)).toThrow();
  expect(() => servicePaths("team", "win32")).toThrow("feishu start");
});

it.each(["linux", "darwin"] as const)("isolates %s profiles throughout install, update and removal", async platform => {
  const { a, b, protectOther } = servicePair(platform);
  const loaded = new Set<string>();
  const run = vi.fn((_, [op, target, file]) => {
    if (op === "bootstrap") loaded.add(`${target}/${path.basename(file, ".plist")}`);
    if (op === "bootout") loaded.delete(target);
    if (op === "print" && !loaded.has(target)) return { status: 113 };
    return { status: 0, stdout: a.mac ? "state = running\n  pid = 42" : "ActiveState=active\nMainPID=42" };
  });
  const act = (command: string, args: string[] = []) => manageService(a, command, args, run);
  await act("install", ["--model=old"]);
  await manageService(b, "up", ["--model=other"], run);
  protectOther();
  writeFileSync(a.log, "ready\n");
  await act("up", ["--model=new"]);
  expect(readFileSync(a.file, "utf8")).toContain("--model=new");
  expect(readFileSync(a.log, "utf8")).toBe("ready\n");
  expect(await act("status")).toContain(`Status: ${a.mac ? "running" : "active"}\nPID: 42`);
  await act("stop");
  expect(existsSync(a.file)).toBe(true);
  await act("restart");
  if (a.mac) expect(loaded.has(`gui/${process.getuid?.()}/${a.name}`)).toBe(true);
  await act("uninstall");
  expect(existsSync(a.file)).toBe(false);
  expect(existsSync(a.log)).toBe(true);
  expect(readFileSync(b.file, "utf8")).toContain("--model=other");
  await expect(act("restart")).rejects.toThrow("No service");
  if (a.mac) {
    const domain = `gui/${process.getuid?.()}`;
    expect(run).toHaveBeenCalledWith("launchctl", ["bootstrap", domain, a.file]);
    expect(run).toHaveBeenCalledWith("launchctl", ["bootout", `${domain}/${a.name}`]);
  } else {
    for (const params of [["daemon-reload"], ["enable", a.name], ["restart", a.name], ["disable", "--now", a.name]]) {
      expect(run).toHaveBeenCalledWith("systemctl", ["--user", ...params]);
    }
  }
});

it.each(["linux", "darwin"] as const)("reports unavailable %s sessions before writing anything", async platform => {
  const service = servicePaths("test", platform, home);
  const run = vi.fn().mockReturnValue({ status: 1, stderr: "no session" });
  await expect(manageService(service, "up", [], run)).rejects.toThrow(/no session.*feishu start.*tmux/);
  expect(existsSync(service.file)).toBe(false);
  expect(() => showLogs(service)).toThrow("No log");
});

it("distinguishes an unloaded agent from a failed bootstrap", async () => {
  const service = servicePaths("test", "darwin", home);
  const run = vi.fn().mockImplementation((_, [op, target]) => {
    if (op === "print" && target.endsWith(service.name)) return { status: 113 };
    if (op === "bootstrap") return { status: 5, stderr: "load failed" };
    return { status: 0, stdout: "" };
  });
  await expect(manageService(service, "up", [], run)).rejects.toThrow("load failed");
  expect(await manageService(service, "status", [], run)).toContain("stopped");
});

it.skipIf(process.platform !== "linux")("gates installation on bot identity and reads logs without lark-cli or systemd", () => {
  const service = servicePaths("test", "linux", home);
  const cli = (...args: string[]) => spawnSync(process.execPath, ["dist/cli.js", "feishu", ...args, "--profile=test"], {
    env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, OPENAI_API_KEY: "offline-test" }, encoding: "utf8",
  });
  const lark = path.join(home, "lark-cli");
  const ctl = path.join(home, "systemctl");
  writeFileSync(ctl, '#!/bin/sh\necho "$@" >> "$HOME/calls"\n', { mode: 0o700 });
  writeFileSync(lark, '#!/bin/sh\necho \'{"code":0}\'\n', { mode: 0o700 });
  expect(cli("up", "--allow-user=test").stderr).toContain("no open_id");
  expect(existsSync(service.file)).toBe(false);
  expect(existsSync(path.join(home, "calls"))).toBe(false);
  writeFileSync(lark, '#!/bin/sh\necho \'{"code":0,"bot":{"open_id":"self"}}\'\n');
  expect(cli("up", "--allow-user=test").status).toBe(0);
  expect(readFileSync(service.file, "utf8")).toContain("--allow-user=test");
  expect(readFileSync(path.join(home, "calls"), "utf8")).toContain(`--user restart ${service.name}`);
  writeFileSync(service.log, "old\nready\n");
  expect(cli("status").stdout).toContain("ready");
  for (const file of [ctl, lark]) writeFileSync(file, "#!/bin/sh\nexit 1\n");
  expect(cli("logs", "-n", "1").stdout).toBe("ready\n");
});

it("rejects systemd path continuations without restricting plist paths or quoted arguments", () => {
  const cwd = "/tmp/dir\\";
  const linux = servicePaths("team", "linux", home);
  expect(() => renderService(linux, [], cwd)).toThrow("backslash");
  expect(() => renderService(linux, [`--cwd=${cwd}`], home)).not.toThrow();
  expect(renderService(servicePaths("team", "darwin", home), [], cwd)).toContain(`<string>${cwd}</string>`);
});

it("restarts a loaded agent with kickstart alone", async () => {
  const service = servicePaths("team", "darwin", home);
  const run = vi.fn().mockReturnValue({ status: 0, stdout: "state = running" });
  run.mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 113 });
  await manageService(service, "up", [], run);
  run.mockClear();
  await manageService(service, "restart", [], run);
  expect(run.mock.calls.map(([, args]) => args[0])).toEqual(["print-disabled", "print", "kickstart"]);
  expect(run).toHaveBeenCalledWith("launchctl", ["kickstart", "-k", `gui/${process.getuid?.()}/${service.name}`]);
});

it.each([0, 36, 3, 113])("waits for confirmed unload after bootout exits %i", async status => {
  vi.useFakeTimers();
  const service = servicePaths("team", "darwin", home);
  let prints = 0;
  const run = vi.fn((_, [op]) => {
    if (op === "bootout") return { status };
    if (op === "print" && ++prints === 3) return { status: 113 };
    return { status: 0, stdout: "state = running" };
  });
  const result = manageService(service, "install", [], run);
  await vi.advanceTimersByTimeAsync(100);
  await result;
  expect(run.mock.calls.map(([, args]) => args[0])).toEqual([
    "print-disabled", "print", "bootout", "print", "print", "enable", "bootstrap",
  ]);
});

it("times out without bootstrapping if launchd never unloads the agent", async () => {
  vi.useFakeTimers();
  const service = servicePaths("team", "darwin", home);
  const run = vi.fn().mockReturnValue({ status: 0, stdout: "state = running" });
  const result = expect(manageService(service, "up", [], run)).rejects.toThrow(/Timed out.*com.onlyloops.feishu.team/);
  await vi.advanceTimersByTimeAsync(10000);
  await result;
  expect(run.mock.calls.some(([, args]) => args[0] === "bootstrap")).toBe(false);
});

it.runIf(process.platform === "linux").each(["1", "3", "4", ""])('handles private pairing choice "%s" before installing the service', async choice => {
  const service = servicePaths("test", "linux", home);
  writeFileSync(path.join(home, "systemctl"), '#!/bin/sh\necho "$@" >> "$HOME/calls"\n', { mode: 0o700 });
  writeFileSync(path.join(home, "lark-cli"), `#!/bin/sh
if [ "$1" = config ]; then
  echo '{"appId":"cli_test","brand":"feishu","appSecret":"hidden-fixture"}'
elif [ "$1" = event ]; then
  echo "[event] ready" >&2
  while [ ! -s "$HOME/code" ]; do sleep 0.02; done
  printf '{"chat_id":"oc_dm","chat_type":"p2p","sender_type":"user","sender_id":"ou_me","message_id":"om_one","message_type":"text","content":"%s"}\\n' "$(cat "$HOME/code")"
  read -r line
else
  echo '{"code":0,"bot":{"open_id":"ou_self","app_name":"Test Bot"}}'
fi\n`, { mode: 0o700 });
  const child = spawn(process.execPath, ["--import", "data:text/javascript,process.stdin.isTTY=process.stderr.isTTY=true",
    "dist/cli.js", "feishu", "up", "--profile=test"], {
    env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, OPENAI_API_KEY: "offline-test" }, timeout: 8000,
  });
  let output = "", answered = false;
  child.stderr.setEncoding("utf8").on("data", data => {
    output += data;
    const code = output.match(/onlyloops-[a-f0-9]{16}/)?.[0];
    if (code && !existsSync(path.join(home, "code"))) writeFileSync(path.join(home, "code"), code);
    if (!answered && output.includes("[4] Cancel")) {
      answered = true;
      child.stdin.write(choice + "\n");
    }
  });
  const status = await new Promise(resolve => child.once("close", resolve));
  expect(status, output).toBe(choice === "4" ? 1 : 0);
  if (choice !== "4") expect(output).toContain("Test Bot");
  if (choice !== "4") expect(output).toContain("https://applink.feishu.cn/client/bot/open?appId=cli_test\n");
  expect(output).not.toContain("hidden-fixture");
  if (choice === "4") {
    expect(output).toContain("pairing cancelled");
    expect(existsSync(service.file)).toBe(false);
    expect(existsSync(path.join(home, "calls"))).toBe(false);
    return;
  }
  const config = readFileSync(service.file, "utf8");
  expect(config).toContain(choice === "3" ? "--allow-user=ou_me" : "--owner=ou_me");
  expect(config.includes("--allow-chat=oc_dm")).toBe(choice === "3");
  expect(config).not.toContain(readFileSync(path.join(home, "code"), "utf8"));
});
