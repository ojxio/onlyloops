import { version } from "./version.js";
import { pageLimits } from "./cli-sessions.js";
import { emitResult, exitStates } from "./ui/result.js";

const groups: Record<string, [string, string][]> = {
  "Get started": [
    ["help, --help, -h", "Show this help and exit"],
    ["version, --version", "Print the installed version"],
    ["init", "Check the runtime, sign in and optionally create models.json"],
    ["upgrade [--check | --yes]", "Check for updates or upgrade the global npm CLI"],
    ["login [provider] [options]", "Sign in via OAuth or API key (~/.onlyloops/auth.json)"],
    ["logout [provider | --all]", "Remove stored credential(s) from ~/.onlyloops/auth.json"],
    ["models [list|path|init|validate]", "Manage ~/.onlyloops/models.json"],
    ["doctor", "Inspect runtime, OS sandbox, and configured providers"],
    ["providers [--json]", "List configured providers (~/.onlyloops & env vars)"],
  ],
  "Run": [
    ["[OPTIONS]", "Start interactive REPL session"],
    ["-p \"<task>\" [OPTIONS]", "Run a headless task"],
    ["run \"<task>\"", "Run a headless task"],
  ],
  "Feishu": [
    ["feishu up --app-id cli_...", "Start a keyless bot"],
    ["feishu groups [--query NAME]", "Browse a page of recent groups"],
    ["feishu setup-card --owner ou_ID --chat GROUP", "Send a private setup form to the owner"],
    ["feishu profile", "List bot profiles and the saved selection"],
    ["feishu auth", "Authorize or verify a Feishu bot profile"],
    ["feishu up", "Set up and start a background Feishu bot"],
  ],
  "Sessions and jobs": [
    ["sessions [--limit N] [--cwd DIR]", "Browse recent sessions and search their files"],
    ["search \"<query>\" [options]", "Search past session history (FTS5 + CJK)"],
    ["jobs [list|poll|kill]", "Inspect, poll, or stop steer-detached bash jobs"],
    ["tree <sessionId>", "Render JSONL tree of branches in a session"],
    ["fork <sessionId> [entryId]", "Fork a session branch into a new session"],
    ["xray <sessionId>", "Inspect model self-edits to transcript.json & tree"],
    ["session <list|peek|ask|spawn>", "Communicate with live daemon sessions"],
  ],
  "Integrations": [
    ["acp", "Run ACP v1 JSON-RPC server over stdio"],
    ["mcp <servers|tools|call|...>", "Inspect and invoke configured MCP servers"],
    ["skill <list|show|prompts>", "Inspect Agent Skills and Prompt Templates"],
    ["trust <allow|deny|list|status>", "Manage persistent project trust"],
    ["peer <list|ask|watch|tell>", "Exchange messages with configured peers"],
  ],
};

const options = `Options:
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
      --append-system-prompt <text> Append host instructions to the static system prompt
      --append-system-prompt-file <path>
                                    Append host instructions from a UTF-8 file to the static system prompt
      --cwd <dir>                   Working directory (default: process.cwd())
      --mcp-config <path>           Path to MCP servers config JSON (deprecated env: ONLYLOOPS_MCP_CONFIG)
      --mcp-oauth-tokens <path>     Path to MCP OAuth token store JSON (deprecated env: ONLYLOOPS_MCP_OAUTH_TOKENS)
      --json                        Emit lifecycle kernel events for tasks (excluding *_delta) or structured output for commands
      --feishu-json                 Emit one final Feishu Schema 2.0 card for a headless run
      --im-json                     Emit chat-bridge formatted JSON events on stdout

Run "onlyloops <command> --help" for subcommand options and environment variables.
`;

export function printHelp(): void {
  console.log(`onlyloops v${version} — coding agent\n\nUsage: onlyloops [command] [options]`);
  for (const [title, entries] of Object.entries(groups)) {
    console.log(`\n${title}`);
    for (const [usage, summary] of entries) console.log(`  onlyloops ${usage.padEnd(38)} ${summary}`);
  }
  console.log(`\n${options}`);
}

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
  --mcp-config <path>               MCP servers config JSON (deprecated env: ONLYLOOPS_MCP_CONFIG)
  --mcp-oauth-tokens <path>         MCP OAuth token store JSON (deprecated env: ONLYLOOPS_MCP_OAUTH_TOKENS)
  --append-system-prompt <text>     Default host instructions appended to the static system prompt
  --append-system-prompt-file <path>
                                    Default host instructions file appended to the static system prompt`,
    feishu: `Usage: onlyloops feishu <command> [options]

Keyless setup
  onlyloops feishu up --app-id cli_...   Use ~/.onlyloops/feishu/provider.mjs or set it up interactively

Profile setup
  Run onlyloops feishu up (background) or start (foreground) in a terminal.
  Choose access, then send the printed code to the bot in a private chat.

Groups and access
  groups [--query NAME] [--limit N] [--cursor TOKEN]  Search one recent page (1-100, default 10)
  setup-card --owner ou_ID --chat ID_OR_NAME   Send a private setup form (up to five groups)
  up --setup-card ID_OR_NAME        Send privately to the owner after startup (up to five groups)
  up --pair [--pair-scope dm|all]   Pair via private chat (default dm, all for setup cards)
  up --owner <ou_...>               Allow this operator to configure groups with cards or /wire
  --json                            NDJSON for up, groups, setup-card, status and doctor

Commands
  ids                               Find your open_id and a private or group chat_id without granting access
  profile [list]                    Show profiles and the saved selection
  profile use <name>                Switch to a saved profile
  profile use -                     Return to the previous profile
  auth                              Authorize or verify a bot without starting a service
  up, install                       Check and start a per-profile user service
  status                            Show supervisor release, PID and previous release when hosted
  reload                            Request a non-blocking turn-boundary hot reload
  logs [-f] [-n <lines>]            Show last 50 lines or follow the log
  restart, stop, uninstall          Manage the service (uninstall keeps logs)
  send --as bot|me ...              Send a message (bot via OpenAPI, me via owner-only confirmation card)
  recall --as bot|me ...            Recall a message (--message-id)
  personal-login                    Obtain personal credentials (QR or --cookie-stdin, mode 0600)
  start, doctor                     Run in foreground or check bot access

  Group sessions can run read_unseen_scope_messages as a standalone Bash command to read unseen history.

Identity
  --app-id <cli_...>                Keyless bot and service selector, instead of --profile
  --bot-provider <file>             Trusted identity module (default for --app-id is ~/.onlyloops/feishu/provider.mjs)
  --profile <name>                  Override for bot and service commands
  Profile priority                  --profile, LARK_CLI_PROFILE, LARKSUITE_CLI_PROFILE,
                                    current lark-cli profile, then default if empty

Startup options for up, install and start
  --cwd <dir> --model <id>          Workspace and default model
  --sandbox <mode>                  workspace-write | read-only | off
  --no-net                          Disable sandbox network
  --sessions-dir <dir>              Default ~/.onlyloops/sessions
  --chats-file <path>               Default ~/.onlyloops/chats.json
  --no-native-cot                   Disable native CoT messages in all chats without showing progress
  --no-model-display                Hide the model name in reply card footers in all chats
  --mentions-file <path>            Persist per-chat mention names and aliases (default in memory)
  --personal-credentials <path>     Opt in to native personal sends (--as me; requires --owner <ou_...>)
  --personal-chats-file <path>      Optional JSON map from oc_... chat IDs to native chat IDs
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
  --mcp-config <path>               MCP servers config JSON (deprecated env: ONLYLOOPS_MCP_CONFIG)
  --mcp-oauth-tokens <path>         MCP OAuth token store JSON (deprecated env: ONLYLOOPS_MCP_OAUTH_TOKENS)
  --append-system-prompt <text>     Default host instructions appended to the static system prompt
  --append-system-prompt-file <path>
                                    Default host instructions file appended to the static system prompt`,
    init: `Usage: onlyloops init [--json]
  --json  Report detected providers without prompting or starting sign-in.

Setup
  Check the runtime and providers, sign in and optionally create ~/.onlyloops/models.json.
  Move with the arrow keys, toggle with Space and confirm with Enter. Esc cancels.

Sign in
  Choose Codex to authorize reuse of a local Codex login or sign in separately.
  Choose Agent Plan to use your account directly or reuse an existing gateway.
  Run onlyloops login agent-plan [--no-browser] to authorize the local account provider.

Environment
  Set ONLYLOOPS_AGENT_PLAN_SOURCE to your trusted HTTPS setup link for first-time installation.
  Set ONLYLOOPS_AGENT_PLAN_PORT to change the loopback port (default 42532, 0 disables discovery).`,
    login: `Usage: onlyloops login [provider] [--method oauth|device|api-key] [--api-key <val> | --key-stdin] [--enterprise-domain <host>] [--no-browser] [--list] [--json]

Sign in
  onlyloops login openai-codex --reuse --yes --json   Link the local login read-only until logout
  onlyloops login agent-plan --yes [--method direct|gateway] [--no-browser] --json
  onlyloops login agent-plan [--no-browser]  Install or reuse the Agent Plan account provider
  onlyloops login --list [--json]            Show saved providers
  With no arguments, select with Space and confirm with Enter. Esc cancels.

Credentials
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
    search: `Usage: onlyloops search "<query>" [options]
       onlyloops search list [--since <dur|iso>] [--cwd <path|all>] [--limit N]
       onlyloops search show <session_id> --around <entry_id> [-C N] [--full]
       onlyloops search reindex [--sessions-dir <dir>]
       onlyloops search status [--sessions-dir <dir>]

Options
  --cwd <dir|current|all>  Hard-filter by working directory (default boosts current cwd)
  --type <kind>            user | assistant | tool_call | tool_result
  --since <dur|iso>        Relative duration (e.g. 24h, 7d, 30d) or ISO timestamp
  --session <id>           Restrict search to a single session
  --scope <key>            Filter by scopeKey (locked when session runtime.json sets searchScope)
  --include-abandoned      Include checkout-abandoned branch entries
  --include-current        Include the current session (default excluded)
  --flat                   Return individual entries instead of aggregating by session
  --limit <n>              Max results (default 10, max 100)
  --around <entry_id>      Target entry for search show
  -C, --context <n>        Entries before/after target for search show (default 3, max 50)
  --full                   Show full untruncated entry text in search show
  --sessions-dir <dir>     Override settings.sessionsDir or ~/.onlyloops/sessions
  --json                   Emit NDJSON structured result (schema_version 1)`,
    sessions: `Usage: onlyloops sessions [options]

Browse recent sessions, newest first
  --limit <n>          Page size (default ${pageLimits.default_limit}, maximum ${pageLimits.max_limit})
  --cursor <token>     Continue from next_cursor
  --cwd <dir>          Filter by exact working directory
  --sessions-dir <dir> Override settings.sessionsDir or ~/.onlyloops/sessions

Search
  --json               Compact page with one-line previews and shared file templates
  --full               Include original records with full prompts in JSON (large)
  rg -li --max-depth 2 -g session.jsonl 'text' ~/.onlyloops/sessions
  For a keyless bot use --sessions-dir ~/.onlyloops/feishu/<app-id>/sessions`,
    tree: `Usage: onlyloops tree <sessionId> [--sessions-dir <dir>]

Render the JSONL branch tree of a saved session.`,
    fork: `Usage: onlyloops fork <sessionId> [entryId] [--sessions-dir <dir>]

Fork a session branch from head (or a specific entryId) into a new session.`,
    xray: `Usage: onlyloops xray <sessionId> [--sessions-dir <dir>]

Inspect model self-edits to transcript.json and session branch tree.`,
    run: `Usage: onlyloops run "<task>" [options]

Run a headless single task (equivalent to \`onlyloops -p "<task>"\`; use "-" to read prompt from stdin).`,
  };

export function printSubcommandHelp(command: string): boolean {
  const text = Object.hasOwn(helps, command) && helps[command];
  if (!text) return false;
  console.log(text);
  return true;
}


export function printManifest(command?: string): void {
  const commands = Object.values(groups).flat().map(([usage]) => usage);
  const source = command ? helps[command] ?? commands.filter(u => u.startsWith(command)).join(" ") : options;
  const flags = [...new Set(source.split("\n").filter(line => !line.trimStart().startsWith("rg "))
    .flatMap(line => line.match(/--[a-z][a-z-]*/g) ?? []))];
  emitResult(`onlyloops${command ? ` ${command}` : ""} --help`, {
    code: "help", data: {
      version, commands: command ? commands.filter(u => u.split(" ")[0] === command) : commands,
      flags, exit_codes: exitStates, contract: { format: "ndjson", final_event: "result", schema_version: 1 },
      ...(command === "sessions" && {
        page: {
          ...pageLimits,
          files: { session: "<session_id>/session.jsonl", transcript: "<session_id>/transcript.json" },
          paths: "relative to sessions_dir",
          next_cursor: "null on last page",
        },
        search: "rg -li --max-depth 2 -g session.jsonl -- <text> <sessions_dir>",
        item: ["session_id", "name?", "cwd?", "updated_at", "entries", "preview?"],
      }),
    },
  });
}
