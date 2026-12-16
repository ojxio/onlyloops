import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { classifyFeishuError, type FeishuSubscription, type LarkCliRunner } from "./index.js";
import type { BotDetails } from "./feishu-auth.js";

export interface BotProvider {
  appId: string;
  details: BotDetails;
  runner: LarkCliRunner;
  subscribe: FeishuSubscription;
  close(): Promise<void>;
}

type Options = Record<string, unknown>;
interface Client { request(options: Options): Promise<unknown> }
interface AssertionConfig {
  appId: string;
  domain?: string;
  oauthBaseUrl?: string;
  clientAssertionProvider: { retrieveToken(audience: string): Promise<unknown>; close?(): unknown };
  sdk: {
    DefaultCache: new () => unknown;
    Client: new (options: Options) => Client;
    EventDispatcher: new (options: Options) => { register(handlers: Options): unknown };
    WSClient: new (options: Options) => { start(options: Options): Promise<void>; close(options: Options): void };
    defaultHttpInstance: Client;
  };
}

// Reuse the messenger's bot operations without invoking a subprocess or a saved CLI identity.
function sdkRunner(client: Client): LarkCliRunner {
  return async (args, input, options) => {
    const flag = (key: string) => {
      const index = args.indexOf(key);
      return index < 0 ? undefined : args[index + 1];
    };
    if (flag("--as") !== "bot") throw new Error("Expected a bot operation");
    const signal = options?.signal;
    signal?.throwIfAborted();
    const download = args[0] === "im" && args[1] === "+messages-resources-download";
    const url = download ? `/open-apis/im/v1/messages/${encodeURIComponent(flag("--message-id") ?? "")}/resources/${encodeURIComponent(flag("--file-key") ?? "")}` : args[2];
    if (!url?.startsWith("/open-apis/") || (!download && args[0] !== "api")) throw new Error("Unsupported bot operation");
    const params = download ? { type: flag("--type") } : JSON.parse(flag("--params") ?? "{}");
    let result: unknown;
    try {
      result = await client.request({ url, method: download ? "GET" : args[1], params, signal,
        data: input ? JSON.parse(input) : undefined, maxContentLength: download ? 32 * 1024 * 1024 : 2 * 1024 * 1024,
        ...(download && { responseType: "arraybuffer" }),
      });
    } catch (error) {
      signal?.throwIfAborted();
      const response = (error as { response?: { data?: { code?: unknown } } })?.response;
      throw classifyFeishuError(new Error("Feishu SDK request failed"), response?.data?.code);
    }
    if (download) {
      const name = flag("--output");
      if (!Buffer.isBuffer(result) || !options?.cwd || !name || path.basename(name) !== name) throw new Error("Invalid Feishu download");
      await writeFile(path.join(options.cwd, name), result, { flag: "wx", mode: 0o600, signal });
      return "";
    }
    const code = (result as { code?: unknown })?.code;
    if (code !== 0) throw classifyFeishuError(new Error(`Feishu API failed (${typeof code === "number" ? code : "invalid response"})`), code);
    return JSON.stringify(result);
  };
}

/** Load only an explicitly selected host module. SDK diagnostics may contain request headers. */
export async function loadBotProvider(file: string, profile: string, expectedAppId?: string): Promise<BotProvider> {
  let config: AssertionConfig;
  try { config = await (await import(pathToFileURL(file).href)).default(profile); }
  catch { throw new Error("Cannot initialize Feishu bot provider. Check the module, profile and signed-in or workload identity."); }
  const close = async () => {
    try { await config?.clientAssertionProvider?.close?.(); }
    catch { throw new Error("Feishu bot provider cleanup failed"); }
  };
  if (expectedAppId && config?.appId !== expectedAppId) {
    await close();
    throw new Error("Feishu provider returned a different app ID. Check the selected bot.");
  }
  try {
    const { appId, sdk, clientAssertionProvider, domain, oauthBaseUrl } = config;
    if (typeof appId !== "string" || !/^cli_[a-fA-F0-9]{16}$/.test(appId) || typeof clientAssertionProvider?.retrieveToken !== "function" ||
        typeof sdk.WSClient !== "function" || typeof sdk.EventDispatcher !== "function") throw new Error();
    const silent = () => {};
    const logger = { trace: silent, debug: silent, info: silent, warn: silent, error: silent };
    const httpInstance = {
      request: (options: Options) => sdk.defaultHttpInstance.request({ timeout: 30000, ...options, maxRedirects: 0 }),
    };
    const cache = new sdk.DefaultCache();
    const options = { appId, domain, oauthBaseUrl, clientAssertionProvider, logger, httpInstance, cache };
    const runner = sdkRunner(new sdk.Client(options));
    const response = JSON.parse(await runner(["api", "GET", "/open-apis/bot/v3/info", "--as", "bot"], ""));
    const bot = response.bot ?? response.data?.bot;
    if (typeof bot?.open_id !== "string" || !/^ou_[\w-]+$/.test(bot.open_id)) throw new Error();
    const name = typeof bot.app_name === "string" && !/[\x00-\x1f\x7f]/.test(bot.app_name) ? bot.app_name.trim() : undefined;
    const subscribe: FeishuSubscription = ({ ready, event, disconnected }) => {
      const eventDispatcher = new sdk.EventDispatcher({ logger, cache }).register({
        "im.message.receive_v1": (data: unknown) => event("im.message.receive_v1", data),
        "card.action.trigger": (data: unknown) => event("card.action.trigger", data),
      });
      const socket = new sdk.WSClient({ ...options, handshakeTimeoutMs: 15000, onReady: ready, onError: disconnected });
      void socket.start({ eventDispatcher }).catch(disconnected);
      return () => socket.close({ force: true });
    };
    const chatUrl = !domain || domain === "https://open.feishu.cn" ? `https://applink.feishu.cn/client/bot/open?appId=${appId}` : undefined;
    return { appId, runner, subscribe, close, details: { botIds: [bot.open_id], name, chatUrl } };
  } catch {
    await close();
    throw new Error("Feishu bot provider verification failed. Check SDK support, bot access and identity binding.");
  }
}
