import fs from "node:fs";
import path from "node:path";
import type { ParsedArgs } from "./cli-args.js";
import { parseAgentPlanSource } from "./provider-install.js";
import { hasCodexLogin, linkCodex, linkDirectPlan, linkGateway, findAgentPlan } from "./init-providers.js";
import { AuthStorage, resolveModelsConfigPath } from "./modules/discovery-router/index.js";
import { agentPlanFile, AgentPlanSignInFailure, AgentPlanTimeout, formatBrowserSignInPrompt, UnsupportedSignIn } from "./modules/discovery-router/agent-plan.js";
import { loginCommand } from "./modules/discovery-router/cli.js";
import { hasUsableProvider, inspectRuntime, loginAgentPlan, onboard } from "./onboarding.js";
import { CliError, emitResult, reportFailure } from "./ui/result.js";

const codex = "onlyloops login openai-codex";
const plan = "onlyloops login agent-plan";
const codexReuse = `${codex} --reuse --yes --json`;
const direct = `${plan} --yes --json`;
const gateway = `${plan} --method gateway --yes --json`;

async function initJson() {
  const runtime = inspectRuntime();
  const store = new AuthStorage();
  const ready = hasUsableProvider(runtime.discoveredProviders);
  const installed = fs.existsSync(agentPlanFile(store.authPath));
  // Provider capabilities are unknown until the operator authorizes loading its code.
  const detected = {
    codex_login: hasCodexLogin(), agent_plan_provider: installed,
    agent_plan_signed_in: store.get("agent-plan")?.type === "agent_plan" ? true : null,
    agent_plan_browser_signin: null, agent_plan_gateway: (await findAgentPlan())?.baseUrl ?? null,
  };
  const next = [detected.codex_login ? codexReuse : codex, installed || process.env.ONLYLOOPS_AGENT_PLAN_SOURCE ? direct : plan];
  if (detected.agent_plan_gateway) next.push(gateway);
  emitResult("onlyloops init", {
    code: ready ? "ready" : "provider_required", exit: ready ? 0 : 3,
    data: { detected, providers: runtime.discoveredProviders.map(p => p.id) },
    humanAction: ready ? undefined : "Choose and authorize a provider.",
    next: ready ? ["onlyloops feishu up", "onlyloops"] : next,
  });
}

function fail(code: string, exit: CliError["exit"], message: string, ...next: string[]): never {
  throw new CliError(code, exit, [{ message }], next);
}

async function loginWithoutPrompts(args: ParsedArgs) {
  const { flags, positionals } = args;
  const provider = positionals[0];
  const isCodex = provider === "openai-codex";
  if (!isCodex && provider !== "agent-plan") fail("provider_required", 3, "Choose a provider.", codex, plan);
  const allowed = isCodex ? ["reuse"] : ["no-browser", "method"];
  if (positionals.length !== 1 || args.images.length || args.extensions.length ||
      Object.entries(flags).some(([key, value]) => !["json", "yes", ...allowed].includes(key) ||
        (key === "method" ? value !== "direct" && value !== "gateway" : value !== true))) {
    fail("usage_error", 2, "Invalid login option.", "onlyloops login --help");
  }
  if (isCodex && !flags.reuse) fail("codex_signin_required", 3, "Sign in interactively or reuse your Codex login.", codex, codexReuse);
  const useGateway = flags.method === "gateway";
  const retry = useGateway ? gateway : flags["no-browser"] ? `${direct} --no-browser` : direct;
  if (!flags.yes) fail("consent_required", 3, "Review the login method and confirm with --yes.", isCodex ? codexReuse : retry);
  if (isCodex) {
    if (!hasCodexLogin()) fail("codex_login_not_found", 4, "No local Codex login found.", codex);
    if (!await linkCodex("confirmed")) fail("codex_login_unusable", 3, "Renew your Codex login or sign in separately.", codex);
    if (!flags.json) return console.log("Linked Codex read-only. Run onlyloops logout openai-codex to unlink.");
    return emitResult(codex, { code: "codex_linked", data: { signin: "reused_login" }, next: ["onlyloops init --json"] });
  }
  const store = new AuthStorage();
  const previous = store.get("agent-plan");
  if (previous && (useGateway || previous.type !== "agent_plan")) {
    fail("agent_plan_credential_exists", 6, "Review the existing Agent Plan login before switching.", "onlyloops login --list");
  }
  if (useGateway) {
    try {
      await linkGateway(resolveModelsConfigPath(), process.env.ONLYLOOPS_AGENT_PLAN_PORT ?? "42532");
    } catch {
      fail("agent_plan_gateway_unreachable", 4, "Check the gateway and configured endpoint.", "onlyloops models validate", direct);
    }
    if (!flags.json) return console.log("Linked Agent Plan gateway.");
    return emitResult(plan, { code: "agent_plan_linked", data: { signin: "gateway" }, next: ["onlyloops init --json"] });
  }
  const file = agentPlanFile(store.authPath);
  const source = process.env.ONLYLOOPS_AGENT_PLAN_SOURCE?.trim();
  const install = !fs.lstatSync(path.dirname(path.dirname(file)), { throwIfNoEntry: false }) && source;
  if (!install && !fs.existsSync(file)) fail("agent_plan_driver_missing", 4, "Install the trusted provider or set ONLYLOOPS_AGENT_PLAN_SOURCE=https://<registry>/@<scope>/onlyloops-agent-plan.", plan);
  let browser = false;
  try {
    const link = await linkDirectPlan(store, previous, install ? parseAgentPlanSource(install) : undefined, {
      noBrowser: !!flags["no-browser"],
      onReady(url, browser_opened, expires_in_sec) {
        browser = true;
        if (!flags.json) return console.log(formatBrowserSignInPrompt(url, browser_opened, !!flags["no-browser"], expires_in_sec));
        console.log(JSON.stringify({ event: "signin_ready", url, browser_opened, expires_in_sec }));
      },
    });
    if (!flags.json) {
      console.log(`Signed in to agent-plan directly (${link.models.length} models).`);
      const sampleModel = link.models[0]?.id;
      if (sampleModel) console.log(`Try: onlyloops --provider agent-plan -m ${sampleModel} -p "Reply with OK"`);
      return;
    }
    if (browser) console.log(JSON.stringify({ event: "signin_complete" }));
    emitResult(plan, { code: "agent_plan_linked", data: { signin: browser ? "browser" : "reused_login", models: link.models.length }, next: ["onlyloops init --json"] });
  } catch (err) {
    if (err instanceof AgentPlanTimeout) fail("agent_plan_signin_timeout", 3, "Sign-in timed out.", retry);
    if (err instanceof UnsupportedSignIn) fail("agent_plan_browser_unsupported", 4, "Check the installed provider version.", plan);
    if (err instanceof AgentPlanSignInFailure) {
      throw new CliError("agent_plan_signin_failed", 1, [{ message: err.message, status: err.stage }], [plan]);
    }
    fail("agent_plan_signin_failed", 1, "Check your provider installation and account access.", plan);
  }
}

export async function onboardingCommand(args: ParsedArgs) {
  const { command, flags, positionals } = args;
  const provider = positionals[0];
  const interactive = process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY;
  if (command === "login") {
    if (flags.list || (provider && provider !== "agent-plan" && !flags.reuse && (typeof flags["api-key"] === "string" || flags["key-stdin"]))) {
      return loginCommand(positionals, flags);
    }
    if (!flags.json && !flags.yes && !flags.reuse && !flags.method && provider === "agent-plan") {
      if (process.argv.length !== (flags["no-browser"] === true ? 5 : 4)) throw new Error("Usage: onlyloops login agent-plan [--no-browser]");
      return loginAgentPlan(undefined, flags["no-browser"] === true);
    }
    if (!flags.json && !flags.yes && !flags.reuse && interactive && !(provider === "agent-plan" && flags.method)) {
      return process.argv.length === 3 ? onboard("login") : loginCommand(positionals, flags);
    }
  }
  const name = command === "init" ? "onlyloops init" : provider === "agent-plan" ? plan : provider === "openai-codex" ? codex : "onlyloops login";
  try {
    return await (command === "init" ? initJson() : loginWithoutPrompts(args));
  } catch (error) {
    const failure = error instanceof CliError ? error : new CliError("onboarding_failed", 1,
      [{ message: "Check the local provider configuration." }], ["onlyloops doctor"]);
    reportFailure(name, failure, !!flags.json);
  }
}
