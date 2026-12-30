import { readSessionRuntime } from "../../session-runtime.js";

function printSessionHelp(): void {
  console.log(`Usage: onlyloops session <action> [args] [options]

Actions:
  list                                        List live sessions managed by the daemon
  peek <target> [--turns N]                   Inspect recent prompt/answer turns of a session
  ask <target> <question> [options]           Consult another live session (async wake or --wait-ms)
  spawn <prompt> [options]                    Spawn a child session under the current session

Options:
  --turns <n>                                 Max recent turns for peek (up to 8)
  --prompt <text>                             Explicit question/prompt text
  --urgent                                    Interrupt/steer target session if permitted
  --wait-ms <ms>                              Wait synchronously up to N ms for ask reply
  --name <name>                               Human-friendly name for spawned child session
  --cwd <dir>                                 Working directory for spawned child session
  --no-report-back                            Do not report child completion back to parent
  --from <sessionId>                          Caller session ID (default: session runtime.json)
  --url <url> --token <token>                 Daemon RPC endpoint and Bearer token
  --json                                      Compact JSON output

Runtime file:
  $ONLYLOOPS_SESSION/runtime.json             Auto-written inside daemon sessions`);
}

export async function sessionCommand(args: string[], flags: Record<string, string | boolean>) {
  const [action, target, ...question] = args;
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
  const runtime = readSessionRuntime();
  const from = option("from") ?? runtime?.sessionId;
  let params: object;
  switch (action) {
    case "list": params = {}; break;
    case "peek": params = { sessionRef: target, viewerSessionId: from, turns: number("turns") }; break;
    case "ask": params = { fromSessionId: from, to: target, question: option("prompt") ?? question.join(" "), urgent: booleanFlag("urgent"), waitMs: number("wait-ms") }; break;
    case "spawn": params = { parentSessionId: from, prompt: option("prompt") ?? args.slice(1).join(" "), name: option("name"), cwd: option("cwd"), reportBack: !booleanFlag("no-report-back") }; break;
    default: throw new Error("Expected session list, peek, ask or spawn");
  }
  const url = option("url") ?? runtime?.daemon?.url;
  const token = option("token") ?? runtime?.daemon?.token;
  if (!url || !token) throw new Error("Run inside a daemon session ($ONLYLOOPS_SESSION/runtime.json) or pass --url and --token");
  const response = await fetch(new URL("/rpc", url), {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: `sessions.${action}`, params }),
  });
  if (!response.ok) throw new Error(`Daemon returned HTTP ${response.status}`);
  const body = await response.json() as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  console.log(JSON.stringify(body.result, null, flags.json ? undefined : 2));
}
