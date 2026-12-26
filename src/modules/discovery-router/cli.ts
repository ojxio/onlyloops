import { isNativeAgentPlan, logoutAgentPlanProvider } from "./agent-plan.js";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { ProviderConfig } from "../../core/types.js";
import { AuthStorage, resolveAuthStorePath } from "./auth-storage.js";
import { discoverLocalProviders, sanitizeProviders } from "./discovery.js";
import {
  loginProvider,
  logoutProvider,
  type LoginInteraction,
  type LoginMethod,
} from "./login.js";
import {
  BUILTIN_PROVIDERS,
  canonicalizeProviderId,
  createStarterModelsJson,
  findBuiltinProvider,
  loadModelsConfigFile,
  resolveModelsConfigPath,
} from "./models-config.js";

function readStdinAll(): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => {
      buf += String(chunk);
    });
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", reject);
  });
}

type ReadlineWithInternals = readline.Interface & {
  terminal?: boolean;
  input?: NodeJS.ReadableStream & { isTTY?: boolean; isRaw?: boolean; setRawMode?: (mode: boolean) => void };
  output?: NodeJS.WritableStream;
  history?: string[];
  _writeToOutput?: (stringToWrite: string) => void;
};

export interface PromptHelperOptions {
  rl?: readline.Interface;
  input?: NodeJS.ReadableStream & { isTTY?: boolean; isRaw?: boolean; setRawMode?: (mode: boolean) => void };
  output?: NodeJS.WritableStream;
  terminal?: boolean;
}

function promptSecretRawTty(
  rl: ReadlineWithInternals,
  inStream: NodeJS.ReadableStream & { isTTY?: boolean; isRaw?: boolean; setRawMode?: (mode: boolean) => void },
  outStream: NodeJS.WritableStream,
  question: string,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Prompt aborted"));
      return;
    }
    const wasRaw = Boolean(inStream.isRaw);
    let buf = "";
    let settled = false;
    rl.pause();
    try {
      inStream.setRawMode?.(true);
    } catch {
      /* best effort */
    }
    inStream.resume();
    outStream.write(question);

    const cleanup = (writeNewline: boolean) => {
      inStream.off("data", onData);
      inStream.off("end", onEnd);
      signal?.removeEventListener("abort", onAbort);
      try {
        inStream.setRawMode?.(wasRaw);
      } catch {
        /* best effort */
      }
      if (writeNewline) outStream.write("\n");
      rl.resume();
    };

    const finish = (fn: () => void, writeNewline = true) => {
      if (settled) return;
      settled = true;
      cleanup(writeNewline);
      fn();
    };

    const onAbort = () => finish(() => reject(new Error("Prompt aborted")));
    const onEnd = () => finish(() => resolve(buf), false);
    const onData = (chunk: Buffer | string) => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
      for (const ch of str) {
        if (ch === "\u0003") {
          finish(() => reject(new Error("Prompt cancelled")));
          return;
        }
        if (ch === "\u0004" || ch === "\r" || ch === "\n") {
          finish(() => resolve(buf));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          buf = buf.slice(0, -1);
          continue;
        }
        if (ch >= " ") {
          buf += ch;
        }
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    inStream.on("data", onData);
    inStream.once("end", onEnd);
  });
}

export function createPromptHelper(existingOrOpts?: readline.Interface | PromptHelperOptions): {
  ask: (question: string, opts?: { secret?: boolean; signal?: AbortSignal }) => Promise<string>;
  close: () => void;
} {
  const isOpts = existingOrOpts !== undefined && typeof (existingOrOpts as readline.Interface).question !== "function";
  const optsObj: PromptHelperOptions = isOpts ? (existingOrOpts as PromptHelperOptions) : { rl: existingOrOpts as readline.Interface | undefined };
  const owned = !optsObj.rl;
  const inStream = optsObj.input ?? process.stdin;
  const outStream = optsObj.output ?? process.stdout;
  const rl = (optsObj.rl ??
    readline.createInterface({
      input: inStream,
      output: outStream,
      ...(optsObj.terminal !== undefined ? { terminal: optsObj.terminal } : {}),
    })) as ReadlineWithInternals;

  const ask = (question: string, opts?: { secret?: boolean; signal?: AbortSignal }): Promise<string> => {
    if (opts?.signal?.aborted) {
      return Promise.reject(new Error("Prompt aborted"));
    }
    const effectiveIn = rl.input ?? inStream;
    const effectiveOut = rl.output ?? outStream;

    if (opts?.secret) {
      if (rl.terminal) {
        return new Promise((resolve, reject) => {
          let settled = false;
          const questionAc = new AbortController();
          const origWrite = typeof rl._writeToOutput === "function" ? rl._writeToOutput : undefined;
          const boundOrigWrite = origWrite?.bind(rl);
          const prevHistory = Array.isArray(rl.history) ? [...rl.history] : undefined;

          const restore = (writeNewline: boolean) => {
            if (origWrite) rl._writeToOutput = origWrite;
            if (prevHistory && Array.isArray(rl.history)) rl.history = prevHistory;
            opts.signal?.removeEventListener("abort", onAbort);
            rl.off("SIGINT", onSigint);
            rl.off("close", onClose);
            if (writeNewline) effectiveOut.write("\n");
          };

          const onAbort = () => {
            if (settled) return;
            settled = true;
            questionAc.abort();
            restore(true);
            reject(new Error("Prompt aborted"));
          };
          const onSigint = () => {
            if (settled) return;
            settled = true;
            questionAc.abort();
            restore(true);
            reject(new Error("Prompt cancelled"));
          };
          const onClose = () => {
            if (settled) return;
            settled = true;
            questionAc.abort();
            restore(false);
            reject(new Error("Prompt closed"));
          };

          if (boundOrigWrite) {
            rl._writeToOutput = (str: string) => {
              // Echo only the prompt string itself, never any typed secret characters.
              if (question && str.startsWith(question)) {
                boundOrigWrite(question);
              }
            };
          }
          opts.signal?.addEventListener("abort", onAbort, { once: true });
          rl.once("SIGINT", onSigint);
          rl.once("close", onClose);

          rl.question(question, { signal: questionAc.signal }, (answer: string) => {
            if (settled) return;
            settled = true;
            restore(true);
            resolve(answer);
          });
        });
      }
      if (effectiveIn.isTTY && typeof effectiveIn.setRawMode === "function") {
        return promptSecretRawTty(rl, effectiveIn, effectiveOut, question, opts.signal);
      }
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        opts?.signal?.removeEventListener("abort", onAbort);
        rl.off("close", onClose);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Prompt aborted"));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Prompt closed"));
      };
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      rl.once("close", onClose);
      const cb = (answer: string) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(answer);
      };
      if (opts?.signal) {
        rl.question(question, { signal: opts.signal }, cb);
      } else {
        rl.question(question, cb);
      }
    });
  };
  return {
    ask,
    close: () => {
      if (owned) rl.close();
    },
  };
}

function parseLoginMethodFlag(raw: string | boolean | undefined): LoginMethod | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "api_key" || norm === "api-key" || norm === "apikey" || norm === "key") return "api_key";
  if (norm === "oauth" || norm === "browser") return "oauth";
  if (norm === "device" || norm === "device_code" || norm === "device-code") return "device";
  throw new Error(`Invalid --method "${raw}": expected oauth | device | api-key`);
}

function formatExpiry(expiresAtMs?: number): string {
  if (!expiresAtMs) return "";
  const remainingMs = expiresAtMs - Date.now();
  if (remainingMs <= 0) return " (expired)";
  const mins = Math.round(remainingMs / 60_000);
  if (mins < 60) return ` (expires in ${mins}m)`;
  const hrs = Math.round(mins / 60);
  return ` (expires in ${hrs}h)`;
}

function listAvailableLoginTargets(modelsPath: string): Array<{ id: string; name: string; methods: string[] }> {
  const byId = new Map<string, { id: string; name: string; methods: string[] }>();
  for (const b of BUILTIN_PROVIDERS) {
    if (b.id === "ollama") continue;
    const methods: string[] = [];
    if (b.supportsOAuth) {
      for (const m of b.oauthMethods ?? ["oauth"]) methods.push(m);
    }
    if (b.id !== "openai-codex") methods.push("api-key");
    byId.set(b.id, { id: b.id, name: b.name, methods });
  }
  const loaded = loadModelsConfigFile(modelsPath);
  for (const [pid, cfg] of Object.entries(loaded.config?.providers ?? {})) {
    if (!byId.has(pid)) {
      const name = typeof cfg.name === "string" && cfg.name.trim() ? cfg.name.trim() : pid;
      byId.set(pid, { id: pid, name: `${name} (custom)`, methods: ["api-key"] });
    }
  }
  return [...byId.values()];
}

export async function runInteractiveLogin(params: {
  providerArg?: string;
  method?: LoginMethod;
  apiKey?: string;
  enterpriseDomain?: string;
  noBrowser?: boolean;
  rl?: readline.Interface;
  onlyloopsHome?: string;
}): Promise<{ providerId: string; authPath: string; credentialType: string; method: LoginMethod }> {
  const store = new AuthStorage({ onlyloopsHome: params.onlyloopsHome });
  const modelsPath = resolveModelsConfigPath({ onlyloopsHome: params.onlyloopsHome });
  const prompter = createPromptHelper(params.rl);

  try {
    let providerId = params.providerArg?.trim() || "";
    if (!providerId) {
      const targets = listAvailableLoginTargets(modelsPath);
      const saved = new Set(store.list().map((s) => s.providerId));
      console.log("Select a provider to log in (or type a custom provider ID):");
      targets.forEach((t, idx) => {
        const tag = saved.has(t.id) ? " [saved]" : "";
        console.log(`  ${idx + 1}. ${t.id} — ${t.name} (${t.methods.join(", ")})${tag}`);
      });
      const choice = (await prompter.ask("Provider (number or ID): ")).trim();
      if (!choice) throw new Error("Login cancelled: no provider selected.");
      const num = Number(choice);
      if (Number.isInteger(num) && num >= 1 && num <= targets.length) {
        providerId = targets[num - 1]!.id;
      } else {
        providerId = choice;
      }
    }

    providerId = canonicalizeProviderId(providerId);
    let method = params.method;
    if (!method && params.apiKey === undefined) {
      const builtin = findBuiltinProvider(providerId);
      if (builtin?.supportsOAuth) {
        const options: Array<{ id: LoginMethod; label: string }> = [];
        for (const m of builtin.oauthMethods ?? ["oauth"]) {
          options.push({
            id: m,
            label: m === "device" ? "Sign in with device code (headless-friendly)" : "Sign in with account (OAuth)",
          });
        }
        if (providerId !== "openai-codex") {
          options.push({ id: "api_key", label: "Sign in with an API key (literal, $ENV_VAR, or !command)" });
        }
        if (options.length === 1) {
          method = options[0]!.id;
        } else {
          console.log(`Authentication methods for ${builtin.name} (${providerId}):`);
          options.forEach((o, i) => console.log(`  ${i + 1}. ${o.label}`));
          const picked = (await prompter.ask("Method [1]: ")).trim() || "1";
          const idx = Number(picked);
          if (Number.isInteger(idx) && idx >= 1 && idx <= options.length) {
            method = options[idx - 1]!.id;
          } else {
            method = parseLoginMethodFlag(picked) ?? options[0]!.id;
          }
        }
      } else {
        method = "api_key";
      }
    }

    let enterpriseDomain = params.enterpriseDomain;
    if (providerId === "github-copilot" && method !== "api_key" && enterpriseDomain === undefined && params.apiKey === undefined) {
      const rawDomain = (await prompter.ask("GitHub Enterprise domain (leave blank for github.com): ")).trim();
      if (rawDomain) enterpriseDomain = rawDomain;
    }

    const interaction: LoginInteraction = {
      info: (msg) => console.log(msg),
      prompt: (q, opts) => prompter.ask(q, opts),
    };

    const result = await loginProvider(providerId, interaction, {
      onlyloopsHome: params.onlyloopsHome,
      method,
      apiKey: params.apiKey,
      enterpriseDomain,
      noBrowser: params.noBrowser,
    });
    return {
      providerId: result.providerId,
      authPath: result.authPath,
      credentialType: result.credentialType,
      method: result.method,
    };
  } finally {
    prompter.close();
  }
}

export async function loginCommand(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (flags.help) {
    console.log(`Usage:
  onlyloops login [provider] [--method oauth|device|api-key] [--api-key <val> | --key-stdin] [--enterprise-domain <host>] [--no-browser]
  onlyloops login agent-plan [--no-browser]  Install or reuse the Agent Plan account provider
  onlyloops login --list [--json]

With no arguments, choose one or more sign-ins with the arrow keys and Space.
Enter confirms and Esc cancels. Use onlyloops init for runtime checks.
Pi-aligned credential management stored in ~/.onlyloops/auth.json (0600).
API keys accept literals, "$ENV_VAR" references, or "!command" secret-manager commands.
Built-in OAuth providers: anthropic, openai-codex, openrouter, github-copilot.`);
    return;
  }

  const store = new AuthStorage();
  if (flags.list) {
    const items = store.list();
    if (flags.json) {
      console.log(JSON.stringify({ authPath: store.authPath, credentials: items }, null, 2));
      return;
    }
    console.log(`Auth store: ${store.authPath}`);
    if (items.length === 0) {
      console.log("(no stored credentials)");
      return;
    }
    for (const item of items) {
      const detail =
        item.type === "agent_plan" ? "linked Agent Plan account" :
        item.type === "codex_cli" ? "linked Codex CLI login" : item.type === "oauth"
          ? `oauth${item.hasRefresh ? " (refreshable)" : ""}${formatExpiry(item.expiresAtMs)}`
          : item.isCommand
            ? "api_key (!command)"
            : "api_key";
      console.log(`- ${item.providerId}: ${detail}`);
    }
    return;
  }

  let apiKey = typeof flags["api-key"] === "string" ? flags["api-key"] : undefined;
  if (flags["key-stdin"]) {
    apiKey = (await readStdinAll()).trim();
    if (!apiKey) throw new Error("No API key received on stdin.");
  }

  const method = parseLoginMethodFlag(flags.method);
  const enterpriseDomain = typeof flags["enterprise-domain"] === "string" ? flags["enterprise-domain"] : undefined;
  const result = await runInteractiveLogin({
    providerArg: positionals[0],
    method,
    apiKey,
    enterpriseDomain,
    noBrowser: Boolean(flags["no-browser"]),
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`Saved ${result.credentialType} credential for "${result.providerId}" in ${result.authPath}`);
}

export async function logoutCommand(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (flags.help) {
    console.log(`Usage:
  onlyloops logout <provider> [--json]
  onlyloops logout --all [--json]

Remove stored credential(s) from ~/.onlyloops/auth.json.
Does not unset environment variables or edit models.json.`);
    return;
  }

  const store = new AuthStorage();
  const prevAgentPlan = store.get("agent-plan");
  if (flags.all) {
    const removedCount = await store.clear();
    const providerSession = prevAgentPlan?.type === "agent_plan"
      ? await logoutAgentPlanProvider(store.authPath, prevAgentPlan)
      : undefined;
    if (flags.json) {
      console.log(JSON.stringify({ authPath: store.authPath, removedCount, ...(providerSession ? { providerSession } : {}) }, null, 2));
      return;
    }
    console.log(`Cleared ${removedCount} stored credential(s) from ${store.authPath}`);
    if (providerSession === "cleared") console.log("Cleared the provider's local Agent Plan session.");
    else if (providerSession) console.log("Note: the Agent Plan provider may keep its own local session cache; the next login may reuse it.");
    return;
  }

  let target = positionals[0]?.trim();
  if (!target) {
    const items = store.list();
    if (items.length === 0) {
      console.log(`No stored credentials in ${store.authPath}`);
      return;
    }
    const prompter = createPromptHelper();
    try {
      console.log("Stored credentials:");
      items.forEach((item, idx) => console.log(`  ${idx + 1}. ${item.providerId} (${item.type})`));
      const choice = (await prompter.ask("Provider to log out (number or ID): ")).trim();
      if (!choice) return;
      const num = Number(choice);
      target = Number.isInteger(num) && num >= 1 && num <= items.length ? items[num - 1]!.providerId : choice;
    } finally {
      prompter.close();
    }
  }

  const res = await logoutProvider(target);
  const providerSession = res.removed && res.providerId === "agent-plan" && prevAgentPlan?.type === "agent_plan"
    ? await logoutAgentPlanProvider(store.authPath, prevAgentPlan)
    : undefined;
  if (flags.json) {
    console.log(JSON.stringify({ ...res, ...(providerSession ? { providerSession } : {}) }, null, 2));
    return;
  }
  if (res.removed) {
    console.log(`Logged out "${res.providerId}" from ${res.authPath}`);
    if (providerSession === "cleared") console.log("Cleared the provider's local Agent Plan session.");
    else if (providerSession) console.log("Note: the Agent Plan provider may keep its own local session cache; the next login may reuse it.");
  } else {
    console.log(`No stored credential found for "${res.providerId}" in ${res.authPath}`);
    if (res.providerId === "agent-plan") {
      console.log("Note: if a previous login did not finish, the provider may still keep its own local session cache.");
    }
  }
}

export async function modelsCommand(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const sub = (positionals[0] || "list").toLowerCase();
  if (flags.help || sub === "help") {
    console.log(`Usage:
  onlyloops models [list] [--json]        List available models across all discovered providers
  onlyloops models path                   Print ~/.onlyloops/models.json and auth.json paths
  onlyloops models init [--force]         Create a starter ~/.onlyloops/models.json (Pi schema)
  onlyloops models validate [--json]      Validate ~/.onlyloops/models.json and report diagnostics`);
    return;
  }

  const modelsPath = resolveModelsConfigPath();
  const authPath = resolveAuthStorePath();

  if (sub === "path") {
    if (flags.json) {
      console.log(JSON.stringify({ modelsPath, authPath }, null, 2));
    } else {
      console.log(`models.json: ${modelsPath}`);
      console.log(`auth.json:   ${authPath}`);
    }
    return;
  }

  if (sub === "init") {
    if (fs.existsSync(modelsPath) && !flags.force) {
      throw new Error(`models.json already exists at ${modelsPath}. Pass --force to overwrite.`);
    }
    fs.mkdirSync(path.dirname(modelsPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(modelsPath, createStarterModelsJson(), { encoding: "utf-8", mode: 0o600 });
    console.log(`Initialized starter models.json at ${modelsPath}`);
    return;
  }

  if (sub === "validate") {
    const loaded = loadModelsConfigFile(modelsPath);
    const hasErrors = loaded.diagnostics.some((d) => d.level === "error");
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            path: loaded.path,
            exists: loaded.exists,
            valid: !hasErrors,
            providerCount: Object.keys(loaded.config?.providers ?? {}).length,
            diagnostics: loaded.diagnostics,
          },
          null,
          2,
        ),
      );
      if (hasErrors) process.exitCode = 1;
      return;
    }
    if (!loaded.exists) {
      console.log(`No models.json found at ${loaded.path} (run "onlyloops models init" to create one).`);
      return;
    }
    const count = Object.keys(loaded.config?.providers ?? {}).length;
    console.log(`models.json: ${loaded.path} (${count} provider(s), ${loaded.diagnostics.length} diagnostic(s))`);
    for (const d of loaded.diagnostics) {
      console.log(`  [${d.level}] ${d.message}`);
    }
    if (hasErrors) process.exitCode = 1;
    return;
  }

  if (sub === "list") {
    const providers = discoverLocalProviders();
    const sanitized = sanitizeProviders(providers);
    if (flags.json) {
      const items = providers.flatMap((p) =>
        (p.models.length > 0 ? p.models : p.defaultModel ? [{ id: p.defaultModel }] : []).map((m) => ({
          providerId: p.id,
          source: p.source,
          api: m.api ?? p.api,
          id: m.id,
          name: m.name,
          reasoning: m.reasoning,
          contextWindow: m.contextWindow,
          maxOutputTokens: m.maxOutputTokens,
          cost: m.cost,
        })),
      );
      console.log(JSON.stringify({ modelsPath, authPath, providers: sanitized, models: items }, null, 2));
      return;
    }
    if (providers.length === 0) {
      console.log(`No active providers/models found. Run "onlyloops login" or create ${modelsPath} ("onlyloops models init").`);
      return;
    }
    console.log(formatProvidersModelList(providers));
    return;
  }

  throw new Error(`Unknown models subcommand "${sub}". Use: list | path | init | validate`);
}

export function formatProvidersModelList(providers: ProviderConfig[]): string {
  const lines: string[] = [];
  for (const p of providers) {
    lines.push(`[${p.id}] ${p.name} (${p.source}, ${p.api}, auth=${isNativeAgentPlan(p) || p.apiKey || p.apiKeyConfig ? p.authMode : "none"})`);
    if (p.models.length === 0) {
      lines.push(`  - ${p.defaultModel ?? "(no declared models)"}`);
    } else {
      for (const m of p.models) {
        const meta: string[] = [];
        if (m.contextWindow) meta.push(`ctx=${Math.round(m.contextWindow / 1000)}k`);
        if (m.maxOutputTokens) meta.push(`maxOut=${Math.round(m.maxOutputTokens / 1000)}k`);
        if (m.reasoning) meta.push("reasoning");
        if (m.cost) meta.push(`$${m.cost.input}/$${m.cost.output}`);
        lines.push(`  - ${m.id}${meta.length ? ` (${meta.join(", ")})` : ""}`);
      }
    }
  }
  return lines.join("\n");
}
