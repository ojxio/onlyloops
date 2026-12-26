import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  agentPlanFile,
  authorizeAgentPlan,
  formatBrowserSignInPrompt,
  logoutAgentPlanProvider,
} from "../src/modules/discovery-router/agent-plan.js";
import { AuthStorage } from "../src/modules/discovery-router/index.js";

let home: string;
const cli = path.resolve("dist/cli.js");
const terminal = ["--import", "data:text/javascript,process.stdin.isTTY=process.stderr.isTTY=process.stdout.isTTY=true"];
const baseEnv = () => ({ HOME: home, ONLYLOOPS_HOME: home, PATH: home, ONLYLOOPS_AGENT_PLAN_PORT: "0" });

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-ap-ux-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { force: true, recursive: true });
});

function writeDriver(source: string) {
  const store = new AuthStorage({ onlyloopsHome: home });
  const file = agentPlanFile(store.authPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(file), "package.json"), '{"type":"module"}');
  fs.writeFileSync(file, source);
  return { store, file };
}

it("formats distinct browser prompt copy for manual, opened, and failed launches", () => {
  const url = "https://example.invalid/sign-in";
  expect(formatBrowserSignInPrompt(url, false, true, 295)).toContain("Open this link in your browser");
  expect(formatBrowserSignInPrompt(url, false, true, 295)).toContain("~5 min");
  expect(formatBrowserSignInPrompt(url, true, false, 120)).toContain("Opened your browser");
  expect(formatBrowserSignInPrompt(url, true, false, 120)).toContain("~2 min");
  expect(formatBrowserSignInPrompt(url, false, false, 0)).toContain("Could not open a browser automatically");
  expect(formatBrowserSignInPrompt(url, false, false, 0)).toContain(url);
  expect(formatBrowserSignInPrompt(url, false, false, 0)).toContain("Ctrl+C to cancel");
});

it.each([
  {
    name: "network cause ENOTFOUND",
    err: "Object.assign(new TypeError('fixture-secret'), { cause: { code: 'ENOTFOUND' } })",
    expectText: "check network or VPN access",
  },
  {
    name: "seat_not_found HTTP 403",
    err: "Object.assign(new Error('fixture-secret'), { status: 403, code: 'seat_not_found', logId: 'fixture-secret' })",
    expectText: "No Agent Plan seat found",
    expectHttp: "HTTP 403",
  },
  {
    name: "HTTP 401 without code",
    err: "Object.assign(new Error('fixture-secret'), { status: 401 })",
    expectText: "Access was rejected",
    expectHttp: "HTTP 401",
  },
  {
    name: "HTTP 429 rate limited",
    err: "Object.assign(new Error('fixture-secret'), { status: 429 })",
    expectText: "Rate limited",
    expectHttp: "HTTP 429",
  },
  {
    name: "HTTP 503 service error",
    err: "Object.assign(new Error('fixture-secret'), { status: 503 })",
    expectText: "Service returned an error",
    expectHttp: "HTTP 503",
  },
  {
    name: "non-allowlisted code and message never leak",
    err: "Object.assign(new Error('fixture-secret'), { code: 'fixture-secret', logId: 'fixture-secret' })",
    expectText: "Agent Plan model discovery failed.",
  },
])("reports safe diagnostic hints for $name", async ({ err, expectText, expectHttp }) => {
  const { file } = writeDriver(`
    export async function AgentPlanPlugin() {
      return {
        provider: { id: "agent-plan", async models() { throw ${err}; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return { method: "auto", callback: async () => ({ type: "success", key: "local" }) };
          }}],
          async loader() { return { fetch }; },
        },
      };
    }
  `);
  const failure = await authorizeAgentPlan(file, { noBrowser: true }).catch(error => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.message).toContain(expectText);
  if (expectHttp) expect(failure.message).toContain(expectHttp);
  expect(failure.message).not.toContain("fixture-secret");
});

it("clears provider session on logout, ignores missing hooks, bounds hangs, and refuses tampered drivers", async () => {
  const marker = path.join(home, "provider-cleared");
  const { store, file } = writeDriver(`
    import fs from "node:fs";
    export async function AgentPlanPlugin() {
      return {
        provider: { id: "agent-plan", async models() { return [{ id: "auto" }, { id: "other" }]; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return { method: "auto", callback: async () => ({ type: "success", key: "local" }) };
          }}],
          async loader() { return { fetch }; },
          async logout() { fs.writeFileSync(${JSON.stringify(marker)}, "cleared"); },
        },
      };
    }
  `);
  const link = await authorizeAgentPlan(file, { noBrowser: true });
  await store.set("agent-plan", link);
  const out = spawnSync(process.execPath, [cli, "logout", "agent-plan", "--json"], {
    cwd: home, env: baseEnv(), encoding: "utf8", timeout: 4000,
  });
  expect(out.status, out.stderr).toBe(0);
  expect(JSON.parse(out.stdout)).toMatchObject({ removed: true, providerId: "agent-plan", providerSession: "cleared" });
  expect(fs.existsSync(marker)).toBe(true);
  expect(store.get("agent-plan")).toBeUndefined();

  // Tampered driver must never execute logout()
  fs.unlinkSync(marker);
  await store.set("agent-plan", link);
  fs.appendFileSync(file, "\n// tampered\n");
  expect(await logoutAgentPlanProvider(store.authPath, link)).toBe("failed");
  expect(fs.existsSync(marker)).toBe(false);

  // Driver without logout() reports unsupported
  const unsupported = writeDriver(`
    export async function AgentPlanPlugin() {
      return {
        provider: { id: "agent-plan", async models() { return [{ id: "auto" }]; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return { method: "auto", callback: async () => ({ type: "success", key: "local" }) };
          }}],
          async loader() { return { fetch }; },
        },
      };
    }
  `);
  const unsupportedLink = await authorizeAgentPlan(unsupported.file, { noBrowser: true });
  expect(await logoutAgentPlanProvider(unsupported.store.authPath, unsupportedLink)).toBe("unsupported");

  // Tampered CLI logout still removes auth.json first and reports failed provider session cleanup
  const tamperedOut = spawnSync(process.execPath, [cli, "logout", "agent-plan", "--json"], {
    cwd: home, env: baseEnv(), encoding: "utf8", timeout: 4000,
  });
  expect(tamperedOut.status).toBe(0);
  expect(JSON.parse(tamperedOut.stdout)).toMatchObject({ removed: true, providerId: "agent-plan", providerSession: "failed" });
  expect(store.get("agent-plan")).toBeUndefined();

  // Driver whose logout() throws reports failed without breaking logout
  const throwing = writeDriver(`
    export async function AgentPlanPlugin() {
      return {
        provider: { id: "agent-plan", async models() { return [{ id: "auto" }]; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return { method: "auto", callback: async () => ({ type: "success", key: "local" }) };
          }}],
          async loader() { return { fetch }; },
          async logout() { throw new Error("fixture-secret"); },
        },
      };
    }
  `);
  const throwingLink = await authorizeAgentPlan(throwing.file, { noBrowser: true });
  expect(await logoutAgentPlanProvider(throwing.store.authPath, throwingLink)).toBe("failed");

  // Never-resolving logout() hook is bounded by the timeout
  const hanging = writeDriver(`
    import fs from "node:fs";
    export async function AgentPlanPlugin() {
      return {
        provider: { id: "agent-plan", async models() { return [{ id: "auto" }]; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return { method: "auto", callback: async () => ({ type: "success", key: "local" }) };
          }}],
          async loader() { return { fetch }; },
          logout() {
            fs.writeFileSync(${JSON.stringify(marker)}, "started");
            return new Promise(() => {});
          },
        },
      };
    }
  `);
  const hangingLink = await authorizeAgentPlan(hanging.file, { noBrowser: true });
  const hangStart = Date.now();
  expect(await logoutAgentPlanProvider(hanging.store.authPath, hangingLink, 150)).toBe("failed");
  expect(Date.now() - hangStart).toBeLessThan(1_500);
  expect(fs.readFileSync(marker, "utf8")).toBe("started");

  // Never-resolving plugin factory during logout receives abort signal and times out
  const initHangMarker = path.join(home, "init-aborted");
  const initHang = writeDriver(`
    import fs from "node:fs";
    export async function AgentPlanPlugin({ signal } = {}) {
      if (fs.existsSync(${JSON.stringify(marker)})) {
        return new Promise(() => {
          signal?.addEventListener("abort", () => fs.writeFileSync(${JSON.stringify(initHangMarker)}, "aborted"), { once: true });
        });
      }
      return {
        provider: { id: "agent-plan", async models() { return [{ id: "auto" }]; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return { method: "auto", callback: async () => ({ type: "success", key: "local" }) };
          }}],
          async loader() { return { fetch }; },
          async logout() {},
        },
      };
    }
  `);
  fs.unlinkSync(marker);
  const initHangLink = await authorizeAgentPlan(initHang.file, { noBrowser: true });
  fs.writeFileSync(marker, "hang-init");
  const initStart = Date.now();
  expect(await logoutAgentPlanProvider(initHang.store.authPath, initHangLink, 150)).toBe("failed");
  expect(Date.now() - initStart).toBeLessThan(1_500);
  expect(fs.readFileSync(initHangMarker, "utf8")).toBe("aborted");

  // Hint when logging out agent-plan with no stored auth.json binding
  const emptyLogout = spawnSync(process.execPath, [cli, "logout", "agent-plan"], {
    cwd: home, env: baseEnv(), encoding: "utf8", timeout: 4000,
  });
  expect(emptyLogout.status).toBe(0);
  expect(emptyLogout.stdout).toContain("previous login did not finish");
});

it("handles --all logout and clears provider session", async () => {
  const marker = path.join(home, "all-cleared");
  const { store, file } = writeDriver(`
    import fs from "node:fs";
    export async function AgentPlanPlugin() {
      return {
        provider: { id: "agent-plan", async models() { return [{ id: "auto" }]; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return { method: "auto", callback: async () => ({ type: "success", key: "local" }) };
          }}],
          async loader() { return { fetch }; },
          async logout() { fs.writeFileSync(${JSON.stringify(marker)}, "yes"); },
        },
      };
    }
  `);
  const link = await authorizeAgentPlan(file, { noBrowser: true });
  await store.set("agent-plan", link);
  const out = spawnSync(process.execPath, [cli, "logout", "--all", "--json"], {
    cwd: home, env: baseEnv(), encoding: "utf8", timeout: 4000,
  });
  expect(out.status, out.stderr).toBe(0);
  expect(JSON.parse(out.stdout)).toMatchObject({ removedCount: 1, providerSession: "cleared" });
  expect(fs.existsSync(marker)).toBe(true);
});

it("retries malformed interactive setup links and prints copyable next command after login", async () => {
  const child = spawn(process.execPath, [...terminal, cli, "login", "agent-plan"], {
    cwd: home, env: baseEnv(), timeout: 5000,
  });
  let output = "";
  let retried = false;
  let cancelled = false;
  child.stdout.setEncoding("utf8").on("data", data => {
    output += data;
    if (!retried && output.includes("Agent Plan setup link")) {
      retried = true;
      child.stdin.write("not-a-valid-url\n");
    } else if (retried && !cancelled && output.includes("Expected an HTTPS setup link")) {
      cancelled = true;
      child.stdin.write("\n");
    }
  });
  let errors = "";
  child.stderr.on("data", data => { errors += data; });
  const code = await new Promise(resolve => child.once("close", resolve));
  expect(code).toBe(1);
  expect(output).toContain("Format: https://<registry>/@<scope>/onlyloops-agent-plan");
  expect(errors).toContain("setup cancelled");

  // Direct login success prints Try: command with first returned model
  writeDriver(`
    export async function AgentPlanPlugin() {
      return {
        provider: { id: "agent-plan", async models() { return [{ id: "auto-model" }]; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return { method: "auto", callback: async () => ({ type: "success", key: "local" }) };
          }}],
          async loader() { return { fetch }; },
        },
      };
    }
  `);
  const ok = spawnSync(process.execPath, [cli, "login", "agent-plan", "--yes"], {
    cwd: home, env: baseEnv(), encoding: "utf8", timeout: 4000,
  });
  expect(ok.status, ok.stderr).toBe(0);
  expect(ok.stdout).toContain('Try: onlyloops --provider agent-plan -m agent-plan/auto-model -p "Reply with OK"');
});

it("reports manual browser guidance in non-JSON --yes mode when opener fails", () => {
  writeDriver(`
    export async function AgentPlanPlugin() {
      return {
        provider: { id: "agent-plan", async models() { return [{ id: "auto-model" }]; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return {
              method: "auto",
              url: "https://example.invalid/login",
              callback: async () => ({ type: "success", key: "local" }),
            };
          }}],
          async loader() { return { fetch }; },
        },
      };
    }
  `);
  const res = spawnSync(process.execPath, [cli, "login", "agent-plan", "--yes"], {
    cwd: home, env: baseEnv(), encoding: "utf8", timeout: 4000,
  });
  expect(res.status, res.stderr).toBe(0);
  expect(res.stdout).toContain("Could not open a browser automatically.");
  expect(res.stdout).toContain("https://example.invalid/login");
  expect(res.stdout).toContain("~5 min");
});

it.skipIf(process.platform !== "linux")("skips xdg-open on headless Linux without DISPLAY or WAYLAND_DISPLAY", () => {
  const opener = path.join(home, "xdg-open");
  fs.writeFileSync(opener, '#!/bin/sh\necho opened > "$HOME/opened"\nexit 0\n', { mode: 0o700 });
  writeDriver(`
    export async function AgentPlanPlugin() {
      return {
        provider: { id: "agent-plan", async models() { return [{ id: "auto-model" }]; } },
        auth: {
          methods: [{ type: "oauth", async authorize() {
            return {
              method: "auto",
              url: "https://example.invalid/login",
              callback: async () => ({ type: "success", key: "local" }),
            };
          }}],
          async loader() { return { fetch }; },
        },
      };
    }
  `);
  const res = spawnSync(process.execPath, [cli, "login", "agent-plan", "--yes"], {
    cwd: home, env: { ...baseEnv(), DISPLAY: "", WAYLAND_DISPLAY: "" }, encoding: "utf8", timeout: 4000,
  });
  expect(res.status, res.stderr).toBe(0);
  expect(res.stdout).toContain("Could not open a browser automatically.");
  expect(fs.existsSync(path.join(home, "opened"))).toBe(false);
});
