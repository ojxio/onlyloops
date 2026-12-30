import { readSessionRuntime } from "../../session-runtime.js";

function printPeerHelp(): void {
  console.log(`Usage: onlyloops peer <action> [args] [options]

Actions:
  list                                        List known peers in the current chat
  ask [--to <p1,p2>] --prompt <text> [opts]   Ask colleague(s) in the chat and collect replies
  watch --exchange <id> [options]             Wait for additional replies on an exchange
  tell [--to <p1,p2>] --prompt <text>         Send a one-way message to the chat or colleague(s)

Options:
  --to <peers>                                Optional comma-separated colleague names or IDs
  --chat <chatId>                             Optional target chat ID (defaults to session chat)
  --prompt <text>                             Message or question text (or positional args)
  --exchange <id>                             Existing exchange ID to continue/watch
  --wait-for <any|all>                        Wait for first reply or all targeted peers
  --wait-ms <ms>                              Maximum milliseconds to wait
  --from <sessionId>                          Caller session ID (default: session runtime.json)
  --url <url> --token <token>                 Daemon RPC endpoint and Bearer token
  --json                                      Compact JSON output

Runtime file:
  $ONLYLOOPS_SESSION/runtime.json             Auto-written inside daemon sessions`);
}

export async function peerCommand(args: string[], flags: Record<string, string | boolean>) {
  const [action, ...rest] = args;
  if (flags.help || !action || action === "help") {
    printPeerHelp();
    return;
  }
  const option = (key: string) => {
    const value = flags[key];
    if (value === true) throw new Error(`--${key} needs a value`);
    return typeof value === "string" ? value : undefined;
  };
  const number = (key: string) => {
    const value = option(key);
    if (value === undefined) return undefined;
    if (!Number.isFinite(Number(value))) throw new Error(`Invalid --${key}`);
    return Number(value);
  };
  const runtime = readSessionRuntime();
  const from = option("from") ?? runtime?.sessionId;
  const peers = option("to")?.split(",").map(name => name.trim()).filter(Boolean);
  const chatId = option("chat");
  const exchangeId = option("exchange");
  const waitFor = option("wait-for");
  const waitMs = number("wait-ms");
  const prompt = option("prompt") ?? rest.join(" ");
  let params: object;
  switch (action) {
    case "list": params = { sessionId: from, ...(chatId ? { chatId } : {}) }; break;
    case "ask": params = { sessionId: from, ...(peers?.length ? { peers } : {}), ...(chatId ? { chatId } : {}), exchangeId, question: prompt, waitFor, waitMs }; break;
    case "watch": params = { sessionId: from, exchangeId, waitFor, waitMs }; break;
    case "tell": params = { sessionId: from, ...(peers?.length ? { peers } : {}), ...(chatId ? { chatId } : {}), exchangeId, message: prompt }; break;
    default: throw new Error("Expected peer list, ask, watch or tell");
  }
  const url = option("url") ?? runtime?.daemon?.url;
  const token = option("token") ?? runtime?.daemon?.token;
  if (!url || !token) throw new Error("Run inside a daemon session ($ONLYLOOPS_SESSION/runtime.json) or pass --url and --token");
  const response = await fetch(new URL("/rpc", url), {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: `peers.${action}`, params }),
  });
  if (!response.ok) throw new Error(`Daemon returned HTTP ${response.status}`);
  const body = await response.json() as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  console.log(JSON.stringify(body.result, null, flags.json ? undefined : 2));
}
