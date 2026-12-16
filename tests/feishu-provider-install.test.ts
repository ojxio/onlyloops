import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const id = "cli_0123456789abcdef";
const name = "@team/onlyloops-feishu-tsp";
const registry = "https://registry.example.invalid/";
const link = registry + name;
let home: string, target: string, log: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "bot install "));
  fs.writeFileSync(path.join(home, "package.json"), '{"type":"commonjs"}');
  target = path.join(home, "feishu", "provider.mjs");
  log = path.join(home, "calls");
  fs.writeFileSync(path.join(home, "npm"), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.INSTALL_LOG, JSON.stringify(process.argv.slice(2))+'\\n');
const key = 'node_modules/${name}', version = '1.2.3';
fs.mkdirSync(key + '/dist', {recursive:true});
fs.writeFileSync(key + '/package.json', JSON.stringify({name:'${name}', type:'module', version}));
fs.writeFileSync('package-lock.json', JSON.stringify({packages:{[key]:{
  version, resolved:'${registry}provider.tgz', integrity:'sha512-'+'A'.repeat(86)+'=='
}}}));
fs.writeFileSync(key + '/dist/index.js', \`
  class Client { async request() { return {code:0,bot:{open_id:'ou_bot',app_name:'Test bot'}}; } }
  export default appId => ({appId, clientAssertionProvider:{retrieveToken(){}},
    sdk:{Client,DefaultCache:class{},WSClient:class{},EventDispatcher:class{}}});
\`);
`, { mode: 0o700 });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

async function run(args: string[], answers: [string, string][], source = link, tty = true) {
  const flags = tty ? ["--import", "data:text/javascript,process.stdin.isTTY=process.stderr.isTTY=true"] : [];
  const cli = spawn(process.execPath, [...flags, path.resolve("dist/cli.js"), "feishu", ...args, "--app-id", id], {
    cwd: home, timeout: 4000, env: { HOME: home, ONLYLOOPS_HOME: home, PATH: home, INSTALL_LOG: log,
      ONLYLOOPS_FEISHU_PROVIDER_SOURCE: source, OPENAI_API_KEY: "offline-test" },
  });
  let output = "";
  for (const stream of [cli.stdout, cli.stderr]) stream.setEncoding("utf8").on("data", text => {
    output += text;
    if (answers[0] && output.includes(answers[0][0])) cli.stdin.write(answers.shift()![1] + "\n");
  });
  const [code, signal] = await once(cli, "close");
  expect(signal, output).toBeNull();
  expect(answers, output).toHaveLength(0);
  return { code, output };
}

it.each([true, false])("installs only on consent, loads and reuses the bot provider (preset %s)", async preset => {
  const answers: [string, string][] = [["user permissions?", "yes"], ["4] Cancel", "4"]];
  if (!preset) answers.unshift(["setup link", link]);
  const first = await run(["up"], answers, preset ? link : "");
  expect(first.output).toContain(`Install ${name}@1 from ${registry}`);
  expect(first.output).toContain("Installed Feishu provider 1.2.3");
  expect(first.output).toContain("No access granted");
  expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
  const again = await run(["up"], [["4] Cancel", "4"]], "invalid");
  expect(again.output).toContain("bot API reachable");
  expect(JSON.parse(fs.readFileSync(log, "utf8"))).toEqual(expect.arrayContaining([`${name}@1`, `--registry=${registry}`, "--ignore-scripts"]));
});

it("stops on refusal or a link for another provider without invoking npm", async () => {
  expect((await run(["up"], [["user permissions?", ""]])).output).toContain("installation cancelled");
  expect((await run(["up"], [], registry + "@team/onlyloops-agent-plan")).output).toContain("Expected an HTTPS");
  expect(fs.existsSync(log)).toBe(false);
  expect(fs.existsSync(target)).toBe(false);
});

it("does not install for explicit paths, broken links, automation, service startup or diagnostics", async () => {
  const skip: [string, string] = ["Enter cancels", ""];
  for (const args of [["up", "--bot-provider", target], ["up", "--json"], ["doctor"], ["start"]]) {
    const result = await run(args, args.includes(target) ? [skip] : []);
    expect(result.output).not.toContain("user permissions?");
  }
  expect((await run(["up"], [], link, false)).output).not.toContain("user permissions?");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync("missing", target);
  await run(["up"], [skip]);
  expect(fs.readlinkSync(target)).toBe("missing");
  expect(fs.existsSync(log)).toBe(false);
});
