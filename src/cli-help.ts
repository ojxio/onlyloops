import { version } from "./version.js";

export function printHelp(): void {
  console.log(`onlyloops v${version} — Minimal-core TypeScript coding agent (FreeHand philosophy)

Usage:
  onlyloops [OPTIONS]                      Start interactive REPL session
  onlyloops -p "<task>" [OPTIONS]          Run a headless task
  onlyloops help, --help, -h               Show this help and exit
  onlyloops version, --version             Print the installed version
  onlyloops init                           Check the runtime, sign in and optionally create models.json
  onlyloops upgrade [--check | --yes]      Check for updates or upgrade the global npm CLI
  onlyloops login [provider] [options]     Sign in via OAuth or API key (~/.onlyloops/auth.json)
  onlyloops logout [provider | --all]      Remove stored credential(s) from ~/.onlyloops/auth.json
  onlyloops models [list|path|init|validate] Manage Pi-aligned ~/.onlyloops/models.json catalog
  onlyloops doctor                         Inspect runtime, OS sandbox, and configured providers
  onlyloops feishu profile                 List bot profiles and the saved selection
  onlyloops feishu auth                    Authorize or verify a Feishu bot profile
  onlyloops feishu up                      Set up and start a background Feishu bot
  onlyloops providers [--json]             List configured providers (~/.onlyloops & env vars)
  onlyloops sessions                       List saved sessions
  onlyloops jobs [list|poll|kill]          Inspect, poll, or stop steer-detached bash jobs
  onlyloops tree <sessionId>               Render JSONL tree of branches in a session
  onlyloops fork <sessionId> [entryId]     Fork a session branch into a new session
  onlyloops xray <sessionId>               Inspect model self-edits to transcript.json & tree
  onlyloops acp                            Run ACP v1 JSON-RPC server over stdio
  onlyloops mcp <servers|tools|call|...>   Inspect and invoke configured MCP servers
  onlyloops skill <list|show|prompts>      Inspect Agent Skills and Prompt Templates
  onlyloops trust <allow|deny|list|status> Manage persistent project trust (~/.onlyloops/trust.json)
  onlyloops peer <list|ask|watch|tell>      Exchange messages with configured peers
  onlyloops session <list|peek|ask|spawn>  Communicate with live daemon sessions
  onlyloops daemon [--port N | --socket P] Start Daemon-first App-Server (HTTP RPC + SSE)

Options:
  -p, --prompt <text>               Run headless prompt (use "-" to read from stdin)
  -i, --image <path|url>            Attach an image (PNG/JPEG/GIF/WEBP path, data URL, or HTTP URL; repeatable)
  -m, --model <id>                  Model or virtual model (default: auto)
      --provider <id>               Force a provider ID (e.g. openai, anthropic, or a custom ID from models.json)
      --reasoning-effort <level>    off | minimal | low | medium | high | xhigh (OpenAI Responses/Chat)
      --prompt-cache-key [key|auto] Prompt cache affinity key ("auto" uses session ID)
      --context-window <tokens>     Override context window size for meter display
      --max-turns <n>               Maximum ReAct turns per run (default: unlimited)
  -s, --sandbox <mode>              off | workspace-write | read-only (default: off)
      --no-net                      Disable network inside OS sandbox
  -e, --extension <path>            Load an extra extension/hook file or directory (repeatable)
      --no-extensions               Disable dynamic extension loading
      --approve                     Allow repo-local extensions for this run (alias: --allow-project-extensions)
      --no-approve                  Deny repo-local extensions for this run (overrides trust.json)
      --session <id>                Resume or name a session ID
  -c, --continue                    Continue most recent session for current cwd
  -r, --resume [query]              Resume a saved session by ID prefix, name, or prompt keyword
      --no-project-agents           Skip hierarchical project AGENTS.md discovery
      --cwd <dir>                   Working directory (default: process.cwd())
      --mcp-config <path>           Path to MCP servers config JSON (or ONLYLOOPS_MCP_CONFIG)
      --mcp-oauth-tokens <path>     Path to MCP OAuth token store JSON (or ONLYLOOPS_MCP_OAUTH_TOKENS)
      --json                        Emit newline-delimited KernelEvent JSON on stdout
      --feishu-json                 Emit one final Feishu Schema 2.0 card for a headless run
      --im-json                     Emit chat-bridge formatted JSON events on stdout

Run "onlyloops <command> --help" for subcommand options and environment variables.
`);
}

export function printSubcommandHelp(command: string): boolean {
  const helps: Record<string, string> = {
    acp: `Usage: onlyloops acp [options]

Run an ACP v1 JSON-RPC 2.0 server over stdio (supports initialize, session/new, session/load, session/prompt, session/steer, session/cancel, session/set_model, session/set_config_option).

Options:
  --sessions-dir <dir>              Session storage directory (default: ~/.onlyloops/sessions)
  -m, --model <id>                  Default model or virtual model
  --provider <id>                   Pin a discovered provider ID
  --reasoning-effort <level>        off | minimal | low | medium | high | xhigh
  --prompt-cache-key [key|auto]     Prompt cache affinity key
  --context-window <tokens>         Override context window size for meter display
  --max-turns <n>                   Maximum ReAct turns per prompt (default: unlimited)
  -s, --sandbox <mode>              off | workspace-write | read-only (default: off)
  --no-net                          Disable network inside OS sandbox
  -e, --extension <path>            Load an extra extension/hook file or directory (repeatable)
  --no-extensions                   Disable dynamic extension loading
  --approve / --no-approve          Override project trust for repo-local extensions
  --mcp-config <path>               MCP servers config JSON (or ONLYLOOPS_MCP_CONFIG)
  --mcp-oauth-tokens <path>         MCP OAuth token store JSON (or ONLYLOOPS_MCP_OAUTH_TOKENS)`,
    feishu: `Usage: onlyloops feishu <command> [options]
  First run: onlyloops feishu up (background) or start (foreground) in a terminal.
  Follow setup, DM the bot the printed code, then choose access. No IDs or chats.json needed.

  ids                               Find your open_id and a private or group chat_id without granting access
  profile [list]                    Show profiles and the saved selection
  profile use <name>                Switch to a saved profile
  profile use -                     Return to the previous profile
  auth                              Authorize or verify a bot without starting a service
  up, install                       Check and start a per-profile user service
  status                            Show state, PID, log path and recent output
  logs [-f] [-n <lines>]            Show last 50 lines or follow the log
  restart, stop, uninstall          Manage the service (uninstall keeps logs)
  start, doctor                     Run in foreground or check bot access

  Group sessions can run read_unseen_scope_messages as a standalone Bash command to read unseen history.

  --profile <name>                  Override for bot and service commands
  --app-id <cli_...>                Keyless bot and service selector, instead of --profile
  --bot-provider <file>             Trusted identity module (default for --app-id is ~/.onlyloops/feishu/provider.mjs)
  Profile priority                  --profile, LARK_CLI_PROFILE, LARKSUITE_CLI_PROFILE,
                                    current lark-cli profile, then default if empty

Startup options for up, install and start
  --cwd <dir> --model <id>          Workspace and default model
  --sandbox <mode>                  workspace-write | read-only | off
  --no-net                          Disable sandbox network
  --sessions-dir <dir>              Default ~/.onlyloops/sessions
  --chats-file <path>               Default ~/.onlyloops/chats.json
  --no-native-cot                   Use progress cards instead of native CoT messages in all chats
  --mentions-file <path>            Persist per-chat mention names and aliases (default in memory)
  --allow-chat <oc_...>             Repeatable. Alone, allows everyone in these chats
  --allow-user <ou_...>             Repeatable. Alone, allows these senders across chats
Both filters must match when supplied together. Without filters, use wired chats or pair interactively if none exist.`,
    daemon: `Usage: onlyloops daemon [--port N | --socket PATH] [options]

Start the local HTTP JSON-RPC + SSE daemon control plane (exposes sessions.*, peers.*, and mcp.* RPCs).

Options:
  --port <n>                        TCP port on 127.0.0.1 (default: 4180)
  --socket <path>                   Listen on a Unix domain socket instead of TCP
  --sessions-dir <dir>              Session storage directory (default: ~/.onlyloops/sessions)
  --cwd <dir>                       Default working directory
  -m, --model <id>                  Default model or virtual model
  --provider <id>                   Pin a discovered provider ID
  -s, --sandbox <mode>              Default sandbox mode: off | workspace-write | read-only
  --no-net                          Disable network inside OS sandbox
  --mcp-config <path>               MCP servers config JSON (or ONLYLOOPS_MCP_CONFIG)
  --mcp-oauth-tokens <path>         MCP OAuth token store JSON (or ONLYLOOPS_MCP_OAUTH_TOKENS)`,
    init: `Usage: onlyloops init

Check the runtime and providers, sign in and optionally create ~/.onlyloops/models.json.
Move with the arrow keys, toggle with Space and confirm with Enter. Esc cancels.
Choose Codex to authorize reuse of a local Codex login or sign in separately.
Choose Agent Plan to use your account directly or reuse an existing gateway.
Run onlyloops login agent-plan [--no-browser] to authorize the local account provider.
Set ONLYLOOPS_AGENT_PLAN_SOURCE to your trusted HTTPS setup link for first-time installation.
Set ONLYLOOPS_AGENT_PLAN_PORT to change the loopback port (default 42532, 0 disables discovery).`,
    login: `Usage: onlyloops login [provider] [--method oauth|device|api-key] [--api-key <val> | --key-stdin] [--enterprise-domain <host>] [--no-browser] [--list] [--json]

Pi-aligned provider authentication stored in ~/.onlyloops/auth.json (0600).
API keys accept literals, "$ENV_VAR" references, or "!command" secret-manager commands.
Built-in OAuth providers: anthropic, openai-codex, openrouter, github-copilot.`,
    logout: `Usage: onlyloops logout [provider] [--all] [--json]

Remove stored credential(s) from ~/.onlyloops/auth.json.`,
    models: `Usage: onlyloops models [list|path|init|validate] [--force] [--json]

Inspect, initialize, or validate the Pi-aligned ~/.onlyloops/models.json catalog.`,
    providers: `Usage: onlyloops providers [--json]

List active providers from ~/.onlyloops/{models,auth}.json and standard environment variables.`,
    doctor: `Usage: onlyloops doctor [--mcp-config <path>] [--mcp-oauth-tokens <path>] [--cwd <dir>]

Inspect Node runtime, OS sandbox capabilities, configured providers, and MCP servers.`,
    jobs: `Usage: onlyloops jobs <subcommand> [options]

Inspect, poll, or stop bash processes detached to background by user steering.
Uses $ONLYLOOPS_SESSION automatically when run inside a session, or --session-dir <dir>.

Subcommands:
  list                                    List detached jobs with live status and unread bytes
  poll <jobId> [--offset <bytes>]         Read incremental output (also: show, logs)
               [--from-start] [--max-bytes <n>] [--wait <sec>] [--no-advance] [--json]
  kill <jobId> [--signal TERM|KILL]       Stop a detached job process group (also: stop)`,
    sessions: `Usage: onlyloops sessions [--sessions-dir <dir>] [--json]

List saved session directories, entry counts, and current branch heads.`,
    tree: `Usage: onlyloops tree <sessionId> [--sessions-dir <dir>]

Render the JSONL branch tree of a saved session.`,
    fork: `Usage: onlyloops fork <sessionId> [entryId] [--sessions-dir <dir>]

Fork a session branch from head (or a specific entryId) into a new session.`,
    xray: `Usage: onlyloops xray <sessionId> [--sessions-dir <dir>]

Inspect model self-edits to transcript.json and session branch tree.`,
    run: `Usage: onlyloops run "<task>" [options]

Run a headless single task (equivalent to \`onlyloops -p "<task>"\`; use "-" to read prompt from stdin).`,
  };
  const text = helps[command];
  if (!text) return false;
  console.log(text);
  return true;
}

