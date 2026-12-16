import { installAgentPlan, parseAgentPlanSource } from "./agent-plan-install.js";
import { agentPlanFile, authorizeAgentPlan, type SignInOptions, type AgentPlanLink } from "./modules/discovery-router/agent-plan.js";
import type readline from "node:readline";
import { codexLoginPath, readCodexLogin } from "./modules/discovery-router/codex-login.js";
import { isDeepStrictEqual } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelSpec } from "./core/types.js";
import { AuthStorage, loadModelsConfigFile, stripJsonComments } from "./modules/discovery-router/index.js";

// Check installation hints without executing PATH entries or opening account files.
export function hasCodexClient(env = process.env, home = os.homedir()): boolean {
  const dir = env.CODEX_HOME?.trim() || path.join(home, ".codex");
  if (path.isAbsolute(dir) && fs.existsSync(path.join(dir, "config.toml"))) return true;
  const names = process.platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
  return (env.PATH ?? "").split(path.delimiter).some(entry => path.isAbsolute(entry) && names.some(name => {
    const file = path.join(entry, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  }));
}

const MAX_CATALOG_BYTES = 256 * 1024;
const MAX_MODELS = 128;

function tokenLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 100_000_000 ? value : undefined;
}

function agentPlanModels(catalog: unknown) {
  if (!catalog || typeof catalog !== "object" || !("data" in catalog) || !Array.isArray(catalog.data)) return [];
  const models: ModelSpec[] = [];
  const seen = new Set<string>();
  for (const item of catalog.data as unknown[]) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" ||
        !/^agent-plan\/[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,155}$/.test(row.id) || seen.has(row.id)) continue;
    if (row.owned_by !== undefined && row.owned_by !== "agent-plan") continue;
    if (Array.isArray(row.native_endpoints) && !row.native_endpoints.includes("/v1/chat/completions")) continue;
    // Allow only model metadata. Never accept endpoints, headers or executable config from the catalog.
    seen.add(row.id);
    models.push({
      id: row.id,
      input: ["text"],
      reasoning: row.reasoning === true,
      contextWindow: tokenLimit(row.context_window ?? row.context_length),
      maxOutputTokens: tokenLimit(row.max_output_tokens),
    });
    if (models.length >= MAX_MODELS) break;
  }
  return models;
}

/** Optional loopback discovery for interactive init only. No redirects or credential lookup. */
export async function findAgentPlan(port = process.env.ONLYLOOPS_AGENT_PLAN_PORT ?? "42532", request = fetch) {
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return;
  const baseUrl = `http://127.0.0.1:${Number(port)}/v1`;
  try {
    const res = await request(`${baseUrl}/models`, { redirect: "error", signal: AbortSignal.timeout(1500) });
    if (!res.body) return;
    if (!res.ok || Number(res.headers.get("content-length")) > MAX_CATALOG_BYTES) {
      await res.body.cancel();
      return;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      if (size > MAX_CATALOG_BYTES) return;
      chunks.push(chunk);
    }
    const models = agentPlanModels(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (models.length) return { name: "Agent Plan", api: "openai-chat", baseUrl, models };
  } catch {
    // An absent, busy or incompatible local gateway must not block ordinary login.
    return;
  }
}

type Ask = (question: string) => Promise<string>;

export function hasCodexLogin() {
  return fs.existsSync(codexLoginPath() ?? "");
}

export async function linkCodex(ask: Ask | "confirmed") {
  const file = codexLoginPath();
  if (!file || !fs.existsSync(file)) return false;
  const store = new AuthStorage();
  if (ask !== "confirmed") {
    const replace = store.has("openai-codex") ? " Replace the saved OnlyLoops Codex login." : "";
    console.log(`OnlyLoops can read ${JSON.stringify(file)} for GPT requests to chatgpt.com until you run onlyloops logout openai-codex.${replace}`);
    if (!/^y(es)?$/i.test((await ask("Allow read-only reuse of this Codex login? [y/N] ")).trim())) return false;
  }
  const login = readCodexLogin(file);
  if (!login) {
    if (ask !== "confirmed") console.log("No usable ChatGPT file login. Renew it in Codex or sign in separately below.");
    return false;
  }
  await store.set("openai-codex", { type: "codex_cli", file, accountId: login.accountId });
  return true;
}

// Keep termination handling local to the CLI while npm owns a staging directory.
async function installForLogin(target: string, source: ReturnType<typeof parseAgentPlanSource>, controller: AbortController) {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let interrupted: NodeJS.Signals | undefined;
  const terminate = (signal: NodeJS.Signals) => {
    interrupted ??= signal;
    controller.abort();
  };
  for (const signal of signals) process.on(signal, terminate);
  try {
    return await installAgentPlan(target, source, controller.signal);
  } finally {
    // npm has closed and any incomplete staging has been removed. Restore the
    // default exit signal without delivering it twice to existing listeners.
    for (const signal of signals) process.off(signal, terminate);
    if (interrupted && !process.listenerCount(interrupted)) process.kill(process.pid, interrupted);
  }
}

export async function setupAgentPlan(file: string, rl: readline.Interface, ask: Ask, noBrowser = false) {
  const store = new AuthStorage();
  const filePath = agentPlanFile(store.authPath);
  const port = process.env.ONLYLOOPS_AGENT_PLAN_PORT ?? "42532";
  const gateway = /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
  const url = `http://127.0.0.1:${Number(port)}/v1`;
  const previous = store.get("agent-plan");
  const allowGateway = gateway && !previous;
  console.log(`Only authorize a trusted provider. This runs ${JSON.stringify(filePath)} with your local account until logout.`);
  console.log("Agent Plan will reuse your login or guide you through browser sign-in if supported by your provider.");
  if (allowGateway) console.log(`Advanced: type gateway to reuse Agent Plan at ${url} if you trust it with your prompts.`);
  const target = path.dirname(path.dirname(filePath));
  const missing = !fs.lstatSync(target, { throwIfNoEntry: false });
  let setupLink = missing ? process.env.ONLYLOOPS_AGENT_PLAN_SOURCE?.trim() : undefined;
  let gatewaySelected = false;
  if (missing && !setupLink) {
    setupLink = (await ask("Agent Plan setup link from your administrator (Enter to cancel): ")).trim();
    if (!setupLink) throw new Error("Agent Plan setup cancelled.");
    gatewaySelected = allowGateway && setupLink.toLowerCase() === "gateway";
  }
  const source = setupLink && !gatewaySelected ? parseAgentPlanSource(setupLink) : undefined;
  if (source) console.log(`This will install and run ${source.name}@1 from ${source.registry} with npm.`);
  const choice = gatewaySelected ? "gateway" : (await ask("Allow Agent Plan access? [y/N] ")).trim().toLowerCase();
  if (/^y(es)?$/.test(choice)) {
    if (previous && previous.type !== "agent_plan") throw new Error("Remove the existing Agent Plan credential with onlyloops logout agent-plan first.");
    if (!source && !fs.existsSync(filePath)) throw new Error(`Existing Agent Plan installation is incomplete. Check ${filePath} and retry.`);
    if (loadModelsConfigFile(file).config?.providers?.["agent-plan"]) {
      const answer = await ask("Use the direct account instead of the configured Agent Plan endpoint until logout? [y/N] ");
      if (!/^y(es)?$/i.test(answer.trim())) throw new Error("Agent Plan setup cancelled.");
    }
    const link = await linkDirectPlan(store, previous, source, { noBrowser }, rl);
    console.log(`Signed in to agent-plan directly (${link.models.length} models). Run onlyloops logout agent-plan to unlink.`);
    return new Set(link.models.map(model => model.id));
  }
  if (choice !== "gateway" || !allowGateway) throw new Error("Agent Plan setup cancelled.");
  return linkGateway(file, port, ask);
}

export async function linkDirectPlan(store: AuthStorage, previous: ReturnType<AuthStorage["get"]>,
  source: ReturnType<typeof parseAgentPlanSource> | undefined, options: SignInOptions, rl?: readline.Interface) {
  const filePath = agentPlanFile(store.authPath);
  const target = path.dirname(path.dirname(filePath));
  const controller = new AbortController();
  const cancel = () => controller.abort();
  rl?.once("SIGINT", cancel);
  rl?.once("close", cancel);
  let link: AgentPlanLink;
  try {
    if (source) {
      if (rl) console.log("Installing Agent Plan...");
      const version = await installForLogin(target, source, controller);
      if (rl) console.log(`Installed Agent Plan ${version}.`);
    }
    link = await authorizeAgentPlan(filePath, { ...options, signal: controller.signal });
  } finally {
    rl?.off("SIGINT", cancel);
    rl?.off("close", cancel);
  }
  await store.modify("agent-plan", async current => {
    if (!isDeepStrictEqual(current, previous)) throw new Error("Agent Plan credentials changed during sign-in. Retry login.");
    return link;
  });
  return link;
}

export async function linkGateway(file: string, port: string, ask?: Ask) {
  const url = `http://127.0.0.1:${Number(port)}/v1`;
  const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  const catalog = loadModelsConfigFile(file);
  const existing = catalog.config?.providers?.["agent-plan"];
  if (catalog.exists && !catalog.config) throw new Error("Check models.json with onlyloops models validate first.");
  if (existing && existing.baseUrl !== url) throw new Error("The saved Agent Plan endpoint differs. Set ONLYLOOPS_AGENT_PLAN_PORT to match it.");
  let agent = await findAgentPlan(port);
  if (!agent && ask) {
    await ask("No Agent Plan models yet. Check your gateway, then press Enter to retry. ");
    agent = await findAgentPlan(port);
  }
  if (!agent) throw new Error(`No Agent Plan chat models at ${url}. Check the gateway or choose direct account access.`);
  if (existing) return new Set(agent.models.map(model => model.id));
  if (new AuthStorage().has("agent-plan")) throw new Error("Agent Plan credentials changed during setup. Run init again.");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (original === undefined) {
    fs.writeFileSync(file, `${JSON.stringify({ providers: { "agent-plan": agent } }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  } else {
    appendAgentPlan(file, original, agent);
  }
  if (ask) console.log(`Saved Agent Plan gateway in ${file}.`);
}

// Keep comments, formatting and unknown fields. Verify the whole edit before replacing the file.
function appendAgentPlan(file: string, original: string, agent: NonNullable<Awaited<ReturnType<typeof findAgentPlan>>>) {
  const parse = (text: string) => {
    try { return JSON.parse(stripJsonComments(text.trim())); }
    catch { throw new Error("Cannot safely edit models.json. Check the catalog and retry."); }
  };
  const root = parse(original);
  if (root.providers?.["agent-plan"] !== undefined || fs.lstatSync(file).isSymbolicLink()) {
    throw new Error("Cannot automatically update this Agent Plan catalog.");
  }
  const target = root.providers ?? root;
  const key = root.providers ? "agent-plan" : "providers";
  target[key] = JSON.parse(JSON.stringify(root.providers ? agent : { "agent-plan": agent }));
  const entry = JSON.stringify(target[key], null, 2).replaceAll("\n", "\n    ");
  const pattern = root === target ? /^\s*\{/ : /"providers"\s*:\s*\{/;
  const text = original.replace(pattern, start =>
    `${start}\n    "${key}": ${entry}${Object.keys(target).length > 1 ? "," : ""}`);
  if (!isDeepStrictEqual(root, parse(text))) throw new Error("Cannot safely preserve existing models.json entries.");
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  try {
    if (fs.readFileSync(file, "utf8") !== original) throw new Error("Catalog changed. Run init again.");
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}
