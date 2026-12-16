import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installAgentPlan, parseAgentPlanSource } from "../src/agent-plan-install.js";
import { setupAgentPlan } from "../src/init-providers.js";

const name = "@team/onlyloops-agent-plan";
const registry = "https://registry.example.invalid/";
const source = parseAgentPlanSource(registry + name);
let home: string;
let target: string;
let log: string;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops install ")));
  fs.writeFileSync(path.join(home, "package.json"), '{"type":"commonjs"}');
  target = path.join(home, "providers", "agent-plan");
  log = path.join(home, "calls");
  vi.stubEnv("PATH", home);
  vi.stubEnv("INSTALL_LOG", log);
  fs.writeFileSync(path.join(home, "npm"), `#!${process.execPath}
const fs = require('node:fs');
const mode = process.env.INSTALL_MODE;
const args = process.argv.slice(2);
fs.appendFileSync(process.env.INSTALL_LOG, JSON.stringify({ pid: process.pid, args, cwd: process.cwd(), registry: process.env.npm_config_registry }) + '\\n');
if (mode === 'hang') { setInterval(() => {}, 10000); return; }
if (mode === 'fail') { console.error('fixture-secret'); process.exit(7); }
const key = 'node_modules/${name}';
const version = mode === 'wrong' ? '2.0.0' : '1.2.3';
fs.mkdirSync(key + '/dist', {recursive: true});
fs.writeFileSync(key + '/package.json', JSON.stringify({name: '${name}', version, type: 'module'}));
fs.writeFileSync('package-lock.json', JSON.stringify({packages: {[key]: { version,
  resolved: mode === 'redirect' ? 'https://other.invalid/x.tgz' : '${registry}x.tgz',
  integrity: mode === 'unverified' ? '' : 'sha512-' + 'A'.repeat(86) + '==' }}}));
if (mode !== 'missing') fs.writeFileSync(key + '/dist/index.js', \`
  export function AgentPlanPlugin() {
    return {provider: {id:'agent-plan', models: async () => [{id:'ready'}]},
      auth:{ methods:[{type:'oauth', authorize:async()=>({method:'auto',callback:async()=>({type:'success',key:'local'})})}] }};
  }
\`);
`, { mode: 0o700 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

it.each(["http://registry.invalid/", "https://user:password@registry.invalid/", "file:///tmp/",
  "https://registry.invalid/path/", "https://registry.invalid/?q=", "https://registry.invalid/#"])("rejects %s", prefix => {
  expect(() => parseAgentPlanSource(prefix + name)).toThrow("HTTPS setup link");
});

const install = (signal = new AbortController().signal) => installAgentPlan(target, source, signal);

it.each(["fail", "redirect", "wrong", "unverified", "missing"])("discards %s installations", async mode => {
  vi.stubEnv("INSTALL_MODE", mode);
  await expect(install()).rejects.toThrow(mode === "fail" ? "installation failed (7)" : "Could not verify");
  expect(fs.readdirSync(path.dirname(target))).toEqual([]);
});

it("kills a stalled installer and removes partial output", async () => {
  vi.stubEnv("INSTALL_MODE", "hang");
  const controller = new AbortController();
  const pending = install(controller.signal);
  await vi.waitFor(() => expect(fs.existsSync(log)).toBe(true));
  controller.abort();
  await expect(pending).rejects.toThrow("cancelled");
  expect(fs.readdirSync(path.dirname(target))).toEqual([]);
});

it("only activates one concurrent install and never overwrites it", async () => {
  const results = await Promise.allSettled([install(), install()]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(fs.readdirSync(path.dirname(target))).toHaveLength(2);
  expect(fs.existsSync(path.join(target, "dist/index.js"))).toBe(true);
});

it.each(["success", "fail"])("restores process signal listeners after install %s", async mode => {
  vi.stubEnv("ONLYLOOPS_HOME", home);
  vi.stubEnv("ONLYLOOPS_AGENT_PLAN_SOURCE", registry + name);
  vi.stubEnv("INSTALL_MODE", mode);
  const rl = readline.createInterface({ input: new PassThrough() });
  const listeners = () => ["SIGINT", "SIGTERM", "SIGHUP"].map(name => process.listeners(name));
  const before = listeners();
  try {
    const login = setupAgentPlan(path.join(home, "models.json"), rl, async () => "y");
    if (mode === "fail") await expect(login).rejects.toThrow("installation failed");
    else await login;
    expect(listeners()).toEqual(before);
  } finally {
    rl.close();
  }
});

function startLogin(env: NodeJS.ProcessEnv) {
  return spawn(process.execPath, ["--import", "data:text/javascript,process.stdin.isTTY=process.stderr.isTTY=process.stdout.isTTY=true",
    path.resolve("dist/cli.js"), "login", "agent-plan"], { cwd: home, timeout: 5000,
    env: { HOME: home, ONLYLOOPS_HOME: home, PATH: home, INSTALL_LOG: log, npm_config_registry: "https://wrong.invalid", ...env } });
}

it.skipIf(process.platform === "win32").each(["SIGTERM", "SIGHUP", "SIGINT"] as const)(
  "reaps npm and removes staging before exiting on %s", async signal => {
    const auth = path.join(home, "auth.json");
    fs.writeFileSync(auth, "{}\n");
    const cli = startLogin({ ONLYLOOPS_AGENT_PLAN_SOURCE: registry + name, INSTALL_MODE: "hang" });
    const closed = once(cli, "close");
    let pid: number | undefined;
    try {
      cli.stdout.setEncoding("utf8").on("data", data => {
        if (data.includes("Allow Agent Plan access")) cli.stdin.write("y\n");
      });
      const npmPid = await vi.waitFor(() => {
        const value: number = JSON.parse(fs.readFileSync(log, "utf8")).pid;
        expect(value).toBeGreaterThan(1);
        return value;
      }, { timeout: 2500 });
      pid = npmPid;
      expect(fs.readdirSync(path.dirname(target))).toHaveLength(1);
      expect(cli.kill(signal)).toBe(true);
      expect(await closed).toEqual([null, signal]);
      expect(() => process.kill(npmPid, 0)).toThrow(/ESRCH/);
      pid = undefined;
      expect(fs.readdirSync(path.dirname(target))).toEqual([]);
      expect(fs.readFileSync(auth, "utf8")).toBe("{}\n");
    } finally {
      if (cli.exitCode === null && cli.signalCode === null) cli.kill("SIGKILL");
      if (pid) {
        try { process.kill(pid, "SIGKILL"); } catch { /* Already reaped. */ }
      }
      await closed;
    }
  },
);

async function login(answers: [string, string][], env: NodeJS.ProcessEnv = {}) {
  const child = startLogin(env);
  let output = "";
  child.stdout.setEncoding("utf8").on("data", data => {
    output += data;
    if (answers[0] && output.includes(answers[0][0])) child.stdin.write(answers.shift()![1] + "\n");
  });
  child.stderr.setEncoding("utf8").on("data", data => { output += data; });
  const [code] = await once(child, "close");
  expect(answers, output).toHaveLength(0);
  return { code, output };
}

it.each([true, false])("installs on consent and reuses on next login (managed source %s)", async managed => {
  const steps: [string, string][] = [["Allow Agent Plan access", "y"]];
  if (!managed) steps.unshift(["Agent Plan setup link", registry + name]);
  const { code, output } = await login(steps, managed ? { ONLYLOOPS_AGENT_PLAN_SOURCE: registry + name } : {});
  expect(code, output).toBe(0);
  expect(output).toContain(`install and run ${name}@1 from ${registry}`);
  expect(output).toContain("Installed Agent Plan 1.2.3");
  expect(output).toContain("Signed in to agent-plan directly");
  const again = await login([["Allow Agent Plan access", "y"]], { ONLYLOOPS_AGENT_PLAN_SOURCE: "invalid" });
  expect(again.code, again.output).toBe(0);
  const call = JSON.parse(fs.readFileSync(log, "utf8"));
  expect(call.cwd).not.toBe(home);
  expect(call.registry).toBeUndefined();
  expect(call.args).toEqual(expect.arrayContaining(["install", "--prefix", call.cwd, "--ignore-scripts", "--include=optional",
    "--no-audit", "--no-fund", `--registry=${registry}`, `${name}@1`]));
  expect(fs.existsSync(path.join(call.cwd, "package-lock.json"))).toBe(true);
});

it("does not install on denial or overwrite a broken provider", async () => {
  const env = { ONLYLOOPS_AGENT_PLAN_SOURCE: registry + name };
  expect((await login([["Allow Agent Plan access", "n"]], env)).code).toBe(1);
  expect(fs.existsSync(path.dirname(target))).toBe(false);
  fs.mkdirSync(target, { recursive: true });
  expect((await login([["Allow Agent Plan access", "y"]], env)).output).toContain("installation is incomplete");
  expect(fs.existsSync(log)).toBe(false);
  expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
});

it("keeps the previous link on npm failure and retries with a clean directory", async () => {
  const auth = path.join(home, "auth.json");
  const saved = JSON.stringify({ other: { type: "api_key", key: "existing" } });
  fs.writeFileSync(auth, saved);
  const env = { ONLYLOOPS_AGENT_PLAN_SOURCE: registry + name };
  const result = await login([["Allow Agent Plan access", "y"]], { ...env, INSTALL_MODE: "fail" });
  expect(result.code).toBe(1);
  expect(result.output).toContain("installation failed (7)");
  expect(result.output).not.toContain("fixture-secret");
  expect(fs.readFileSync(auth, "utf8")).toBe(saved);
  expect(fs.existsSync(target)).toBe(false);
  expect((await login([["Allow Agent Plan access", "y"]], env)).code).toBe(0);
});

it("does not run npm or activate a gateway based on an environment value alone", async () => {
  const result = await login([], { ONLYLOOPS_AGENT_PLAN_SOURCE: "gateway" });
  expect(result.code).toBe(1);
  expect(result.output).toContain("Expected an HTTPS setup link");
  expect(fs.existsSync(log)).toBe(false);
  expect(fs.existsSync(path.join(home, "models.json"))).toBe(false);
});


it.skipIf(process.platform === "win32")("installs from a configured source only after explicit script consent", () => {
  const run = (args: string[]) => spawnSync(process.execPath, [path.resolve("dist/cli.js"), "login", "agent-plan", "--json", ...args], {
    cwd: home, timeout: 5000, encoding: "utf8",
    env: { HOME: home, ONLYLOOPS_HOME: home, PATH: home, INSTALL_LOG: log, ONLYLOOPS_AGENT_PLAN_SOURCE: registry + name },
  });
  expect(run([]).status).toBe(3);
  for (const flag of ["-m", "-s", "-p", "--image", "--extension"]) {
    const invalid = run(["--yes", flag]);
    expect(invalid.status).toBe(2);
    expect(JSON.parse(invalid.stdout)).toMatchObject({ code: "usage_error", exit_code: 2 });
  }
  expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
  expect(fs.existsSync(log)).toBe(false);
  const result = run(["--yes"]);
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ code: "agent_plan_linked", data: { signin: "reused_login" } });
  expect(fs.existsSync(log)).toBe(true);
});
