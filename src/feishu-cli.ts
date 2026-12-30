import { installForCli, parseProviderSource } from "./provider-install.js";
import { listenerCheck, listenerFailure } from "./feishu-diagnostics.js";
import { groupPage, resolveGroups, sendSetupCards, chooseGroups } from "./feishu-groups.js";
import { CliError, emitResult, reportFailure } from "./ui/result.js";
import { loadBotProvider, type BotProvider } from "./feishu-bot-provider.js";
import { renderTerminalQr } from "./modules/protocol-im/qr-terminal.js";
import { consoleSteps, discoverIds, showIds } from "./feishu-pairing.js";
import { environmentProfile, currentProfile, manageProfiles } from "./feishu-profile.js";
import { getBotDetails, includeLocalCli, setupBot, withCli } from "./feishu-auth.js";
export { checkBot } from "./feishu-auth.js";
import { lstatSync, existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { hasMultipleServices, manageService, servicePaths, showLogs } from "./feishu-service.js";
import path from "node:path";
import { formatHostStatus, inspectHostDeployment, requestHostReload } from "./feishu-host.js";
import { parseArgs } from "node:util";
import { printSubcommandHelp } from "./cli-help.js";
import {
  ApprovalGate, assembleKernel, ChatBindingStore, createFeishuHistoryModule, createIMApprovalGuardian,
  createPersonalSendModule, FEISHU_SEND_HELP, initQrLogin, loadPersonalCredentialsFile, NativeFeishuPersonalTransport, parseCookieString, PERSONAL_SEND_COMMAND, PersonalSendLedger, pollQrLogin, savePersonalCredentialsFile, validateAndHydrateCredentials, type PersonalRegion,
  FEISHU_HISTORY_COMMAND, FeishuHistoryPermissionError,
  formatFeishuSearchScopeKey, resolveFeishuMemorySearchParams,
  discoverLocalProviders, FeishuSessionBridge, LarkCliEventSource, LarkCliMessenger,
  loadOnlyloopsSettings, resolveOnlyloopsHome, resolveSessionDir,
  type LarkCliEventOptions,
} from "./index.js";

export { formatFeishuSearchScopeKey, resolveFeishuMemorySearchParams };

export const profileHelp = `Usage:
  onlyloops feishu profile             List profiles and mark the current one
  onlyloops feishu profile list        Same as above
  onlyloops feishu profile use <name>  Switch to a saved profile
  onlyloops feishu profile use -       Return to the previous profile
  onlyloops feishu auth --profile dev  Set up or verify a profile named dev`;

export function parseFeishuArgs(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    json: { type: "boolean" }, query: { type: "string" }, limit: { type: "string" }, cursor: { type: "string" },
    chat: { type: "string", multiple: true }, "setup-card": { type: "string", multiple: true },
    owner: { type: "string" }, pair: { type: "boolean" }, "pair-scope": { type: "string" },
    help: { type: "boolean", short: "h" }, profile: { type: "string" },
    follow: { type: "boolean", short: "f" }, lines: { type: "string", short: "n" },
    cwd: { type: "string" }, model: { type: "string", short: "m" },
    sandbox: { type: "string", short: "s" }, "no-net": { type: "boolean" },
    "no-native-cot": { type: "boolean" },
    "no-model-display": { type: "boolean" },
    "app-id": { type: "string" }, "bot-provider": { type: "string" },
    "sessions-dir": { type: "string" }, "chats-file": { type: "string" }, "mentions-file": { type: "string" },
    "personal-credentials": { type: "string" }, "personal-chats-file": { type: "string" },
    region: { type: "string" }, "cookie-stdin": { type: "boolean" }, out: { type: "string" },
    as: { type: "string" }, to: { type: "string" }, text: { type: "string" },
    "reply-to": { type: "string" }, "in-thread": { type: "boolean" },
    mention: { type: "string", multiple: true }, "message-id": { type: "string" },
    "allow-chat": { type: "string", multiple: true }, "allow-user": { type: "string", multiple: true },
  } });
  for (const [key, value] of Object.entries(values)) {
    if ([value].flat().some(v => typeof v === "string" && !v.trim())) throw new Error(`Empty --${key}`);
  }
  const [command = "", action, target] = positionals;
  const commands = ["groups", "setup-card", "profile", "auth", "ids", "send", "recall", "personal-login", "start", "doctor", "up", "install", "status", "reload", "logs", "restart", "stop", "uninstall"];
  if (command === "profile" && !values.help) {
    const valid = positionals.length === 1 || (action === "list" && positionals.length === 2) ||
      (action === "use" && positionals.length === 3 && target?.trim());
    if (!valid || Object.keys(values).length) throw new Error(profileHelp);
  } else if (!values.help && (positionals.length !== 1 || !commands.includes(command))) {
    throw new Error(`Usage: onlyloops feishu ${commands.join("|")} [options]`);
  }
  if (values.json && !["up", "groups", "setup-card", "doctor", "status", "reload", "send", "recall", "personal-login"].includes(command)) throw new Error("Unsupported --json command");
  if ((values.query || values.limit || values.cursor) && command !== "groups") throw new Error("Search options require groups");
  if (values.limit && (!/^\d+$/.test(values.limit) || +values.limit < 1 || +values.limit > 100)) throw new Error("Expected --limit 1..100");
  if (values.chat && command !== "setup-card") throw new Error("--chat requires setup-card");
  if (command === "setup-card" && !values.chat && !values.help) throw new Error("Expected --chat <ID or name>");
  if (values["setup-card"] && command !== "up") throw new Error("--setup-card requires up");
  if ((values.chat ?? values["setup-card"] ?? []).length > 5) throw new Error("Select at most five groups");
  if (command === "setup-card" && !values.owner && !values.help) throw new Error("Private setup cards require --owner ou_...");
  if (values.owner !== undefined && (!["start", "up", "setup-card"].includes(command) || !/^ou_[\w-]+$/.test(values.owner))) throw new Error("Expected --owner ou_... with up, start or setup-card");
  if ((values.pair || values.owner || values["setup-card"]) && (values["allow-user"] || values["allow-chat"])) throw new Error("Pairing and setup cards require owner access instead of explicit filters");
  if (values.pair && (values.owner || command !== "up")) throw new Error("Use --pair with up and no --owner");
  if (values["pair-scope"] && (!values.pair || !["dm", "all"].includes(values["pair-scope"]) ||
      (values["pair-scope"] === "dm" && values["setup-card"]))) throw new Error("Choose --pair --pair-scope all or dm");
  if (values.lines && !/^\d+$/.test(values.lines)) throw new Error("Expected -n <non-negative line count>");
  if (command !== "logs" && (values.follow || values.lines)) throw new Error("-n and -f require logs");
  const sendKeys = ["as", "to", "text", "reply-to", "in-thread", "mention"];
  const recallKeys = ["as", "message-id"];
  const loginKeys = ["region", "cookie-stdin", "out"];
  if (!values.help && Object.keys(values).some(key => loginKeys.includes(key)) && command !== "personal-login") {
    throw new Error("Personal login options require onlyloops feishu personal-login");
  }
  if (values.region !== undefined && values.region !== "feishu" && values.region !== "lark") {
    throw new Error("Expected --region feishu or lark");
  }
  if (!values.help && Object.keys(values).some(key => sendKeys.includes(key) && command !== "send" && !(key === "as" && command === "recall"))) {
    throw new Error("Send options require onlyloops feishu send");
  }
  if (!values.help && values["message-id"] !== undefined && command !== "recall") {
    throw new Error("--message-id requires onlyloops feishu recall");
  }
  if (!["start", "up", "install", "doctor"].includes(command) && !values.help &&
      Object.keys(values).some(key => !["profile", "lines", "follow", "app-id", "bot-provider", "query", "limit", "cursor", "chat", "owner", "json", ...(command === "send" ? sendKeys : []), ...(command === "recall" ? recallKeys : []), ...(command === "personal-login" ? loginKeys : [])].includes(key))) {
    throw new Error("Change startup options with onlyloops feishu up");
  }
  const appId = values["app-id"];
  const usesBot = ["groups", "setup-card", "auth", "doctor", "ids", "send", "recall", "start", "up", "install"].includes(command);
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
    wiring: explicit ? undefined : { store, ownerIds: options.owner ? [options.owner] : [],
      allowOwnerChats: !!options.owner, defaultCwd: options.cwd },
    authorize(chat: string, actor: string) {
      if (!chat.trim() || !actor.trim()) return false;
      if (explicit) return (!chats || chats.includes(chat)) && (!users || users.includes(actor));
      if (options.owner === actor) return true;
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

function runtimeArgs(opts: Options) {
  const args: string[] = [];
  for (const key of ["cwd", "model", "sandbox"] as const) {
    if (opts[key]) args.push(`--${key}=${opts[key]}`);
  }
  if (opts["no-net"]) args.push("--no-net");
  if (opts["no-native-cot"]) args.push("--no-native-cot");
  if (opts["no-model-display"]) args.push("--no-model-display");
  return args;
}

export function startArgs(opts: Options) {
  const args = runtimeArgs(opts);
  for (const key of ["owner", "app-id", "bot-provider", "sessions-dir", "chats-file", "mentions-file", "personal-credentials", "personal-chats-file", "allow-chat", "allow-user"] as const) {
    for (const value of [opts[key]].flat()) if (value) args.push(`--${key}=${value}`);
  }
  return args;
}

const lastAppFile = () => path.join(resolveOnlyloopsHome(), "feishu", "last-app-id");

function savedAppId() {
  try {
    const settings = JSON.parse(readFileSync(path.join(resolveOnlyloopsHome(), "settings.json"), "utf8"));
    if (typeof settings.feishu?.appId === "string") return settings.feishu.appId;
  } catch { /* No user setting. */ }
  try { return readFileSync(lastAppFile(), "utf8").trim(); } catch { return undefined; }
}

function shellArg(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function profileRetry(opts: Options) {
  return ["onlyloops feishu up --profile default", ...runtimeArgs(opts).map(shellArg)].join(" ");
}

export async function feishuCommand(args: string[]) {
  const json = args.includes("--json");
  let opts: Options;
  try { opts = parseFeishuArgs(args); }
  catch (error) {
    if (!json) throw error;
    const message = error instanceof Error ? error.message : "Invalid arguments";
    return reportFailure("onlyloops feishu", new CliError("usage_error", 2, [{ message }], ["onlyloops feishu --help"]), true);
  }
  try { await dispatchFeishu(opts, args); }
  catch (error) {
    if (!json && !(error instanceof CliError)) throw error;
    const failure = error instanceof CliError ? error : new CliError("feishu_failed", 1,
      [{ message: "Check the selected bot, service and Feishu API permissions." }], ["onlyloops feishu doctor"]);
    reportFailure(`onlyloops feishu ${opts.command}`, failure, json);
  }
  return opts.command;
}

async function offerFeishuProvider(target: string) {
  const link = process.env.ONLYLOOPS_FEISHU_PROVIDER_SOURCE?.trim() ||
    await prompt("Feishu provider setup link from your administrator (Enter to skip): ");
  if (!link) return;
  const source = parseProviderSource(link, "feishu-tsp");
  const answer = await prompt(`Install ${source.name}@1 from ${source.registry} with npm at ${JSON.stringify(target)} ` +
    "and run it with your user permissions? [y/N] ");
  if (!/^y(es)?$/i.test(answer)) throw new Error("Feishu provider installation cancelled.");
  console.error("Installing Feishu provider...");
  const version = await installForCli(target, source);
  console.error(`Installed Feishu provider ${version}.`);
}

async function dispatchFeishu(opts: Options, args: string[]) {
  if (opts.help && opts.command === "profile") return console.log(profileHelp);
  if (opts.help && (opts.command === "send" || opts.command === "recall")) return console.log(FEISHU_SEND_HELP);
  if (opts.help && opts.command === "personal-login") {
    return console.log([
      "Usage: onlyloops feishu personal-login [--profile <name>] [--region feishu|lark] [--cookie-stdin] [--out <path>] [--json]",
      "",
      "Obtains Feishu/Lark Web personal credentials (pure TS, no Python/Avatar) and saves them with mode 0600.",
      "Default mode renders a terminal QR code and polls until confirmed on mobile.",
      "Use --cookie-stdin to paste a Cookie header from stdin instead (never printed or logged).",
    ].join("\n"));
  }
  if (opts.help) { printSubcommandHelp("feishu"); return; }
  if (opts.command === "reload") {
    const outcome = requestHostReload();
    if (outcome.status === "unmanaged") {
      if (opts.json) return emitResult("onlyloops feishu reload", { exit: 1, code: "feishu_not_supervisor_managed", data: { managed: false } });
      console.log(outcome.message);
      return;
    }
    if (opts.json) return emitResult("onlyloops feishu reload", { code: "reload_requested", data: outcome.deployment });
    console.log(`Reload requested for ${outcome.deployment.current}.`);
    return;
  }
  if (opts.command === "status") {
    const inspection = inspectHostDeployment();
    if (inspection.kind !== "none") {
      if (opts.json) {
        return emitResult("onlyloops feishu status", inspection.kind === "active"
          ? { code: "supervisor_status", data: inspection.deployment }
          : { exit: 1, code: "supervisor_status_invalid", data: inspection });
      }
      console.log(formatHostStatus(inspection));
      return;
    }
  }
  const { command } = opts;
  const interactive = !opts.json && Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const serviceCommand = ["status", "restart", "logs", "stop", "uninstall"].includes(command);
  if (serviceCommand && !opts.profile && hasMultipleServices()) {
    throw new CliError("feishu_service_ambiguous", 3, [
      { message: "Multiple Feishu services installed. Select one with --app-id or --profile." },
    ], ["onlyloops feishu --help"]);
  }
  if ((serviceCommand || ["up", "groups", "setup-card", "doctor", "send", "recall"].includes(command)) && !opts.profile) {
    let id = savedAppId();
    if (!id && opts.json && command === "up") {
      throw new CliError("feishu_keyless_unavailable", 4, [{ message: "Select a keyless App ID or a saved profile." }],
        ["onlyloops feishu --help", `${profileRetry(opts)} --json`]);
    }
    if (!id && interactive && command === "up") id = await prompt("Keyless bot App ID (Enter for lark-cli profile): ");
    if (id && /^cli_[a-fA-F0-9]{16}$/.test(id)) opts = parseFeishuArgs([...args, "--app-id", id]);
    else if (id) throw new CliError("usage_error", 2, [{ message: "Expected App ID cli_<16 hex digits>." }], ["onlyloops feishu --help"]);
  }
  if (command === "personal-login") {
    const profileName = opts.profile ?? "default";
    const region: PersonalRegion = opts.region === "lark" ? "lark" : "feishu";
    const outPath = path.resolve(opts.out ?? path.join(resolveOnlyloopsHome(), "personal-send", `${encodeURIComponent(profileName)}-credentials.json`));
    try {
      let cookies;
      if (opts["cookie-stdin"]) {
        let raw = "";
        for await (const chunk of process.stdin) raw += String(chunk);
        cookies = parseCookieString(raw, region);
      } else {
        const qr = await initQrLogin({ region });
        if (Boolean(opts.json)) {
          console.log(JSON.stringify({ event: "qr_ready", region, qr_content: qr.qrContent }));
        } else {
          console.log(`Scan this QR code with ${region === "lark" ? "Lark" : "Feishu"} mobile:`);
          console.log(renderTerminalQr(qr.qrContent));
        }
        cookies = await pollQrLogin({
          session: qr,
          onStatus: (status) => {
            if (status === 2 && !opts.json) console.error("Scanned; please confirm login on your phone.");
          },
        });
      }
      const creds = await validateAndHydrateCredentials({ cookies, region });
      savePersonalCredentialsFile(outPath, creds);
      if (opts.json) {
        emitResult("onlyloops feishu personal-login", {
          code: "personal_credentials_saved",
          data: { path: outPath, region, user_id: creds.user_id, has_app_key: Boolean(creds.app_key) },
        });
      } else {
        console.log(`Saved personal credentials (mode 0600) to ${outPath} (user_id=${creds.user_id}).`);
        console.log(`Next: onlyloops feishu up --owner ou_... --personal-credentials '${outPath.replaceAll("'", "'\\''")}'`);
      }
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CliError("personal_login_failed", 1, [{ message }], ["onlyloops feishu personal-login --help"]);
    }
  }
  if (!opts["bot-provider"] && !opts["app-id"]) includeLocalCli();
  if (command === "profile") {
    await manageProfiles(opts.target, interactive ? prompt : undefined);
    if (args.length === 1 && interactive) console.log(profileHelp);
    return;
  }
  const setup = interactive && ["auth", "up", "install", "start"].includes(command);
  const profile = opts.profile ?? await withCli(currentProfile, setup ? prompt : undefined);
  const provider = opts["bot-provider"];
  let bot: BotProvider | undefined;
  if (provider) {
    // Leave explicit paths and broken links to their owner. Never install on service startup.
    if (interactive && command === "up" && opts["app-id"] && !args.some(arg => arg === "--bot-provider" || arg.startsWith("--bot-provider=")) &&
        !lstatSync(provider, { throwIfNoEntry: false })) {
      await offerFeishuProvider(provider);
    }
    try {
      if (!existsSync(provider)) throw new Error(`Missing Feishu provider at ${provider}. Install a trusted identity module or specify --bot-provider <file>.`);
      bot = await loadBotProvider(provider, profile, opts["app-id"]);
    } catch (error) {
      if (!opts["app-id"] || (!opts.json && command !== "up")) throw error;
      if (interactive) {
        if (error instanceof Error) console.error(error.message);
        const fallback = await prompt("Keyless identity unavailable. Enter an existing or new lark-cli profile (Enter cancels): ");
        if (fallback) {
          // Never carry app-scoped access grants to a different identity.
          const retry = ["up", `--profile=${fallback}`, ...runtimeArgs(opts)];
          return dispatchFeishu(parseFeishuArgs(retry), retry);
        }
      }
      throw new CliError("feishu_keyless_unavailable", 4, [{ message: "Check the trusted identity module and selected App ID." }],
        ["onlyloops feishu profile", profileRetry(opts)]);
    }
  }
  try { await runFeishu(opts, profile, interactive, setup, bot); }
  finally {
    // A cleanup error must not append a second final result to stdout.
    try { await bot?.close(); } catch { console.error("Feishu bot provider cleanup failed."); }
  }
}

async function runFeishu(options: Options, profile: string, interactive: boolean, setup: boolean, bot?: BotProvider) {
  const opts = { ...options };
  const { command, model } = opts;
  const json = !!opts.json;
  const selector = opts["app-id"] ? `--app-id ${opts["app-id"]}` : `--profile ${shellArg(profile)}`;
  const identity = selector + (opts["bot-provider"] ? ` --bot-provider ${shellArg(opts["bot-provider"])}` : "");
  const messenger = new LarkCliMessenger(bot ? { appId: bot.appId, runner: bot.runner } : { profile });
  const search = `onlyloops feishu groups ${identity} --json`;
  if (command === "send" || command === "recall") {
    const identity = opts.as ?? "bot";
    if (identity !== "bot" && identity !== "me") {
      throw new Error('Expected --as bot or --as me. Run `onlyloops feishu send --help`.');
    }
    if (identity === "me") {
      throw new Error("Personal actions (--as me) must run inside an active owner Feishu session for ephemeral card confirmation.");
    }
    if (command === "recall") {
      if (!opts["message-id"]) throw new Error("Missing --message-id <om_...>.");
      if (!messenger.deleteMessage) throw new Error("Bot recall is unavailable for this messenger.");
      await messenger.deleteMessage(opts["message-id"]);
      if (json) emitResult("onlyloops feishu recall", { code: "recalled", data: { message_id: opts["message-id"], as: "bot" } });
      else console.log(`Recalled ${opts["message-id"]} as bot.`);
      return;
    }
    if (!opts.to || !opts.text?.trim()) {
      throw new Error(FEISHU_SEND_HELP);
    }
    const mentions = (opts.mention ?? []).map(raw => {
      const sep = raw.indexOf(":");
      return sep > 0 ? { id: raw.slice(0, sep), name: raw.slice(sep + 1) } : { id: raw };
    });
    const receipt = opts["reply-to"]
      ? await messenger.replyText?.(opts["reply-to"], opts.text, { replyInThread: opts["in-thread"], mentions })
      : await messenger.sendText?.(opts.to, opts.text, { mentions });
    if (!receipt?.messageId) throw new Error("Bot send returned no messageId.");
    if (json) emitResult("onlyloops feishu send", { code: "sent", data: { message_id: receipt.messageId, as: "bot" } });
    else console.log(`Sent ${receipt.messageId} as bot.`);
    return;
  }
  if (command === "groups") {
    const limit = Number(opts.limit ?? 10);
    const page = await groupPage(messenger, opts.query, limit, opts.cursor);
    const next = page.next_cursor ? [`${search} --limit ${limit}${opts.query ? ` --query ${shellArg(opts.query)}` : ""} --cursor ${shellArg(page.next_cursor)}`] : [];
    if (json) return emitResult("onlyloops feishu groups", { code: "groups_found", data: page, next });
    for (const item of page.items) console.log(item.name.replace(/[\p{Cc}\p{Cf}]/gu, " "));
    if (!page.items.length) console.log("No matches on this page.");
    if (next.length) console.log(`Next: ${next[0]}`);
    return;
  }
  if (command === "setup-card") {
    const ids = await resolveGroups(messenger, opts.chat!, search);
    await sendSetupCards(messenger, ids, opts.owner, json);
    if (json) emitResult("onlyloops feishu setup-card", { code: "setup_cards_sent", data: { count: ids.length } });
    return;
  }
  if (command === "doctor" && json) {
    const details = bot?.details ?? await setupBot(profile);
    const listener = await listenerCheck(profile, selector);
    return emitResult("onlyloops feishu doctor", { code: "ready", data: { name: details.name, event_delivery: "unverified", listener } });
  }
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
      const status = await manageService(service, command);
      if (json) return emitResult("onlyloops feishu status", { code: "service_status", data: { status } });
      console.log(status);
      if (command === "status" && existsSync(service.log)) showLogs(service, "10");
      return;
    }
  }
  const store = new ChatBindingStore({ filePath: opts["chats-file"] });
  const needsPairing = !opts.owner && !opts["allow-user"] && !opts["allow-chat"] &&
    (opts.pair || opts["setup-card"] || !store.list().some(b => b.wired));
  if (needsPairing && !interactive && !opts.pair) {
    if (json) {
      const base = `onlyloops feishu up ${identity} --json`;
      const access_options = [
        { id: "all_chats", recommended: true, summary: "Only you in DMs and groups where you mention the bot", command: `${base} --pair --pair-scope all` },
        { id: "send_setup_card", summary: "Pair as owner and send a setup card", command: `${base} --pair --pair-scope all --setup-card oc_GROUP` },
        { id: "allow_chat", summary: "All members in the chosen group", command: `${base} --allow-chat oc_GROUP` },
        { id: "pair", summary: "Only the paired private chat", command: `${base} --pair --pair-scope dm` },
      ];
      return emitResult("onlyloops feishu up", { exit: 3, code: "feishu_access_required", data: { access_options },
        humanAction: "Choose access and pair the operator by DM.", next: [access_options[0]!.command, search, access_options[3]!.command] });
    }
    throw new Error(`No wired chats in ${store.path}. Run onlyloops feishu ${command} in a terminal to pair, or use onlyloops feishu ids with the same profile to find --allow-user ou_... and --allow-chat oc_... values.`);
  }
  const details = json ? bot?.details ?? await setupBot(profile) :
    service || needsPairing ? await doctor(profile, interactive, bot) : bot?.details ?? getBotDetails(profile);
  const providers = discoverLocalProviders();
  if (!providers.length) throw new CliError("provider_required", 3, [{ message: "No providers configured. Run onlyloops login first." }], ["onlyloops init"]);
  let ids = await resolveGroups(messenger, opts["setup-card"] ?? [], search);
  if (needsPairing) {
    let scope = opts["pair-scope"] ?? (ids.length ? "all" : "dm");
    if (interactive && !opts.pair && !ids.length) {
      const choice = await prompt("[1] All chats (default)  [2] All chats + setup cards  [3] Private chat only  [4] Cancel: ");
      if (!["", "1", "2", "3"].includes(choice)) throw new Error("Feishu pairing cancelled. No access granted.");
      scope = choice === "3" ? "dm" : "all";
      if (choice === "2") {
        ids = await chooseGroups(messenger, prompt);
        if (!ids.length) throw new Error("Feishu pairing cancelled. No access granted.");
      }
    }
    const match = await discoverIds(profile, details, "pair", undefined, process, bot?.subscribe,
      json ? code => console.log(JSON.stringify({ event: "pairing_ready", code, bot_dm_url: details.chatUrl, expires_in_sec: 300 })) : undefined)
      .catch(async error => {
        if (error instanceof Error && /listener/i.test(error.message)) throw await listenerFailure(profile, selector, identity);
        if (error instanceof Error && /No matching message/.test(error.message)) {
          throw new CliError("feishu_pairing_required", 3, [{ message: "Pairing timed out." }], [`onlyloops feishu up ${identity} --pair --pair-scope ${scope}`]);
        }
        throw error;
      });
    if (json) console.log(JSON.stringify({ event: "paired", scope }));
    if (scope === "dm") {
      opts["allow-user"] = [match.user];
      opts["allow-chat"] = [match.chat];
    } else opts.owner = match.user;
  }
  const { authorize, wiring } = chatPolicy(opts, store);
  if (service) {
    const status = await manageService(service, command, startArgs(opts));
    if (json) console.log(JSON.stringify({ event: "service_start_requested", profile }));
    if (opts["app-id"]) {
      mkdirSync(path.dirname(lastAppFile()), { recursive: true });
      writeFileSync(lastAppFile(), opts["app-id"], { mode: 0o600 });
    }
    if (!json) console.log(status);
    await sendSetupCards(messenger, ids, opts.owner, json);
    if (json) emitResult("onlyloops feishu up", { code: "service_started", data: { status, cards_sent: ids.length }, next: [`onlyloops feishu status ${selector} --json`] });
    return;
  }
  const root = path.resolve(opts["sessions-dir"] ?? path.join(resolveOnlyloopsHome(), "sessions"));
  const gate = new ApprovalGate();
  const personalOwnerIds = opts.owner ? [opts.owner] : wiring?.ownerIds.length ? wiring.ownerIds : undefined;
  let personalTransport: NativeFeishuPersonalTransport | undefined;
  let personalLedger: PersonalSendLedger | undefined;
  if (opts["personal-credentials"]) {
    if (!personalOwnerIds?.length) {
      throw new Error("--personal-credentials requires --owner <ou_...> so only the owner can authorize personal sends");
    }
    const creds = loadPersonalCredentialsFile(path.resolve(opts["personal-credentials"]));
    let chatMap: Record<string, string> | undefined;
    if (opts["personal-chats-file"]) {
      const parsedMap = JSON.parse(readFileSync(path.resolve(opts["personal-chats-file"]), "utf8")) as unknown;
      if (!parsedMap || typeof parsedMap !== "object" || Array.isArray(parsedMap)) throw new Error("Invalid --personal-chats-file JSON object");
      chatMap = parsedMap as Record<string, string>;
    }
    personalLedger = new PersonalSendLedger(path.join(resolveOnlyloopsHome(), "personal-send", `${encodeURIComponent(profile)}.json`));
    personalTransport = new NativeFeishuPersonalTransport({ credentials: creds, chatMap });
  }
  const bridge = new FeishuSessionBridge({ profile, gate, wiring, historyMode: "on-demand", defaultModel: model,
    personalTransport, personalLedger, personalOwnerIds, personalBotIds: details.botIds,
    messenger: bot && new LarkCliMessenger({ appId: bot.appId, runner: bot.runner }),
    nativeCot: !opts["no-native-cot"],
    showModel: !opts["no-model-display"],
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
      const cwd = path.resolve(opts.cwd ?? binding?.cwd ?? process.cwd());
      const memorySearchConfigured = context?.chatId ? loadOnlyloopsSettings({ cwd }).settings.memorySearch : false;
      const extraModules = [
        ...(context?.readUnseenScopeMessages ? [createFeishuHistoryModule(context.readUnseenScopeMessages, { chatId: context.chatId })] : []),
        ...(context?.draftPersonalSend ? [createPersonalSendModule(context.draftPersonalSend, context.recallPersonalSend)] : []),
      ];
      return assembleKernel({ ...resolveSessionDir(root, id), providers,
        ...(extraModules.length ? { extraModules } : {}),
        ...(context?.readUnseenScopeMessages || context?.draftPersonalSend ? {
          runtimeState: {
            ...(context?.readUnseenScopeMessages ? { feishuHistoryCommand: FEISHU_HISTORY_COMMAND } : {}),
            ...(context?.draftPersonalSend ? { personalSendCommand: PERSONAL_SEND_COMMAND } : {}),
          },
        } : {}),
        cwd, model: binding?.model ?? model,
        sandboxMode, allowNetwork, guardian: createIMApprovalGuardian(gate),
        ...resolveFeishuMemorySearchParams({
          profile,
          chatId: context?.chatId,
          sessionsRoot: root,
          configured: memorySearchConfigured,
        }),
      }).kernel;
    },
  });
  await serveFeishu(bridge, { profile, authorize, subscribe: bot?.subscribe, botIds: details.botIds });
}
