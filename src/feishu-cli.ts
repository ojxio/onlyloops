import { loadBotProvider, type BotProvider } from "./feishu-bot-provider.js";
import { consoleSteps, discoverIds, showIds } from "./feishu-pairing.js";
import { environmentProfile, currentProfile, manageProfiles } from "./feishu-profile.js";
import { getBotDetails, includeLocalCli, setupBot, withCli } from "./feishu-auth.js";
export { checkBot } from "./feishu-auth.js";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { manageService, servicePaths, showLogs } from "./feishu-service.js";
import path from "node:path";
import { parseArgs } from "node:util";
import { printSubcommandHelp } from "./cli-help.js";
import {
  ApprovalGate, assembleKernel, ChatBindingStore, createFeishuHistoryModule, createIMApprovalGuardian,
  FEISHU_HISTORY_COMMAND, FeishuHistoryPermissionError,
  discoverLocalProviders, FeishuSessionBridge, LarkCliEventSource, LarkCliMessenger,
  resolveOnlyloopsHome, resolveSessionDir, type LarkCliEventOptions,
} from "./index.js";

export const profileHelp = `Usage:
  onlyloops feishu profile             List profiles and mark the current one
  onlyloops feishu profile list        Same as above
  onlyloops feishu profile use <name>  Switch to a saved profile
  onlyloops feishu profile use -       Return to the previous profile
  onlyloops feishu auth --profile dev  Set up or verify a profile named dev`;

export function parseFeishuArgs(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: "boolean", short: "h" }, profile: { type: "string" },
    follow: { type: "boolean", short: "f" }, lines: { type: "string", short: "n" },
    cwd: { type: "string" }, model: { type: "string", short: "m" },
    sandbox: { type: "string", short: "s" }, "no-net": { type: "boolean" },
    "no-native-cot": { type: "boolean" },
    "app-id": { type: "string" }, "bot-provider": { type: "string" },
    "sessions-dir": { type: "string" }, "chats-file": { type: "string" }, "mentions-file": { type: "string" },
    "allow-chat": { type: "string", multiple: true }, "allow-user": { type: "string", multiple: true },
  } });
  for (const [key, value] of Object.entries(values)) {
    if ([value].flat().some(v => typeof v === "string" && !v.trim())) throw new Error(`Empty --${key}`);
  }
  const [command = "", action, target] = positionals;
  const commands = ["profile", "auth", "ids", "start", "doctor", "up", "install", "status", "logs", "restart", "stop", "uninstall"];
  if (command === "profile" && !values.help) {
    const valid = positionals.length === 1 || (action === "list" && positionals.length === 2) ||
      (action === "use" && positionals.length === 3 && target?.trim());
    if (!valid || Object.keys(values).length) throw new Error(profileHelp);
  } else if (!values.help && (positionals.length !== 1 || !commands.includes(command))) {
    throw new Error(`Usage: onlyloops feishu ${commands.join("|")} [options]`);
  }
  if (values.lines && !/^\d+$/.test(values.lines)) throw new Error("Expected -n <non-negative line count>");
  if (command !== "logs" && (values.follow || values.lines)) throw new Error("-n and -f require logs");
  if (!["start", "up", "install", "doctor"].includes(command) && !values.help &&
      Object.keys(values).some(key => !["profile", "lines", "follow", "app-id", "bot-provider"].includes(key))) {
    throw new Error("Change startup options with onlyloops feishu up");
  }
  const appId = values["app-id"];
  const usesBot = ["auth", "doctor", "ids", "start", "up", "install"].includes(command);
  if (appId && !values.help) {
    if (!/^cli_[a-fA-F0-9]{16}$/.test(appId)) throw new Error("Expected --app-id cli_<16 hex digits>");
    if (values.profile) throw new Error("Choose either --app-id or --profile");
    if (usesBot) {
      const dir = path.join(resolveOnlyloopsHome(), "feishu");
      values["bot-provider"] ??= path.join(dir, "provider.mjs");
      // A newly connected app must not inherit another bot's collaborators or conversations.
      values["chats-file"] ??= path.join(dir, appId, "chats.json");
      values["sessions-dir"] ??= path.join(dir, appId, "sessions");
    }
  }
  if (values["bot-provider"] && !values.help) {
    if (!usesBot || !(appId || values.profile)) {
      throw new Error("--bot-provider requires an explicit --app-id or --profile and auth, doctor, ids, start, up or install");
    }
    values["bot-provider"] = path.resolve(values["bot-provider"]);
  }
  const sandbox = values.sandbox;
  if (sandbox !== undefined && sandbox !== "off" && sandbox !== "workspace-write" && sandbox !== "read-only") {
    throw new Error("Expected --sandbox off | workspace-write | read-only");
  }
  if (sandbox === "off" && values["no-net"]) throw new Error("--no-net requires a sandbox");
  const profile = appId ?? values.profile ?? environmentProfile();
  return { ...values, command, profile, sandbox, target } as const;
}

type Options = ReturnType<typeof parseFeishuArgs>;

export function chatPolicy(options: Options, store: ChatBindingStore) {
  const chats = options["allow-chat"], users = options["allow-user"];
  const explicit = Boolean(chats || users);
  return {
    wiring: explicit ? undefined : { store, ownerIds: [] },
    authorize(chat: string, actor: string) {
      if (!chat.trim() || !actor.trim()) return false;
      if (explicit) return (!chats || chats.includes(chat)) && (!users || users.includes(actor));
      const binding = store.get(chat);
      return !!binding?.wired && (!binding.collaborators.length || binding.collaborators.includes(actor));
    },
  };
}

export function serveFeishu(bridge: FeishuSessionBridge, options: Pick<LarkCliEventOptions, "profile" | "authorize" | "spawn" | "subscribe" | "botIds">,
  signals: NodeJS.EventEmitter = process): Promise<void> {
  let stopped = false;
  let retry: NodeJS.Timeout | undefined;
  let delay = 1000;
  const ready = new Set<string>();
  const retryLater = () => {
    if (stopped || retry) return;
    console.error(`Feishu disconnected. Retrying in ${delay / 1000}s.`);
    retry = setTimeout(connect, delay);
    delay = Math.min(60000, delay * 2);
  };
  const source = new LarkCliEventSource({ ...options,
    onReady(key) {
      ready.add(key);
      if (ready.size === 2) {
        delay = 1000;
        console.error("Feishu message and card streams ready.");
      }
    },
    onExit: retryLater,
    onError() {
      if (!retry && !stopped) console.error(options.subscribe
        ? "Feishu event error. Run onlyloops feishu doctor with the same profile and bot provider."
        : "Feishu event error. Run onlyloops feishu doctor with the same profile.");
    },
  });
  function connect() {
    retry = undefined;
    ready.clear();
    try { bridge.attachEventSource(source); } catch { retryLater(); }
  }
  return new Promise<void>((resolve, reject) => {
    function stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(retry);
      bridge.shutdown().finally(() => {
        signals.off("SIGINT", stop);
        signals.off("SIGTERM", stop);
      }).then(resolve, reject);
    }
    signals.on("SIGINT", stop);
    signals.on("SIGTERM", stop);
    connect();
  });
}

async function prompt(question: string) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return (await rl.question(question)).trim(); } finally { rl.close(); }
}

async function doctor(profile: string, interactive: boolean, bot?: BotProvider) {
  const details = bot?.details ?? await setupBot(profile, interactive ? prompt : undefined);
  console.log(`Profile ${profile}: bot API reachable. Event delivery still needs verification.`);
  console.log(consoleSteps);
  return details;
}

export function startArgs(opts: Options) {
  const args: string[] = [];
  for (const key of ["app-id", "bot-provider", "cwd", "model", "sandbox", "sessions-dir", "chats-file", "mentions-file", "allow-chat", "allow-user"] as const) {
    for (const value of [opts[key]].flat()) if (value) args.push(`--${key}=${value}`);
  }
  if (opts["no-net"]) args.push("--no-net");
  if (opts["no-native-cot"]) args.push("--no-native-cot");
  return args;
}

export async function feishuCommand(args: string[]) {
  const opts = parseFeishuArgs(args);
  if (opts.help && opts.command === "profile") return console.log(profileHelp);
  if (opts.help) { printSubcommandHelp("feishu"); return; }
  if (!opts["bot-provider"] && !opts["app-id"]) includeLocalCli();
  const { command } = opts;
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  if (command === "profile") {
    await manageProfiles(opts.target, interactive ? prompt : undefined);
    if (args.length === 1 && interactive) console.log(profileHelp);
    return;
  }
  const setup = interactive && ["auth", "up", "install", "start"].includes(command);
  const profile = opts.profile ?? await withCli(currentProfile, setup ? prompt : undefined);
  const provider = opts["bot-provider"];
  if (provider && !existsSync(provider)) {
    throw new Error(`Missing Feishu provider at ${provider}. Install a trusted identity module or specify --bot-provider <file>.`);
  }
  const bot = provider ? await loadBotProvider(provider, profile, opts["app-id"]) : undefined;
  try { await runFeishu(opts, profile, interactive, setup, bot); }
  finally { await bot?.close(); }
}

async function runFeishu(options: Options, profile: string, interactive: boolean, setup: boolean, bot?: BotProvider) {
  const opts = { ...options };
  const { command, model } = opts;
  if (command === "doctor" || command === "auth") {
    const details = await doctor(profile, setup, bot);
    if (details.name) console.log(`Bot: ${details.name}`);
    if (details.chatUrl) console.log(`Open bot chat: ${details.chatUrl}`);
    if (bot) {
      const id = opts["app-id"];
      if (id && opts["bot-provider"] === path.join(resolveOnlyloopsHome(), "feishu", "provider.mjs")) {
        return console.log(`Next: run onlyloops feishu up --app-id ${id} in a terminal to pair.`);
      }
      return console.log("Next: run onlyloops feishu up with the same bot options.");
    }
    console.log(`Next: run onlyloops feishu up --profile '${profile.replaceAll("'", "'\\''")}' in a terminal to pair without IDs, or use start for foreground mode.`);
    return;
  }
  if (command === "ids") {
    showIds(await discoverIds(profile, bot?.details ?? getBotDetails(profile), "ids", undefined, process, bot?.subscribe));
    return;
  }
  const service = command === "start" ? undefined : servicePaths(profile);
  if (service) {
    if (command === "logs") return showLogs(service, opts.lines, opts.follow);
    if (command !== "up" && command !== "install") {
      console.log(await manageService(service, command));
      if (command === "status" && existsSync(service.log)) showLogs(service, "10");
      return;
    }
  }
  const store = new ChatBindingStore({ filePath: opts["chats-file"] });
  const needsPairing = !opts["allow-user"] && !opts["allow-chat"] && !store.list().some(b => b.wired);
  if (needsPairing && !interactive) {
    throw new Error(`No wired chats in ${store.path}. Run onlyloops feishu ${command} in a terminal to pair, or use onlyloops feishu ids with the same profile to find --allow-user ou_... and --allow-chat oc_... values.`);
  }
  const details = service || needsPairing ? await doctor(profile, interactive, bot) : bot?.details ?? getBotDetails(profile);
  const providers = discoverLocalProviders();
  if (!providers.length) throw new Error("No providers configured. Run onlyloops login first.");
  if (needsPairing) {
    const match = await discoverIds(profile, details, "pair", undefined, process, bot?.subscribe);
    showIds(match);
    const scope = await prompt("Allow only this sender? [1] This private chat only  [2] All chats including groups  [Enter] Cancel: ");
    if (scope !== "1" && scope !== "2") throw new Error("Feishu pairing cancelled. No access granted.");
    opts["allow-user"] = [match.user];
    if (scope === "1") opts["allow-chat"] = [match.chat];
  }
  const { authorize, wiring } = chatPolicy(opts, store);
  if (service) {
    console.log(await manageService(service, command, startArgs(opts)));
    return;
  }
  const root = path.resolve(opts["sessions-dir"] ?? path.join(resolveOnlyloopsHome(), "sessions"));
  const gate = new ApprovalGate();
  const bridge = new FeishuSessionBridge({ profile, gate, wiring, historyMode: "on-demand", defaultModel: model,
    messenger: bot && new LarkCliMessenger({ appId: bot.appId, runner: bot.runner }),
    nativeCot: !opts["no-native-cot"],
    mentionsPath: opts["mentions-file"] && path.resolve(opts["mentions-file"]),
    listModels: () => [...new Set(providers.flatMap(p => p.models.map(m => m.id)))],
    onError: error => console.error(error instanceof FeishuHistoryPermissionError ? error.message : "Feishu bridge operation failed."),
    createSession(id, context) {
      const binding = context?.binding;
      const allowNetwork = !opts["no-net"] && binding?.allowNetwork !== false;
      const sandboxMode = opts.sandbox ?? (binding?.sandboxMode === "off" && allowNetwork ? "off" : "workspace-write");
      if (sandboxMode === "off" && (!allowNetwork || binding?.sandboxMode === "strict")) {
        throw new Error("Chat requires a sandbox");
      }
      return assembleKernel({ ...resolveSessionDir(root, id), providers,
        ...(context?.readUnseenScopeMessages ? {
          extraModules: [createFeishuHistoryModule(context.readUnseenScopeMessages)],
          extraEnv: { ONLYLOOPS_FEISHU_HISTORY_COMMAND: FEISHU_HISTORY_COMMAND },
        } : {}),
        cwd: path.resolve(opts.cwd ?? binding?.cwd ?? process.cwd()), model: binding?.model ?? model,
        sandboxMode, allowNetwork, guardian: createIMApprovalGuardian(gate),
      }).kernel;
    },
  });
  await serveFeishu(bridge, { profile, authorize, subscribe: bot?.subscribe, botIds: details.botIds });
}
