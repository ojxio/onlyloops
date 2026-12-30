import { postDaemonRpc } from "./rpc.js";

function printSessionHelp(): void {
  console.log(`Usage: onlyloops session <action> [args] [options]

Actions:
  list                                        List live sessions managed by the daemon
  peek <target> [--turns N]                   Inspect recent prompt/answer turns of a session
  ask <target> <question> [options]           Consult another live session (async wake or --wait-ms)
  spawn <prompt> [options]                    Spawn a child session under the current session
  steer <target> <message> [options]          Inject a message into an active child turn without aborting
  stop <target>                               Abort and close a direct child session
  wait <target> [--wait-ms N]                 Wait until a session finishes its active and queued turns

Options:
  --turns <n>                                 Max recent turns for peek (up to 8)
  --prompt <text>                             Explicit question/prompt/message text
  --urgent                                    Interrupt target child turn and run this question next
  --wait-ms <ms>                              Wait synchronously up to N ms (ask/wait)
  --name <name>                               Human-friendly name for spawned child session
  --cwd <dir>                                 Working directory for spawned child session
  --no-report-back                            Do not report child completion back to parent
  --from <sessionId>                          Caller session ID (default: ONLYLOOPS_SESSION_ID)
  --url <url> --token <token>                 Daemon RPC endpoint (http(s):// or unix://) and Bearer token
  --socket <path>                             Unix domain socket path (shorthand for --url unix://<path>)
  --json                                      Compact JSON output

Environment:
  ONLYLOOPS_DAEMON_URL / ONLYLOOPS_DAEMON_TOKEN Auto-injected inside daemon and session-mesh sessions
  ONLYLOOPS_SESSION_ID                         Current session identity`);
}

export async function sessionCommand(args: string[], flags: Record<string, string | boolean>) {
  const [action, target, ...rest] = args;
  if (flags.help || !action || action === "help") {
    printSessionHelp();
    return;
  }
  const option = (key: string) => {
    const value = flags[key];
    if (value === true) throw new Error(`--${key} needs a value`);
    return typeof value === "string" ? value : undefined;
  };
  const booleanFlag = (key: string) => {
    const value = flags[key];
    if (typeof value === "boolean" || value === undefined) return value;
    if (value === "true") return true;
    if (value === "false") return false;
    throw new Error(`--${key} expects true or false`);
  };
  const number = (key: string) => {
    const value = option(key);
    if (value === undefined) return undefined;
    if (!Number.isFinite(Number(value))) throw new Error(`Invalid --${key}`);
    return Number(value);
  };
  const from = option("from") ?? process.env.ONLYLOOPS_SESSION_ID;
  const waitMs = number("wait-ms");
  let params: object;
  switch (action) {
    case "list": params = {}; break;
    case "peek": params = { sessionRef: target, viewerSessionId: from, turns: number("turns") }; break;
    case "ask": params = { fromSessionId: from, to: target, question: option("prompt") ?? rest.join(" "), urgent: booleanFlag("urgent"), waitMs }; break;
    case "spawn": params = { parentSessionId: from, prompt: option("prompt") ?? args.slice(1).join(" "), name: option("name"), cwd: option("cwd"), reportBack: !booleanFlag("no-report-back") }; break;
    case "steer": params = { fromSessionId: from, to: target, message: option("prompt") ?? rest.join(" ") }; break;
    case "stop": params = { fromSessionId: from, to: target }; break;
    case "wait": params = { viewerSessionId: from, to: target, waitMs }; break;
    default: throw new Error("Expected session list, peek, ask, spawn, steer, stop or wait");
  }
  const socketOpt = option("socket");
  const url = socketOpt ? `unix://${socketOpt}` : (option("url") ?? process.env.ONLYLOOPS_DAEMON_URL);
  const token = option("token") ?? process.env.ONLYLOOPS_DAEMON_TOKEN;
  if (!url || !token) throw new Error("Set ONLYLOOPS_DAEMON_URL and ONLYLOOPS_DAEMON_TOKEN or pass --url/--socket and --token");
  const timeoutMs = action === "wait"
    ? Math.max(10_000, (waitMs ?? 30_000) + 10_000)
    : action === "ask" && waitMs
      ? Math.max(10_000, waitMs + 10_000)
      : 30_000;
  const result = await postDaemonRpc(url, token, `sessions.${action}`, params, { timeoutMs });
  console.log(JSON.stringify(result, null, flags.json ? undefined : 2));
}
