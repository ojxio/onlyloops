import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

function cliPrefix() {
  return path.join(homedir(), ".onlyloops", "lark-cli");
}

// Keep the user's PATH selection first. Feishu services inherit this path too.
export function includeLocalCli() {
  const bin = path.join(cliPrefix(), "bin");
  const current = process.env.PATH;
  if (existsSync(path.join(bin, "lark-cli")) && !current?.split(path.delimiter).includes(bin)) {
    process.env.PATH = current ? current + path.delimiter + bin : bin;
  }
}

export class MissingCli extends Error {
  constructor() { super("Run onlyloops feishu auth in a terminal to install lark-cli, or use npm install -g @larksuite/cli"); }
}
class MissingProfile extends Error {}

export interface BotDetails {
  botIds: string[];
  name?: string;
  chatUrl?: string;
}

function botChatUrl(config: string) {
  // Only use the public app ID. Some CLI versions omit profile metadata.
  try {
    const { appId, brand } = JSON.parse(config);
    if (typeof appId !== "string" || !/^cli_[a-zA-Z0-9]+$/.test(appId)) return;
    const host = brand === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
    return `https://${host}/client/bot/open?appId=${appId}`;
  } catch { return undefined; }
}

const runCli = (args: string[]) => spawnSync("lark-cli", args, {
  encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"],
});

export function checkBot(profile: string, run = runCli) {
  return getBotDetails(profile, run).botIds;
}

export function getBotDetails(profile: string, run = runCli): BotDetails {
  const name = `'${profile.replaceAll("'", "'\\''")}'`;
  const config = run(["config", "show", "--profile", profile]);
  if ((config.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new MissingCli();
  if (config.status !== 0) {
    let missing = false;
    try { missing = JSON.parse(config.stderr)?.error?.subtype === "not_configured"; } catch { /* Unknown failures must not trigger creation. */ }
    if (missing) throw new MissingProfile(`Run onlyloops feishu auth --profile ${name} in a terminal`);
    const reason = (config.error as NodeJS.ErrnoException | undefined)?.code ?? config.signal ?? config.status;
    throw new Error(`Cannot read profile (${reason}). Check lark-cli config show --profile ${name}`);
  }
  const endpoint = "/open-apis/bot/v3/info";
  const result = run(["api", "GET", endpoint, "--as", "bot", "--profile", profile]);
  if (result.status === 0) {
    let body;
    try { body = JSON.parse(result.stdout); } catch { /* Never echo raw API output. */ }
    if (body?.ok === true || body?.code === 0) {
      const id = body.data?.open_id ?? body.data?.bot?.open_id ?? body.bot?.open_id;
      if (typeof id === "string" && id.trim()) {
        const appName = body.data?.app_name ?? body.data?.bot?.app_name ?? body.bot?.app_name;
        const name = typeof appName === "string" && !/[\x00-\x1f\x7f]/.test(appName) ? appName.trim() : undefined;
        return { botIds: [id.trim()], name, chatUrl: botChatUrl(config.stdout) };
      }
      throw new Error("Bot API returned no open_id. Update lark-cli with npm install -g @larksuite/cli@latest and retry.");
    }
  }
  throw new Error(`Check bot access with lark-cli api GET ${endpoint} --as bot --profile ${name}`);
}

function installCli() {
  console.error(`Installing @larksuite/cli in ${cliPrefix()} ...`);
  const result = spawnSync("npm", ["install", "-g", "--prefix", cliPrefix(), "@larksuite/cli"], {
    cwd: homedir(), timeout: 180000, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"],
  });
  if (result.status !== 0) {
    const code = result.stderr?.match(/^npm (?:ERR!|error) code ([A-Z0-9_]+)/m)?.[1];
    const reason = (result.error as NodeJS.ErrnoException | undefined)?.code ?? result.signal ?? code ?? result.status;
    if (result.stderr?.includes("spawnSync curl ENOENT")) throw new Error("The lark-cli installer needs curl on PATH. Install curl and retry.");
    if (reason === "ENOENT") throw new Error("Cannot find npm on PATH. Install npm and retry.");
    const hint = reason === "EACCES" || reason === "EPERM" || reason === 243
      ? `Check write access to ${cliPrefix()} and the npm cache.`
      : "Check the npm log and your connection to the registry and binary download server.";
    throw new Error(`Local install failed (${reason}). ${hint}`);
  }
  includeLocalCli();
}

type Prompt = (question: string) => Promise<string>;

export async function withCli<T>(action: () => T, prompt?: Prompt): Promise<T> {
  try { return action(); } catch (error) {
    if (!(error instanceof MissingCli) || !prompt) throw error;
    const answer = await prompt(`lark-cli was not found. Install @larksuite/cli in ${cliPrefix()} for this user? [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) throw new Error("lark-cli installation cancelled.");
    installCli();
    try { return action(); } catch (retry) {
      if (retry instanceof MissingCli) throw new Error(`Installation finished but lark-cli is still missing. Check ${cliPrefix()}/bin.`);
      throw retry;
    }
  }
}

export async function setupBot(profile: string, prompt?: Prompt) {
  try { return await withCli(() => getBotDetails(profile), prompt); } catch (error) {
    if (!(error instanceof MissingProfile) || !prompt) throw error;
    console.error(`Opening lark-cli setup for profile ${profile}. Choose a new or existing Feishu app.`);
    const result = spawnSync("lark-cli", ["config", "init", "--name", profile], { stdio: "inherit", timeout: 600000 });
    if (result.signal === "SIGINT" || result.status === 130) throw new Error("Feishu setup cancelled.");
    if (result.status !== 0) {
      const reason = (result.error as NodeJS.ErrnoException | undefined)?.code ?? result.signal ?? result.status;
      throw new Error(`Bot setup failed (${reason}).`);
    }
    try { return getBotDetails(profile); } catch (retry) {
      if (retry instanceof MissingProfile) throw new Error(`No configuration saved for profile ${profile}.`);
      throw retry;
    }
  }
}
