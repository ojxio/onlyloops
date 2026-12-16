import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { setupAgentPlan } from "../src/init-providers.js";
import * as browser from "../src/modules/discovery-router/oauth-callback.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(["init", "authorize", "callback", "models"])("interrupts %s before the provider settles and discards late results", async stage => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-plan-cancel-"));
  vi.stubEnv("ONLYLOOPS_HOME", home);
  const open = vi.spyOn(browser, "openUrlInBrowser").mockImplementation(() => {});
  const rl = readline.createInterface({ input: new PassThrough() });
  const dir = path.join(home, "providers", "agent-plan", "dist");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(dir, "index.js"), `
    import fs from "node:fs";
    import { setTimeout as sleep } from "node:timers/promises";
    const root = ${JSON.stringify(home)} + "/";
    const record = value => fs.appendFileSync(root + "events", value + "\\n");
    async function step(name, signal) {
      record(name);
      if (name !== ${JSON.stringify(stage)}) return;
      signal.addEventListener("abort", () => record("abort"), { once: true });
      while (fs.existsSync(root) && !fs.existsSync(root + "release")) await sleep(5);
      if (!fs.existsSync(root)) throw new Error("fixture closed");
      record("released");
    }
    export async function AgentPlanPlugin({signal}) {
      await step("init", signal);
      return {
        provider: { id: "agent-plan", async models(_, {signal}) {
          await step("models", signal);
          return [{ id: "late" }];
        } },
        auth: { methods: [{type: "oauth", async authorize({signal}) {
          await step("authorize", signal);
          return {
            method: "auto", url: "https://example.invalid/login",
            async callback({signal}) {
              await step("callback", signal);
              return {type: "success", key: "local"};
            },
            cancel() { record("cancel"); return new Promise(() => {}); },
          };
        }}] },
      };
    }
  `);
  const events = () => fs.readFileSync(path.join(home, "events"), "utf8").trim().split("\n");
  const auth = path.join(home, "auth.json");
  fs.writeFileSync(auth, "{}\n");
  try {
    const login = setupAgentPlan(path.join(home, "models.json"), rl, async () => "y");
    await vi.waitFor(() => expect(events().at(-1)).toBe(stage));
    rl.emit("SIGINT");
    await expect(login).rejects.toThrow("sign-in cancelled");
    expect(events()).toContain("abort");
    fs.writeFileSync(path.join(home, "release"), "");
    await vi.waitFor(() => expect(events()).toContain("released"));
    const reached = ["init", "authorize", "callback", "models"];
    expect(events().filter(event => reached.includes(event))).toEqual(reached.slice(0, reached.indexOf(stage) + 1));
    expect(events().filter(event => event === "cancel")).toHaveLength(["authorize", "callback"].includes(stage) ? 1 : 0);
    expect(open).toHaveBeenCalledTimes(["init", "authorize"].includes(stage) ? 0 : 1);
    expect(fs.readFileSync(auth, "utf8")).toBe("{}\n");
    expect(rl.listenerCount("SIGINT")).toBe(0);
  } finally {
    rl.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 3000);
