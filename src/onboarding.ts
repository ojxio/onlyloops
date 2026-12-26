import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { selectLogins } from "./login-picker.js";
import { hasCodexClient, hasCodexLogin, linkCodex, setupAgentPlan } from "./init-providers.js";
import { version } from "./version.js";
import {
  AuthStorage, detectSandboxCapabilities, discoverLocalProviders, findBuiltinProvider, loadOnlyloopsSettings, loadModelsConfigFile, ProviderRouter,
  resolveModelsConfigPath, sanitizeProviders, saveOnlyloopsSettings,
} from "./index.js";
import { createPromptHelper, modelsCommand, runInteractiveLogin } from "./modules/discovery-router/cli.js";

export function inspectRuntime() {
  const auth = new AuthStorage();
  const models = loadModelsConfigFile(resolveModelsConfigPath());
  return {
    version, node: process.version, platform: process.platform,
    sandbox: detectSandboxCapabilities(),
    authStore: { path: auth.authPath, savedCount: auth.list().length },
    modelsConfig: {
      path: models.path, exists: models.exists,
      providerCount: Object.keys(models.config?.providers ?? {}).length,
      diagnostics: models.diagnostics,
    },
    discoveredProviders: sanitizeProviders(discoverLocalProviders()),
  };
}

const missingProvider = 'No configured provider is ready. Run "onlyloops login" or "onlyloops init" in a terminal, or set OPENAI_API_KEY, ANTHROPIC_API_KEY or GEMINI_API_KEY.';

// Custom endpoints (including local servers) can intentionally run without credentials.
export function hasUsableProvider(providers: ReturnType<typeof sanitizeProviders>) {
  return providers.some(p => p.hasCredential || p.authMode === "oauth" || !findBuiltinProvider(p.id));
}

export function requireProvider() {
  if (!hasUsableProvider(sanitizeProviders(discoverLocalProviders()))) throw new Error(missingProvider);
}

function saveDefault(file: string, provider: string, model: string) {
  let current: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      current = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!current || typeof current !== "object" || Array.isArray(current)) throw new Error();
    } catch {
      throw new Error(`Cannot update invalid settings at ${file}. Your login is saved.`);
    }
  }
  saveOnlyloopsSettings({ ...current, provider, model }, file);
  console.log(`Saved default model ${model} in ${file}`);
}

type Mode = "init" | "login" | "repl";

// Only repair an existing Agent Plan route that the provider has retired.
async function checkAgentPlan(live: ReadonlySet<string>, mode: Mode, cwd: string, ask: (question: string) => Promise<string>) {
  const providers = discoverLocalProviders();
  const models = providers.find(p => p.id === "agent-plan")?.models.filter(model => live.has(model.id));
  if (!models?.length) throw new Error("No configured Agent Plan models are available for this account or gateway. Update the agent-plan models in models.json and run onlyloops init again.");
  const { settings, projectDefaultsPath, userPath } = loadOnlyloopsSettings({ cwd });
  if (settings.provider && settings.provider !== "agent-plan") return;
  const target = new ProviderRouter({ providers }).resolve({
    sessionId: "init", turn: 1, promptPreview: "", requestedModel: settings.model, requestedProviderId: settings.provider,
  });
  if (target.provider.id !== "agent-plan" || live.has(target.model)) return;
  if (mode !== "init") {
    console.warn("The current Agent Plan default is unavailable. Run onlyloops init and choose Agent Plan to update it.");
    return;
  }
  console.log("The current Agent Plan default is unavailable. Select a replacement.");
  if (projectDefaultsPath) console.log(`Project override: ${JSON.stringify(projectDefaultsPath)}`);
  models.forEach(({ id }, i) => console.log(`  ${i + 1}. ${id}`));
  while (true) {
    const choice = (await ask("Replacement model (number or ID): ")).trim();
    const selected = models.find(({ id }, i) => id === choice || String(i + 1) === choice);
    if (selected) {
      if (!projectDefaultsPath) return saveDefault(userPath, "agent-plan", selected.id);
      console.log(`  1. This project only (${JSON.stringify(projectDefaultsPath)})`);
      console.log(`  2. This project and my user defaults (${JSON.stringify(userPath)})`);
      const scope = (await ask(`Save ${selected.id} to [1/2, Enter to cancel]: `)).trim();
      if (scope !== "1" && scope !== "2") {
        console.log("Settings unchanged. Update the project default before using Agent Plan.");
        return;
      }
      if (fs.lstatSync(projectDefaultsPath).isSymbolicLink() || fs.lstatSync(path.dirname(projectDefaultsPath)).isSymbolicLink() ||
          (fs.existsSync(userPath) && fs.realpathSync(projectDefaultsPath) === fs.realpathSync(userPath))) {
        throw new Error(`Cannot safely update linked project settings at ${projectDefaultsPath}.`);
      }
      saveDefault(projectDefaultsPath, "agent-plan", selected.id);
      if (scope === "2") saveDefault(userPath, "agent-plan", selected.id);
      return;
    }
    console.log("Choose an available model by number or ID.");
  }
}

export async function loginAgentPlan(existing?: readline.Interface, noBrowser = false) {
  if (!process.stdin.isTTY || !process.stderr.isTTY || !process.stdout.isTTY) throw new Error("Run onlyloops login agent-plan in a terminal to authorize account access.");
  const rl = existing ?? readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const { ask } = createPromptHelper(rl);
    const live = await setupAgentPlan(resolveModelsConfigPath(), rl, ask, noBrowser);
    if (live) await checkAgentPlan(live, "login", process.cwd(), ask);
  } finally {
    if (!existing) rl.close();
  }
}

export async function loginInRepl(arg: string | undefined, rl: readline.Interface) {
  if (arg === "agent-plan") return loginAgentPlan(rl);
  const res = await runInteractiveLogin({ providerArg: arg, rl });
  console.log(`Saved ${res.credentialType} credential for "${res.providerId}" (providers reloaded)`);
}

export async function onboard(mode: Mode, cwd = process.cwd()) {
  const init = mode === "init";
  const interactive = process.stdin.isTTY && process.stderr.isTTY && process.stdout.isTTY;
  const report = init ? inspectRuntime() : undefined;
  const steps = ["Runtime", "Sign in", "Authorize", "Default model", "Ready"];
  const step = (index: number) => {
    if (init && interactive) console.log(steps.map((name, i) => i === index ? `[${name}]` : name).join(" → "));
  };
  step(0);
  if (report) {
    console.log(`OnlyLoops ${version} on Node ${report.node} (${report.platform})`);
    console.log(`Native sandbox ${report.sandbox.supported ? "available" : "unavailable (install bwrap on Linux or use sandbox-exec on macOS)"}`);
    console.log(`Found ${report.discoveredProviders.length} provider(s) and ${report.authStore.savedCount} saved credential(s).`);
    if (report.modelsConfig.diagnostics.length) console.log("Run onlyloops models validate to review catalog diagnostics.");
  }
  const providers = report?.discoveredProviders ?? sanitizeProviders(discoverLocalProviders());
  const needsLogin = !hasUsableProvider(providers);
  if (mode === "repl" && !needsLogin) return;
  if (!interactive && needsLogin) throw new Error(missingProvider);
  if (interactive) {
    if (needsLogin && mode !== "login") console.log(providers.length ? "No provider credentials found." : "No providers configured.");
    step(1);
    const detected = hasCodexLogin();
    const choices = await selectLogins(detected || hasCodexClient(), init && !needsLogin, detected && !new AuthStorage().has("openai-codex"));
    if (!choices) {
      if (mode === "repl") throw new Error("Sign-in cancelled.");
      return;
    }
    step(2);
    if (choices.length) console.log(`Selected: ${choices.join(", ")}`);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const { ask } = createPromptHelper(rl);
    try {
      let live: ReadonlySet<string> | undefined;
      for (const choice of choices) {
        if (choice === "Agent Plan") {
          live = await setupAgentPlan(resolveModelsConfigPath(), rl, ask);
          continue;
        }
        const providerArg = choice === "Codex" ? "openai-codex" : undefined;
        const id = providerArg && await linkCodex(ask) ? providerArg : (await runInteractiveLogin({ rl, providerArg })).providerId;
        if (!discoverLocalProviders().some(p => p.id === id)) {
          const hint = "Login saved. Configure the provider in models.json and run onlyloops models validate.";
          if (mode !== "login") throw new Error(hint);
          console.log(hint);
        } else console.log(`Signed in to ${id}.`);
      }
      step(3);
      if (live) await checkAgentPlan(live, mode, cwd, ask);
      if (report && !fs.existsSync(report.modelsConfig.path)) {
        if (live) console.log("models.json is optional when using Agent Plan.");
        const answer = await ask(`Create starter catalog at ${report.modelsConfig.path}? [y/N] `);
        if (/^y(es)?$/i.test(answer.trim())) await modelsCommand(["init"], {});
      }
    } finally { rl.close(); }
  }
  step(4);
  if (init) console.log("NEXT\n  onlyloops\n  onlyloops acp\n  onlyloops feishu up");
}
