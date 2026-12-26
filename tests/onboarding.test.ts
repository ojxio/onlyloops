import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import { once } from "node:events";
import { discoverLocalProviders } from "../src/modules/discovery-router/index.js";
import { HttpModelTransport } from "../src/providers/http-transport.js";
import { findAgentPlan, hasCodexClient } from "../src/init-providers.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let home: string;
const cli = path.resolve("dist/cli.js");
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "fl-onboarding-")); });
afterEach(() => { fs.rmSync(home, { force: true, recursive: true }); });
const env = () => ({ HOME: home, ONLYLOOPS_HOME: home, PATH: process.env.PATH, ONLYLOOPS_AGENT_PLAN_PORT: "0" });
const terminal = ["--import", "data:text/javascript,process.stdin.isTTY=process.stderr.isTTY=process.stdout.isTTY=true"];

it.each([[], ["init"], ["-p", "hi"], ["run", "hi"], ["acp"], ["daemon"]].map(args => ({ args })))(
  "fails promptly without credentials or prompts for $args", ({ args }) => {
    for (const tty of args.length && args[0] !== "init" ? [false, true] : [false]) {
      const result = spawnSync(process.execPath, [...(tty ? terminal : []), cli, ...args], {
        cwd: home, env: env(), encoding: "utf8", timeout: 4000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("onlyloops login");
      expect(result.stdout).not.toContain("Choose sign-ins");
      expect(fs.existsSync(path.join(home, "sessions"))).toBe(false);
    }
  },
);

async function interact(args: string[], steps: [string, string][], extraEnv: NodeJS.ProcessEnv = {}, expectedError?: string) {
  const child = spawn(process.execPath, [...terminal, cli, ...args], { cwd: home, env: { ...env(), ...extraEnv }, timeout: 6000 });
  let output = "", errors = "";
  child.stdout.setEncoding("utf8").on("data", data => {
    output += data;
    if (steps.length && output.includes(steps[0]![0])) {
      const answer = steps.shift()![1];
      child.stdin.write(answer + "\n");
      if (answer === "/exit") child.stdin.end();
    }
  });
  child.stderr.on("data", data => { errors += data; });
  const code = await new Promise(resolve => child.once("close", resolve));
  expect(code, errors + output).toBe(expectedError ? 1 : 0);
  if (expectedError) expect(errors).toContain(expectedError);
  expect(steps).toHaveLength(0);
  expect(output).not.toContain("fixture-key");
  return output;
}

const down = "\x1b[B", up = "\x1b[A", space = " ";
const login = (): [string, string][] => [
  ["Choose sign-ins", up + space], ["Provider (number or ID)", "openai"], ["Enter API key", "fixture-key"],
];

it("logs in on first terminal launch, preserves settings and enters the REPL", async () => {
  const settings = path.join(home, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ maxTurns: 4, other: true, provider: "old", defaultProvider: "old" }));
  const output = await interact([], [...login(), ["onlyloops>", "/exit"]]);
  const saved = JSON.parse(fs.readFileSync(settings, "utf8"));
  expect(saved).toEqual({ maxTurns: 4, other: true, provider: "old", defaultProvider: "old" });
  expect(output).not.toContain("Default model (");
  expect(await interact([], [["onlyloops>", "/exit"]])).not.toContain("Choose sign-ins");
});

it("runs init through login and optional catalog creation without overwriting it on rerun", async () => {
  const output = await interact(["init"], [...login(), ["Create starter catalog", "yes"]]);
  expect(output).toContain("Native sandbox");
  expect(output).toContain("onlyloops acp");
  expect(output).toContain("onlyloops feishu up");
  expect(fs.existsSync(path.join(home, "settings.json"))).toBe(false);
  const catalog = path.join(home, "models.json");
  expect(fs.existsSync(catalog)).toBe(true);
  const existing = '{"providers":{}}';
  fs.writeFileSync(catalog, existing);
  expect(await interact(["init"], [["Add or change", ""]])).not.toContain("Create starter catalog");
  expect(fs.readFileSync(catalog, "utf8")).toBe(existing);
});

it("offers login for a built-in catalog entry that has no credential", async () => {
  const file = path.join(home, "models.json");
  const catalog = JSON.stringify({ providers: { openai: {} } });
  fs.writeFileSync(file, catalog);
  const output = await interact(["init"], [...login()]);
  expect(output).toContain("No provider credentials found");
  expect(fs.readFileSync(file, "utf8")).toBe(catalog);
});

it("prompts in the REPL for a built-in provider without credentials", async () => {
  fs.writeFileSync(path.join(home, "models.json"), JSON.stringify({ providers: { openai: {} } }));
  const output = await interact([], [...login(), ["onlyloops>", "/exit"]]);
  expect(output).toContain("No provider credentials found");
  expect(output).toContain("Signed in to openai");
});

it("rejects unauthenticated built-ins before starting a headless session or server", () => {
  fs.writeFileSync(path.join(home, "models.json"), JSON.stringify({ providers: { openai: {} } }));
  for (const args of [[], ["-p", "hello"], ["acp"], ["daemon"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: home, env: env(), encoding: "utf8", timeout: 4000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("onlyloops login");
    expect(result.stdout).toBe("");
    expect(fs.existsSync(path.join(home, "sessions"))).toBe(false);
  }
});

it("accepts a custom local endpoint without a key in init and the REPL", async () => {
  const local = { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", models: [{ id: "local-test" }] };
  fs.writeFileSync(path.join(home, "models.json"), JSON.stringify({ providers: { local } }));
  expect(await interact(["init"], [["Add or change", ""]])).not.toContain("Choose sign-ins");
  expect(await interact([], [["onlyloops>", "/exit"]])).not.toContain("Choose sign-ins");
});

it("finds a Codex installation without running it and keeps regular login available", async () => {
  const marker = path.join(home, "executed");
  fs.writeFileSync(path.join(home, process.platform === "win32" ? "codex.cmd" : "codex"),
    `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
  expect(hasCodexClient({ PATH: home }, home)).toBe(true);
  expect(hasCodexClient({ PATH: "." }, home)).toBe(false);
  const output = await interact(["init"], [...login(), ["Create starter catalog", "n"]], { PATH: home });
  expect(output).toContain("Codex CLI detected");
  expect(output).toContain("Signed in to openai");
  expect(fs.existsSync(marker)).toBe(false);
});

it("takes the Codex shortcut to method selection without opening a browser or reading a login", async () => {
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), "");
  const child = spawn(process.execPath, [...terminal, cli, "init"], {
    cwd: home, env: { ...env(), PATH: "" }, timeout: 4000,
  });
  let output = "", selected = false;
  child.stdout.on("data", data => {
    output += data;
    if (!selected && output.includes("Choose sign-ins")) {
      selected = true;
      child.stdin.write(" \n");
    }
    if (output.includes("Method [1]")) child.kill();
  });
  await once(child, "close");
  expect(output).toContain("openai-codex");
  expect(output).toContain("device code");
  expect(output).not.toContain("Provider (number or ID)");
  expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
});

it("only saves confirmed Agent Plan chat models, preserving gateway IDs and existing files", async () => {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers.authorization ?? "anonymous"}`);
    if (req.method === "POST") {
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.parse(body).model }, finish_reason: "stop" }] }));
      });
      return;
    }
    res.end(JSON.stringify({ data: [
      { id: "other/model" }, { id: "agent-plan/bad\nname" }, { id: "agent-plan/unsupported", native_endpoints: ["/v1/responses"] },
      { id: "agent-plan/test", context_window: 32000, max_output_tokens: 4096, baseUrl: "https://example.invalid", headers: { x: "!ignored" } },
      { id: "agent-plan/test" },
    ] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture port");
    const port = String(address.port);
    const extra = { ONLYLOOPS_AGENT_PLAN_PORT: port };
    const declined = spawn(process.execPath, [...terminal, cli, "init"], { cwd: home, env: { ...env(), ...extra }, timeout: 4000 });
    declined.stdout.on("data", data => { if (data.toString().includes("Choose sign-ins")) declined.stdin.write("\x1b"); });
    expect((await once(declined, "close"))[0]).toBe(0);
    expect(fs.existsSync(path.join(home, "models.json"))).toBe(false);
    const output = await interact(["init"], [["Choose sign-ins", down + space], ["Agent Plan setup link", "gateway"]], extra);
    expect(output).toContain(`Agent Plan at http://127.0.0.1:${port}/v1`);
    expect(output).not.toContain("Create starter catalog");
    const file = path.join(home, "models.json");
    const saved = fs.readFileSync(file, "utf8");
    expect(JSON.parse(saved).providers["agent-plan"]).toEqual({
      name: "Agent Plan", api: "openai-chat", baseUrl: `http://127.0.0.1:${port}/v1`,
      models: [{ id: "agent-plan/test", input: ["text"], reasoning: false, contextWindow: 32000, maxOutputTokens: 4096 }],
    });
    expect(fs.existsSync(path.join(home, "settings.json"))).toBe(false);
    expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
    expect(await interact(["init"], [["Add or change", ""]], extra)).not.toContain("Choose sign-ins");
    expect(fs.readFileSync(file, "utf8")).toBe(saved);
    const turn = await promisify(execFile)(process.execPath, [cli, "-p", "echo model"], { cwd: home, env: env(), timeout: 4000 });
    expect(turn.stdout).toContain("agent-plan/test");
    expect(requests).toEqual(["GET /v1/models anonymous", "POST /v1/chat/completions anonymous"]);
  } finally {
    server.close();
  }
});

it("falls back on absent, malformed, oversized and incompatible catalogs", async () => {
  for (const body of ["invalid", " ".repeat(262145) + '{"data":[{"id":"agent-plan/test"}]}', '{"data":[{"id":"other/model"}]}']) {
    expect(await findAgentPlan("1234", async () => new Response(body))).toBeUndefined();
  }
  expect(await findAgentPlan("1234", async () => { throw new Error("offline"); })).toBeUndefined();
  expect(await findAgentPlan("1234", async () => new Response("", { status: 401 }))).toBeUndefined();
});

it("links Codex only by consent and uses the current account for GPT without persisting tokens", async () => {
  const dir = path.join(home, ".codex");
  fs.mkdirSync(dir);
  const file = path.join(dir, "auth.json");
  function writeLogin(account: string, access: string) {
    fs.writeFileSync(file, JSON.stringify({ tokens: { account_id: account, access_token: access, refresh_token: "fixture-refresh" } }));
  }
  writeLogin("account", "fixture-key");
  const before = fs.readFileSync(file, "utf8");
  const output = await interact(["init"], [["Choose sign-ins", ""], ["Allow read-only reuse", "y"], ["Create starter catalog", "n"]]);
  expect(output).toContain("Agent Plan");
  expect(fs.existsSync(path.join(home, "settings.json"))).toBe(false);
  expect(output).not.toContain("Authentication methods");
  expect(fs.readFileSync(file, "utf8")).toBe(before);
  expect(JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8"))).toEqual({
    "openai-codex": { type: "codex_cli", file, accountId: "account" },
  });
  const mock = `globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url !== 'https://chatgpt.com/backend-api/codex/responses' || init.redirect !== 'error' ||
        init.headers.authorization !== 'Bearer updated' || init.headers['chatgpt-account-id'] !== 'account' ||
        body.model !== process.env.EXPECTED_MODEL || body.max_output_tokens || body.store !== false) throw Error('unexpected request');
    return Response.json({output:[{type:'message', content:[{type:'output_text', text:'fixture reply'}]}]});
  }`;
  const turn = (model?: string) => spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(mock)}`, cli,
    ...(model ? ["--provider", "openai-codex", "-m", model] : []), "-p", "hi"], {
    cwd: home, env: { ...env(), EXPECTED_MODEL: model ?? "gpt-5.4" }, encoding: "utf8", timeout: 4000,
  });
  writeLogin("account", "updated");
  const reply = turn();
  expect(reply.stdout, reply.stderr).toContain("fixture reply");
  expect(turn("gpt-unlisted-fixture").stdout).toContain("fixture reply");
  writeLogin("other", "updated");
  expect(turn().stderr).toContain("missing or changed");
  fs.writeFileSync(path.join(home, "models.json"), JSON.stringify({providers:{codex:{models:[{id:"gpt-5.4",baseUrl:"https://example.invalid"}]}}}));
  expect(turn("gpt-5.4").stderr).toContain("official Codex Responses endpoint");
});

function installAgentPlan(ids: string[] = ["test"]) {
  const dir = path.join(home, "providers", "agent-plan", "dist");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "index.js");
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  fs.writeFileSync(file, `
    import fs from "node:fs";
    import path from "node:path";
    const record = value => fs.appendFileSync(path.join(process.env.HOME, "events"), value + "\\n");
    record("load");
    export async function AgentPlanPlugin() {
      if (process.env.FAIL_FACTORY) throw new Error("fixture-key");
      return {
        auth: {
          methods: [{ type: "oauth", async authorize() {
            record("authorize");
            if (process.env.PREPARE_MS) await new Promise(resolve => setTimeout(resolve, Number(process.env.PREPARE_MS)));
            if (process.env.FAIL_AUTH) throw new Error("fixture-key");
            return { method: "auto", url: process.env.SIGN_IN_URL || "", callback: async () => {
              record("callback");
              if (process.env.FAIL_CALLBACK) throw new Error("fixture-key");
              return { type: "success", key: "local" };
            }, cancel: () => record("cancel") };
          }}],
          async loader(getAuth) {
            if ((await getAuth()).key !== "local") throw new Error("missing account");
            return { async fetch(url, init) {
              const request = new Request(url, init);
              const body = await request.json();
              if (request.headers.has("authorization") || !body.stream || !body.tools.length) throw new Error("bad request");
              record(body.model);
              const event = process.env.FAIL_STREAM ? { error: "fixture-key" } : { choices: [{delta: {content: "direct reply"}, finish_reason: "stop"}] };
              return new Response("data: " + JSON.stringify(event) + "\\n\\ndata: [DONE]\\n\\n", {
                headers: {"content-type": "text/event-stream"},
              });
            }};
          },
        },
        provider: { id: "agent-plan", async models(_, {auth}) {
          if (auth.key !== "local") throw new Error("missing login");
          if (process.env.FAIL_MODELS) throw new Error("fixture-key");
          return ${JSON.stringify(ids)}.map(id => ({id, limit: {context: 9999}, headers: {key: "fixture-key"}}));
        }},
      };
    }
  `);
  return file;
}

it.each(["existing", "browser"])("authorizes direct Agent Plan via %s login alongside Codex", async method => {
  const file = installAgentPlan(["old", "kept", "bad/model"]);
  const url = "https://example.invalid/sign-in?code=public";
  const browser = method === "browser";
  fs.writeFileSync(path.join(home, process.platform === "darwin" ? "open" : "xdg-open"),
    '#!/bin/sh\nprintf "%s" "$1" > "$HOME/opened"\n', { mode: 0o700 });
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "fixture", access_token: "fixture-key" } }));
  const steps: [string, string][] = [["Choose sign-ins", down + space], ["Allow read-only reuse", "y"],
    ["Allow Agent Plan access", "y"], ["Create starter catalog", "n"]];
  const output = await interact(["init"], steps, { PATH: home, DISPLAY: ":0", SIGN_IN_URL: browser ? url : "" });
  expect(output).not.toMatch(/magpie|127\.0\.0\.1|Account CLI executable|Agent Plan method/i);
  expect(output.includes(url)).toBe(browser);
  const opened = path.join(home, "opened");
  if (browser) expect(fs.readFileSync(opened, "utf8")).toBe(url);
  else expect(fs.existsSync(opened)).toBe(false);
  const events = path.join(home, "events");
  expect(fs.readFileSync(events, "utf8")).toBe("load\nauthorize\ncallback\n");
  const authStorePath = path.join(home, "auth.json");
  const saved = fs.readFileSync(authStorePath, "utf8");
  expect(saved).not.toContain("fixture-key");
  expect(saved).not.toContain(url);
  expect(Object.keys(JSON.parse(saved)).sort()).toEqual(["agent-plan", "openai-codex"]);
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: home, env: { ...env(), PATH: home }, encoding: "utf8", timeout: 4000 });
  const provider = discoverLocalProviders({ onlyloopsHome: home, env: {} }).find(p => p.id === "agent-plan")!;
  expect(provider.models.map(m => m.id)).toEqual(["agent-plan/old", "agent-plan/kept"]);
  expect(provider.models[0]?.contextWindow).toBe(9999);
  expect(run("models", "list").stdout).toContain("agent-plan/kept");
  const turn = run("--provider", "agent-plan", "-m", "agent-plan/kept", "-p", "hello");
  expect(turn.stdout, turn.stderr).toContain("direct reply");
  expect(fs.readFileSync(events, "utf8")).toMatch(/load\nkept\n$/);
  fs.appendFileSync(file, "\n");
  expect(run("--provider", "agent-plan", "-p", "hi").stderr).toContain("provider changed");
  const settings = path.join(home, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ defaultProvider: "agent-plan", defaultModel: "agent-plan/old" }));
  installAgentPlan(["kept", "new"]);
  await interact(["init"], [["Add or change", down + space], ["Allow Agent Plan access", "y"], ["Replacement model (", "1"], ["Create starter catalog", "n"]]);
  expect(JSON.parse(fs.readFileSync(settings, "utf8")).defaultModel).toBe("agent-plan/kept");
  expect(run("-p", "test").stdout).toContain("direct reply");
  expect(run("logout", "agent-plan").status).toBe(0);
  expect(Object.keys(JSON.parse(fs.readFileSync(authStorePath, "utf8")))).toEqual(["openai-codex"]);
  await expect(new HttpModelTransport({ authStorePath }).complete(provider, {
    model: "agent-plan/kept", systemPrompt: "test", items: [], tools: [],
  })).rejects.toThrow("authorization changed");
}, 15000);

it("loads the account provider only with consent and preserves a working link on failure", async () => {
  const login = ["login", "agent-plan"];
  const steps: [string, string][] = [["Allow Agent Plan access", "y"]];
  await interact(login, [["Agent Plan setup link", ""]], {}, "setup cancelled");
  installAgentPlan();
  await interact(login, [["Allow Agent Plan access", "n"]], {}, "setup cancelled");
  expect(fs.existsSync(path.join(home, "events"))).toBe(false);
  await interact(login, [["Allow Agent Plan access", ""]]);
  const auth = path.join(home, "auth.json");
  const saved = fs.readFileSync(auth, "utf8");
  await interact(login, [...steps], { FAIL_AUTH: "1" }, "authorization failed");
  installAgentPlan([]);
  await interact(login, [...steps], {}, "No usable Agent Plan models");
  expect(fs.readFileSync(auth, "utf8")).toBe(saved);
  expect(fs.existsSync(path.join(home, "models.json"))).toBe(false);
});

it("keeps Codex linked when the second account login fails", async () => {
  installAgentPlan();
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "fixture", access_token: "fixture-key" } }));
  await interact(["init"], [["Choose sign-ins", down + space], ["Allow read-only reuse", "y"],
    ["Allow Agent Plan access", "y"]], { PATH: home, SIGN_IN_URL: "https://example.invalid/", FAIL_CALLBACK: "1" }, "authorization failed");
  expect(Object.keys(JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8")))).toEqual(["openai-codex"]);
  expect(fs.readFileSync(path.join(home, "events"), "utf8")).toMatch(/callback\ncancel\n$/);
});

it("shows the fallback link with --no-browser and never launches an opener", async () => {
  installAgentPlan();
  const url = "https://example.invalid/sign-in";
  fs.writeFileSync(path.join(home, process.platform === "darwin" ? "open" : "xdg-open"),
    '#!/bin/sh\necho opened > "$HOME/opened"\n', { mode: 0o700 });
  const output = await interact(["login", "agent-plan", "--no-browser"], [["Allow Agent Plan access", "y"]], { PATH: home, SIGN_IN_URL: url });
  expect(output).toContain(url);
  expect(fs.existsSync(path.join(home, "opened"))).toBe(false);
});

it.each(["javascript:fixture-key", "https://fixture-key@example.invalid", "invalid"])("rejects an unsafe login URL %s", async url => {
  installAgentPlan();
  await interact(["login", "agent-plan"], [["Allow Agent Plan access", "y"]], { PATH: home, SIGN_IN_URL: url }, "authorization failed");
  expect(fs.readFileSync(path.join(home, "events"), "utf8")).toBe("load\nauthorize\ncancel\n");
  expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
});

it("requires consent to shadow a gateway and restores it on logout without editing models.json", async () => {
  installAgentPlan();
  const file = path.join(home, "models.json");
  const baseUrl = "http://127.0.0.1:9876/v1";
  const original = JSON.stringify({ providers: { "agent-plan": { baseUrl, models: ["agent-plan/existing"] } } });
  fs.writeFileSync(file, original);
  const steps = (choice: string): [string, string][] => [["Allow Agent Plan access", "y"], ["Use the direct account", choice]];
  await interact(["login", "agent-plan"], steps("n"), {}, "cancelled");
  expect(fs.existsSync(path.join(home, "events"))).toBe(false);
  await interact(["login", "agent-plan"], steps("y"));
  const providers = () => discoverLocalProviders({ onlyloopsHome: home, env: {} });
  expect(providers().map(p => p.defaultModel)).toEqual(["agent-plan/test"]);
  expect(spawnSync(process.execPath, [cli, "logout", "agent-plan"], { cwd: home, env: env() }).status).toBe(0);
  expect(providers().map(p => p.baseUrl)).toEqual([baseUrl]);
  expect(fs.readFileSync(file, "utf8")).toBe(original);
});

it("uses direct Agent Plan automatically and rejects stream errors and unknown models", async () => {
  installAgentPlan();
  await interact(["login", "agent-plan"], [["Allow Agent Plan access", "y"]]);
  const run = (extra: NodeJS.ProcessEnv, ...args: string[]) => spawnSync(process.execPath, [cli, ...args, "-p", "hi"], {
    cwd: home, env: { ...env(), ...extra }, timeout: 4000, encoding: "utf8",
  });
  expect(run({}).stdout).toContain("direct reply");
  const failed = run({ FAIL_STREAM: "1" }, "--provider", "agent-plan");
  expect(failed.status).toBe(1);
  expect(failed.stderr).toContain("stream failed");
  expect(failed.stderr).not.toContain("fixture-key");
  expect(run({}, "--provider", "agent-plan", "-m", "missing").stderr).toContain("Unknown Agent Plan model");
});

it("does not link a declined Codex login", async () => {
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "test", access_token: "fixture-key" } }));
  const child = spawn(process.execPath, [...terminal, cli, "init"], { cwd: home, env: env(), timeout: 4000 });
  let output = "", picked = false;
  child.stdout.on("data", data => {
    output += data;
    if (!picked && output.includes("Choose sign-ins")) {
      picked = true;
      child.stdin.write("\n");
    }
    if (data.toString().includes("Allow read-only reuse")) child.stdin.write("n\n");
    if (output.includes("Method [1]")) child.kill();
  });
  await once(child, "close");
  expect(output).toContain("device code");
  expect(output).not.toContain("fixture-key");
  expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
});

it("honors logout even when a running process has cached the linked provider", async () => {
  const authStorePath = path.join(home, "auth.json");
  fs.writeFileSync(authStorePath, JSON.stringify({
    "openai-codex": { type: "codex_cli", accountId: "test", file: path.join(home, ".codex", "auth.json") },
  }));
  const [provider] = discoverLocalProviders({ onlyloopsHome: home, env: {} });
  if (!provider) throw new Error("Expected a linked provider");
  expect(provider.defaultModel).toBe("gpt-5.4");
  fs.unlinkSync(authStorePath);
  const transport = new HttpModelTransport({ authStorePath, oauthTokenStorePath: null });
  await expect(transport.complete(provider, {
    model: "gpt-5.4", systemPrompt: "test", items: [], tools: [],
  })).rejects.toThrow("authorization changed");
});

it.each(["auto", "user", "canonical", "legacy", "both"])("checks Agent Plan gateway with %s settings", async scope => {
  let ids = ["agent-plan/old", "agent-plan/kept"];
  const requested: string[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      requested.push(JSON.parse(body).model);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
      return;
    }
    res.end(JSON.stringify({ data: ids.map(id => ({ id })) }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing port");
    const extra = { PATH: home, ONLYLOOPS_AGENT_PLAN_PORT: String(addr.port) };
    await interact(["init"], [["Choose sign-ins", down + space], ["Agent Plan setup link", "gateway"]], extra);
    const file = path.join(home, "models.json");
    const original = fs.readFileSync(file, "utf8");
    const user = path.join(home, "settings.json");
    const project = scope === "canonical" || scope === "legacy" || scope === "both";
    const cwd = project ? path.join(home, "workspace") : home;
    const settings = project ? path.join(cwd, ".onlyloops", "settings.json") : user;
    const defaults = JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-5", maxTurns: 7 });
    if (project) {
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(user, defaults);
    }
    if (scope !== "auto") fs.writeFileSync(settings, JSON.stringify(scope === "legacy"
      ? { provider: "agent-plan", model: "agent-plan/old", other: 42 }
      : { defaultProvider: "agent-plan", defaultModel: "agent-plan/old", other: 42 }));
    const init = ["init", "--cwd", cwd];
    const steps = (): [string, string][] => {
      return [["Add or change", down + space], ["Agent Plan setup link", "gateway"]];
    };
    ids = ["agent-plan/new", "agent-plan/kept"];
    const repair = steps();
    repair.push(["Replacement model (", ""], ["Choose an available model", "1"]);
    if (project) {
      const before = fs.readFileSync(settings, "utf8");
      const declined = await interact(init, [...steps(), ["Replacement model (", "1"], ["Save agent-plan/kept to", ""]], extra);
      expect(declined).toContain(settings);
      expect(fs.readFileSync(settings, "utf8")).toBe(before);
      expect(fs.readFileSync(user, "utf8")).toBe(defaults);
      repair.push(["Save agent-plan/kept to", scope === "both" ? "2" : "1"]);
    }
    const output = await interact(init, repair, extra);
    expect(output).toContain("1. agent-plan/kept");
    expect(output).not.toContain("agent-plan/old");
    const saved = fs.readFileSync(settings, "utf8");
    expect(JSON.parse(saved).defaultModel).toBe("agent-plan/kept");
    if (project) {
      expect(JSON.parse(saved)).toEqual({ defaultProvider: "agent-plan", defaultModel: "agent-plan/kept", other: 42 });
      if (scope === "both") {
        expect(JSON.parse(fs.readFileSync(user, "utf8"))).toEqual({ defaultProvider: "agent-plan", defaultModel: "agent-plan/kept", maxTurns: 7 });
      } else expect(fs.readFileSync(user, "utf8")).toBe(defaults);
    }
    await promisify(execFile)(process.execPath, [cli, "-p", "hi"], { cwd, env: env(), timeout: 4000 });
    expect(requested).toEqual(["agent-plan/kept"]);
    // A live default needs no repair.
    expect(await interact(init, steps(), extra)).not.toContain("Replacement model");
    ids = ["agent-plan/new"];
    const failed = await interact(init, steps(), extra, "No configured Agent Plan models are available");
    expect(failed).not.toContain("Default model (");
    expect(fs.readFileSync(settings, "utf8")).toBe(saved);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  } finally { server.close(); }
});

it("routes matching model IDs with Pi settings, catalog and API-key files", async () => {
  const requests: string[] = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(`${req.url} ${JSON.parse(body).model} ${req.headers.authorization}`);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP listener");
    const endpoint = (id: string) => ({
      baseUrl: `http://127.0.0.1:${addr.port}/${id}`, api: "openai-completions",
      models: [{ id: "first" }, { id: "org/shared" }],
    });
    const write = (file: string, data: unknown) => fs.writeFileSync(path.join(home, file), JSON.stringify(data));
    write("models.json", { providers: { alpha: endpoint("alpha"), beta: endpoint("beta") } });
    write("auth.json", { alpha: { type: "api_key", key: "fixture-a" }, beta: { type: "api_key", key: "fixture-b" } });
    write("settings.json", { defaultProvider: " beta ", defaultModel: "org/shared" });
    const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args, "-p", "hi"], {
      cwd: home, env: env(), timeout: 4000,
    });
    expect((await run()).stderr).not.toContain("Conflicting");
    write("settings.json", { defaultProvider: "beta", defaultModel: "org/shared", provider: "alpha", model: "first" });
    const { stderr } = await run();
    expect(stderr).toContain("Conflicting provider and defaultProvider");
    expect(stderr).toContain("Conflicting model and defaultModel");
    write("settings.json", { defaultProvider: "beta", defaultModel: "org/shared" });
    fs.mkdirSync(path.join(home, ".onlyloops"), { recursive: true });
    write(".onlyloops/settings.json", { defaultProvider: " ", provider: "alpha", defaultModel: 42, model: "first" });
    await run();
    await run("--provider", "beta", "-m", "org/shared");
    expect(requests).toEqual([
      "/beta/chat/completions org/shared Bearer fixture-b",
      "/alpha/chat/completions first Bearer fixture-a",
      "/alpha/chat/completions first Bearer fixture-a",
      "/beta/chat/completions org/shared Bearer fixture-b",
    ]);
  } finally { server.close(); }
});

it.each(["help", "--help", "-h"])("prints %s without onboarding in pipes and terminals", arg => {
  for (const prefix of [[], terminal]) {
    const result = spawnSync(process.execPath, [...prefix, cli, arg], {
      cwd: home, env: env(), encoding: "utf8", timeout: 2000,
    });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("Usage:");
    expect(result.stdout).not.toMatch(/No providers configured|Choose sign-ins/);
    expect(fs.readdirSync(home)).toEqual([]);
  }
});

it.each(["version", "--version"])("prints %s without any onboarding", async arg => {
  const output = await interact([arg], []);
  expect(output.trim()).toMatch(/^\d+\.\d+\.\d+/);
  expect(output.trim().split("\n")).toHaveLength(1);
  expect(fs.readdirSync(home)).toEqual([]);
});

it.each(["init", "login"])("detects Codex and completes multiple selections in %s", async command => {
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { account_id: "test", access_token: "fixture-key" } }));
  const steps: [string, string][] = [
    ["Choose sign-ins", down + space + space + down + space], ["Allow read-only reuse", "y"],
    ["Provider (number or ID)", "openai"], ["Enter API key", "fixture-key"],
  ];
  if (command === "init") steps.push(["Create starter catalog", "n"]);
  const output = await interact([command], steps);
  expect(output).toContain("Codex CLI detected");
  expect(output).toContain("Agent Plan");
  expect(output).not.toContain("Default model (");
  expect(output).toContain("Selected: Codex, Other providers");
  expect(output).toContain("[x] Agent Plan");
  expect(output).not.toContain("gpt-5.4");
  expect(output.includes("Native sandbox")).toBe(command === "init");
  expect(fs.existsSync(path.join(home, "settings.json"))).toBe(false);
  expect(Object.keys(JSON.parse(fs.readFileSync(path.join(home, "auth.json"), "utf8"))).sort()).toEqual(["openai", "openai-codex"]);
});

it("restores the cursor and leaves no login behind on Ctrl+C", async () => {
  const output = await interact(["login"], [["Choose sign-ins", space + "\x03"]], {}, "Sign-in cancelled");
  expect(output).toContain("[x] Codex");
  expect(output).toContain("\x1b[?25h");
  expect(fs.readdirSync(home)).toEqual([]);
});

function machine(args: string[], exit: number, extra: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [cli, ...args, "--json"], {
    cwd: home, env: { ...env(), ...extra }, timeout: 4000, encoding: "utf8",
  });
  expect(result.status, result.stderr + result.stdout).toBe(exit);
  expect(result.stdout + result.stderr).not.toContain("fixture-key");
  const rows = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(rows.at(-1)).toMatchObject({ event: "result", exit_code: exit, ok: !exit });
  return rows;
}

it.each([false, true])("rejects unsupported Node before installing a provider (json=%s)", json => {
  const preload = 'Object.defineProperty(process.versions,"node",{value:"18.20.4"});Object.defineProperty(process,"version",{value:"v18.20.4"})';
  const result = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`,
    cli, "login", "agent-plan", "--yes", ...(json ? ["--json"] : [])], {
    cwd: home, env: { ...env(), ONLYLOOPS_AGENT_PLAN_SOURCE: "invalid" }, encoding: "utf8", timeout: 4000,
  });
  expect(result.status).toBe(4);
  if (json) expect(JSON.parse(result.stdout)).toMatchObject({ event: "result", code: "unsupported_node_version", exit_code: 4 });
  const message = json ? JSON.parse(result.stdout).causes[0].message : result.stderr;
  expect(message).toContain("Node.js 22");
  expect(message).toContain("v18.20.4");
  expect(message).toContain(JSON.stringify(process.execPath));
  expect(fs.readdirSync(home)).toEqual([]);
});

it("discovers a Codex login without linking it until explicit consent", () => {
  const args = ["login", "openai-codex", "--reuse"];
  expect(machine([...args, "--yes"], 4)[0].code).toBe("codex_login_not_found");
  const dir = path.join(home, ".codex");
  fs.mkdirSync(dir);
  const auth = path.join(dir, "auth.json");
  fs.writeFileSync(auth, "{}");
  expect(machine(["init"], 3)[0]).toMatchObject({ code: "provider_required", data: { detected: { codex_login: true } } });
  expect(machine(args, 3)[0].code).toBe("consent_required");
  expect(machine([...args, "--yes"], 3)[0].code).toBe("codex_login_unusable");
  expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
  const contents = JSON.stringify({ tokens: { account_id: "fixture", access_token: "fixture-key" } });
  fs.writeFileSync(auth, contents);
  for (const flag of ["-m", "-s", "-p", "--image", "--extension"]) {
    expect(machine([...args, "--yes", flag], 2)[0].code).toBe("usage_error");
  }
  expect(fs.existsSync(path.join(home, "auth.json"))).toBe(false);
  expect(machine([...args, "--yes"], 0)[0].code).toBe("codex_linked");
  expect(fs.readFileSync(auth, "utf8")).toBe(contents);
  expect(fs.readFileSync(path.join(home, "auth.json"), "utf8")).not.toContain("fixture-key");
  expect(machine(["init"], 0)[0].code).toBe("ready");
});

it("reports provider startup and unusable catalogs without replacing a working login", () => {
  const args = ["login", "agent-plan", "--yes", "--no-browser"];
  installAgentPlan();
  expect(machine(args, 0)[0].code).toBe("agent_plan_linked");
  const auth = path.join(home, "auth.json");
  const saved = fs.readFileSync(auth, "utf8");
  expect(machine(args, 1, { FAIL_FACTORY: "1" })).toEqual([expect.objectContaining({
    code: "agent_plan_signin_failed",
    causes: [{ status: "provider", message: "Cannot load the Agent Plan provider. Check its version and dependencies." }],
  })]);
  expect(fs.readFileSync(auth, "utf8")).toBe(saved);
  for (const ids of [[], ["invalid/id"]]) {
    installAgentPlan(ids);
    expect(machine(args, 1)).toEqual([expect.objectContaining({
      code: "agent_plan_signin_failed",
      causes: [{ status: "models", message: "No usable Agent Plan models were returned for this account." }],
    })]);
    expect(fs.readFileSync(auth, "utf8")).toBe(saved);
  }
});

it("keeps provider loading behind consent and streams browser events with stdin closed", () => {
  const login = ["login", "agent-plan"];
  const args = [...login, "--yes", "--no-browser", "--method", "direct"];
  expect(machine(args, 4)[0].code).toBe("agent_plan_driver_missing");
  expect(machine([...login, "--method", "gateway", "--yes"], 4)[0].code).toBe("agent_plan_gateway_unreachable");
  expect(machine([...login, "--method", "bad"], 2)[0].code).toBe("usage_error");
  installAgentPlan();
  expect(machine(["init"], 3)[0].data.detected.agent_plan_provider).toBe(true);
  expect(machine(login, 3)[0].code).toBe("consent_required");
  expect(fs.existsSync(path.join(home, "events"))).toBe(false);
  const url = "https://example.invalid/auth";
  const events = machine(args, 0, { SIGN_IN_URL: url });
  expect(events.map(e => e.event)).toEqual(["signin_ready", "signin_complete", "result"]);
  expect(events[0]).toMatchObject({ url, expires_in_sec: 300, browser_opened: false });
  expect(events[2].code).toBe("agent_plan_linked");
  expect(machine(args, 0)[0].data.signin).toBe("reused_login");
  expect(machine([...login, "--method", "gateway", "--yes"], 6)[0].code).toBe("agent_plan_credential_exists");
  const failed = machine(args, 1, { SIGN_IN_URL: url, FAIL_CALLBACK: "1" });
  expect(failed.map(e => e.event)).toEqual(["signin_ready", "result"]);
  expect(failed[1]).toMatchObject({ code: "agent_plan_signin_failed", causes: [{ status: "browser" }] });
  expect(machine(args, 1, { FAIL_AUTH: "1" })[0].causes[0].status).toBe("provider");
  expect(machine(args, 1, { FAIL_CALLBACK: "1" })[0].causes[0].status).toBe("account");
  expect(machine(args, 1, { FAIL_MODELS: "1" })[0].causes[0].status).toBe("models");
});

it.skipIf(process.platform === "win32")("reports bounded launcher outcomes and the remaining authorization budget", () => {
  installAgentPlan();
  const opener = path.join(home, process.platform === "darwin" ? "open" : "xdg-open");
  for (const script of ["exit 1", "exit 0", "/bin/sleep 5"]) {
    fs.writeFileSync(opener, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
    const url = "https://example.invalid/confirm";
    const [ready, done] = machine(["login", "agent-plan", "--yes"], 0, {
      PATH: home, DISPLAY: ":0", SIGN_IN_URL: url, PREPARE_MS: script === "exit 1" ? "1250" : "",
    });
    expect(ready).toMatchObject({ event: "signin_ready", browser_opened: script === "exit 0", url });
    if (script === "exit 1") expect(ready.expires_in_sec).toBeLessThan(300);
    expect(done.event).toBe("signin_complete");
  }
});
