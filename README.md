<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme-banner-dark.svg?v=2">
    <source media="(prefers-color-scheme: light)" srcset="./assets/readme-banner-light.svg?v=2">
    <img alt="OnlyLoops — Less harness. Fewer tokens." src="./assets/readme-banner-light.svg?v=2" width="100%">
  </picture>
</p>

<p align="center">
  <a href="https://onlyloops.github.io/onlyloops/">Website</a> ·
  <a href="https://onlyloops.github.io/onlyloops/docs.html">Docs</a> ·
  <a href="https://github.com/onlyloops/onlyloops/releases">Releases</a> ·
  <a href="https://www.npmjs.com/package/onlyloops">npm (<code>onlyloops</code>)</a>
</p>

OnlyLoops is a minimal TypeScript agent kernel that plugs into any ACP-compatible wrapper — Zed, JetBrains, T3, Orca, BotMux — or runs natively in Feishu and headless scripts. The model sees a ~200-word prompt, a single `bash` tool, and a `$ONLYLOOPS_SESSION/transcript.json` it can edit; everything else stays on the host across 15 decoupled modules outside `src/core/`.

---

## Install

Requires **Node.js 22+**. If the CLI detects an older runtime it reports the active Node executable and exits with code 4 before setup. The npm package and CLI command are both `onlyloops`.

```bash
npm install -g onlyloops
onlyloops init
```

`onlyloops login` signs you in. `onlyloops init` also checks your runtime, OS sandbox and providers, and can create `~/.onlyloops/models.json`. Use `onlyloops version` or `onlyloops --version` to check the installed version at any time.

### Upgrade

Run `onlyloops upgrade --check` to compare your version with the npm `latest` tag. Run `onlyloops upgrade` to confirm and install a newer stable version, or `onlyloops upgrade --yes` for unattended installation. The command only updates the active global npm installation. For a source checkout, update via Git and rebuild. Restart running sessions after upgrading.

Interactive terminals check for updates in the background and cache successful checks for 24 hours under `~/.onlyloops` (or `ONLYLOOPS_HOME`). Set `ONLYLOOPS_NO_UPDATE_CHECK=1` to disable reminders. Headless runs, CI and sessions with networking disabled skip the automatic check.

### Connect a model

**Built-in provider.** In `onlyloops init`, choose **Other providers**, select a provider and sign in. OnlyLoops uses your existing settings or automatic routing. For OpenAI API access you can also run `onlyloops login openai` or set `OPENAI_API_KEY` in your shell. ChatGPT subscribers can use `onlyloops login openai-codex` instead.

List model IDs, then test one your account can use. This OpenAI example makes a real request.

```bash
onlyloops models list
onlyloops --provider openai -m gpt-5-mini -p "Reply with OK"
```

Model SSE streams time out after 120 seconds without a complete model event. Comments, ping events and partial frames do not extend the deadline. For OpenAI Responses streams, OnlyLoops retries idle timeouts, transient server errors and disconnects before a terminal event on the same provider. By default, the current request gets up to two retries shared with HTTP and connection failures. Completed local tools are not run again. A retry can incur another model charge. Live clients may already have displayed partial text, but only the successful attempt enters the transcript.

**Choose how long the selection lasts.**

- **One command:** `--provider openai -m gpt-5-mini` pins both IDs for that run. `--model` is the long form of `-m`.
- **Current session:** `/model` lists choices, `/model gpt-5-mini` switches models and `/model auto` restores automatic selection. A pinned provider stays pinned.
- **Future sessions:** set `"defaultProvider"` and `"defaultModel"` in `~/.onlyloops/settings.json`. The older `"provider"` and `"model"` keys still work and take precedence with a warning if values conflict in the same file. Project `.onlyloops/settings.json` overrides user settings. Command-line flags take precedence.

<details>
<summary>Local model or OpenAI-compatible gateway</summary>

Run `onlyloops models path` to locate `models.json`. If it does not exist, `onlyloops models init` creates a starter for a running local server. Set its `baseUrl` and model `id` to match your server. The starter uses Ollama's default port and assumes the example model is already installed. For an existing catalog, merge this entry into `providers` under an unused name, then adjust the command below to match.

```json
{
  "providers": {
    "local-openai": {
      "baseUrl": "http://127.0.0.1:11434/v1",
      "api": "openai-completions",
      "models": [{ "id": "qwen2.5-coder:32b" }]
    }
  }
}
```

```bash
onlyloops models validate
onlyloops models list
onlyloops --provider local-openai -m qwen2.5-coder:32b -p "Reply with OK"
```

See [model setup and troubleshooting](https://onlyloops.github.io/onlyloops/docs.html#providers) for authenticated gateways and project defaults.

</details>

<details>
<summary>Reuse Codex or sign in to Agent Plan</summary>

For automation, start with `onlyloops init --json`. It reports available providers and probes the configured loopback gateway. It returns exit 3 when a provider is needed. Unknown account and browser capabilities are `null` until authorization. Discovery does not run the account plugin.

```bash
onlyloops login openai-codex --reuse --yes --json
onlyloops login agent-plan --yes --no-browser --json
onlyloops login agent-plan --method gateway --yes --json
```

Use `--yes` only after reviewing the requested access. Codex reuse can replace an existing OnlyLoops binding. Direct Agent Plan access can install the provider from `ONLYLOOPS_AGENT_PLAN_SOURCE` and takes priority over an existing gateway. If browser sign-in is needed, use the URL in `signin_ready` before `expires_in_sec` elapses. This is the remaining time in the five-minute authorization window, rounded up. `browser_opened` means the launcher exited successfully within 500 ms. Otherwise the link remains available for manual use. `--no-browser` disables launching the browser. Read through `signin_complete` to the final `result` and check its `exit_code`.

If direct Agent Plan sign-in fails, `--json` can include the failed stage in `causes[0].status` alongside `agent_plan_signin_failed`. The stages are `provider` (loading the provider or preparing sign-in), `browser` (browser authorization), `account` (local account confirmation) and `models` (model discovery failed or returned no usable models). Provider error details stay private.

Interactive `onlyloops login`, `onlyloops init` and the first run share a menu. Use ↑ and ↓ to move, Space to check or uncheck each option, Enter to confirm and Esc to cancel. Check both **Codex** and **Agent Plan** to set them up together. Each login is saved as it succeeds.

- **OpenAI Codex.** If `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`) exists, confirm read-only reuse with `y`. OnlyLoops saves the path and account ID and reads the current ChatGPT access token for each request to the official Codex endpoint. Codex handles renewal. Run `onlyloops logout openai-codex` to unlink, or rerun `init` after an account change. If you decline or your login is expired or keychain-only, browser and device-code login remain available. The built-in Codex catalog is static. Pass an ID supported by your account with `onlyloops --provider openai-codex -m <id>`, even if the catalog omits it.
- **Agent Plan.** Run `onlyloops login agent-plan` or choose Agent Plan in the menu. Check the provider path and press Enter (or `y`) to confirm access, or enter `n` to cancel. The provider reuses your account if you are signed in. For first-time sign-in, a browser-enabled provider supplies an authorization link. OnlyLoops prints the link, tries to open it and waits for confirmation. A five-minute deadline covers provider startup, authorization and model discovery. Complete sign-in in the browser. Model discovery then continues automatically. Use `onlyloops login agent-plan --no-browser` to open the link yourself. Press Ctrl+C to cancel.

**First-time installation.** If you do not have the provider, paste the setup link supplied by your administrator. Check the registry, package name and destination before confirming. OnlyLoops runs the provider with your user permissions. With npm on your PATH, confirmation installs a compatible stable 1.x release locally and continues sign-in. Later logins reuse the installation without contacting npm. Cancelling sign-in after installation leaves the provider available for a retry.

Administrators can set `ONLYLOOPS_AGENT_PLAN_SOURCE=https://registry.example.org/@team/onlyloops-agent-plan` to skip the link prompt. Replace the example host and scope with your trusted registry and scope. The registry must support HTTPS downloads without credentials and serve the package and dependencies from the same origin. OnlyLoops disables install scripts, ignores npm configuration overrides and retains the resolved versions and integrity hashes in a local `package-lock.json`. Installation times out after two minutes. An existing installation is never replaced.

Manual installation still works. Place the extracted package and runtime dependencies under `${ONLYLOOPS_HOME:-$HOME/.onlyloops}/providers/agent-plan/`. The entry point `dist/index.js` must export `AgentPlanPlugin` with local OAuth, model discovery and a Chat Completions fetch adapter.

For provider authors, the OAuth method's `authorize()` returns `{ method: "auto", url, callback, cancel? }`. Use an empty or omitted `url` for an existing login. When sign-in is needed, return an HTTPS browser link safe to display and keep private challenge state inside the provider. `callback()` waits for approval and returns `{ type: "success", key: "local" }` on success. The plugin factory, `authorize()` and `callback()` receive `{ signal }` during login, and the model discovery context includes the same `AbortSignal`. Use it to stop pending work. Use `cancel()` to release a pending authorization on failure, timeout or cancellation. OnlyLoops does not wait for cleanup to finish. Optional `auth.logout()` lets `onlyloops logout agent-plan` clear provider-side session state (bounded to 3 seconds) after removing `auth.json`. Sign-in errors may carry numeric `status` (`400`–`599`) and allowlisted `code` (`seat_not_found`, `auth_rejected`, `rate_limited`, `session_missing`, `invalid_challenge`, `network_error`) or standard Node network error codes; OnlyLoops never echoes raw provider messages. Older local-only providers still work with existing logins. Ask your administrator for a browser-enabled version if you need to sign in for the first time.

OnlyLoops saves an authorization ID, a provider entry point digest and model metadata in `auth.json`. The provider manages account credentials. Run `onlyloops models list`, then `onlyloops --provider agent-plan -m agent-plan/<model> -p "Reply with OK"`. Sign in again to refresh the list or approve an updated driver. Use `onlyloops logout agent-plan` to unlink and prevent pending retries from sending another request. A pre-existing `models.json` route is temporarily superseded only after confirmation and becomes active again on logout.

To reuse an already signed-in gateway, type `gateway` at the access prompt when offered. Choose this only if you trust the displayed endpoint to receive prompts. OnlyLoops checks `http://127.0.0.1:42532/v1/models` after selection and adds `agent-plan/` chat models to `models.json` if absent. Set `ONLYLOOPS_AGENT_PLAN_PORT` to change the port or `0` to hide this option. Run `onlyloops init` to repair a retired default. A project override can be updated separately from user defaults.

</details>

<details>
<summary>Install from GitHub Release tarball or build from source</summary>

**From a GitHub Release:**

```bash
tag=v0.2.3
archive="onlyloops-${tag#v}.tgz"
gh release download "$tag" --repo onlyloops/onlyloops --pattern "$archive"
npm install -g "./$archive"
onlyloops --version
```

**From source:**

```bash
git clone https://github.com/onlyloops/onlyloops.git && cd onlyloops
pnpm install
pnpm run build
pnpm test
node dist/cli.js doctor
```

`pnpm check [filter]` runs Vitest with a fresh build and saves the full log in a private temporary directory. Use `pnpm -s check cli-sessions` to suppress pnpm’s own banner and see just the summary or failure excerpt. Vitest isolates `HOME`, `ONLYLOOPS_HOME` and `TMPDIR` and clears inherited `ONLYLOOPS_*`, `LARK_*`, `LARKSUITE_*` and `FEISHU_*` settings before starting workers.

Builds and Vitest runs take an exclusive `.dist-build.lock` in the checkout. A competing run exits immediately. Tests fail if the source or compiled files change before teardown. After an abrupt termination, check the PID in the lock file and remove it only once the owner has stopped.

`onlyloops --version` prints the package version plus the first ten commit digits and an optional `-dirty` suffix. Source archives without Git metadata use a build input hash. Build logs also identify the executable and the source and output hashes.

</details>

---

## Terminal-Bench 2.0 (77 tasks × 3 rounds)

OnlyLoops `75a2a18` and Codex `0.177.4` used the same base model with reasoning effort set to `high`. The Codex runs were recorded earlier. The routes and test windows differed, so these results measure the two setups as tested.

| Metric | OnlyLoops | Codex | Change vs. Codex |
|---|---:|---:|---:|
| Pass rate | **83.12%** (192/231) | 80.52% (186/231) | +2.60 pp |
| Passed all 3 rounds | 62/77 | 58/77 | +4 tasks |
| Cumulative agent time per round | 388.4 min | 407.5 min | −4.7% |
| **Total tokens** | **25.71M** | 47.66M | **−46.1%** |
| Model requests | 1,130 | 1,640 | −31.1% |
| Average input per request | 22.4K | 28.8K | −22.3% |
| Uncached input tokens | 1.53M | 1.78M | −14.2% |
| Output tokens | 369.8K | 355.3K | +4.1% |
| Estimated cost | **$36.53** | $46.65 | **−21.7%** |

**Scoring and time.** Each agent ran 77 of 89 tasks three times. OnlyLoops passed 64, 63 and 65 tasks. Codex passed 64, 60 and 62. Verifier timeouts count as non-passes. Time sums agent durations across all 77 tasks, excluding verification, then averages the three rounds.

**Usage and cost.** The 67 tasks with complete metering across all six runs provide 201 paired observations. We excluded tasks with missing usage or disk incidents. Usage and cost are per-round means. Average input divides total input by total requests. Changes use unrounded values. Estimated rates per million tokens are $8 for uncached input, $0.40 for cached input and $40 for output. Most of the token reduction came from fewer cached input tokens, so the estimated cost fell less than total tokens.

---

## Browse saved sessions

```bash
onlyloops sessions --cwd . --limit 5
onlyloops sessions --json
onlyloops sessions --help --json
onlyloops feishu --help --json
```

Help and session listings with `--json` end with one NDJSON `result` record. Check `ok`, `code` and `exit_code` before reading `data`. For invalid session options the CLI exits with code 2 and returns a suggested command in `next_commands`.

`sessions --json` now returns a page in `data.items` instead of a raw array. Pages default to 10 records and allow up to 100. Pass `data.next_cursor` to `--cursor` with the same filters until it is `null`. Each preview unwraps Feishu JSON envelopes (`operator_instruction`, `peer_message`, `quote`, or `[<msg_type>]`) before capping to 120 characters, and empty `cwd`/`preview` fields are omitted. Add `--full` for the original record fields including the entire first prompt on that page.

Resolve `data.files.session` and `data.files.transcript` by substituting `<session_id>` against `data.sessions_dir` instead of repeating paths on each item. A session may only have one of the two files. Use `data.search` with your search text to find matching logs in the selected directory (`next_commands` contains only runnable pagination commands). `--cwd` filters the listing only. `--sessions-dir` takes priority over `settings.sessionsDir`, then the default `~/.onlyloops/sessions`. To inspect a keyless bot, use `--sessions-dir ~/.onlyloops/feishu/<app-id>/sessions` with its app ID.

## Ways In

### 1. ACP v1 — Any Editor or Workbench

Connect Zed, JetBrains, T3, Orca, BotMux, or any ACP v1 client over stdio:

```bash
onlyloops acp --sandbox workspace-write
```

Supports `initialize`, `session/new`, `session/load`, `session/prompt`, `session/steer`, `session/cancel`, `session/set_model`, `session/set_config_option`, `session/set_title`, `session/fork`, multimodal images, and `resource_link` blocks.

### 2. Native Feishu Bot (Background Service)

After configuring a model with `onlyloops login`, run one command in a terminal:

```bash
onlyloops feishu up       # Background service (systemd --user or launchd)
# Or run onlyloops feishu start for the current foreground session.
```

1. Follow the setup prompts to select or create an app. In the [Feishu developer console](https://open.feishu.cn/app), enable the bot and include yourself in its availability range. Under Events & Callbacks, choose long connections, add the `im.message.receive_v1` event and the `card.action.trigger` callback. Grant the required message permissions, including `im:message.p2p_msg:readonly` and `im:message:send_as_bot`. Publish the version and wait for approval if needed.
2. With no filters or wired chats, choose access and wait for the listener to connect. Follow the printed link to open the bot’s private chat, or search for the displayed bot name. Send the one-time code **in that private chat** within five minutes. The link contains only the public app ID. If publication took longer, rerun the command. Choose `1` or Enter for your DMs and mentions in groups, `2` to also send setup cards, `3` for this DM only or `4` to cancel. `up` saves the filters in the service configuration. Use `restart` to reuse them. `start` keeps them for this run only.
3. Send a new message and try a card button to check both subscriptions. `auth` and `doctor` verify bot API access only.

**Messages and controls.** Send `/stop` as a human text message or in a post body to interrupt a turn. Stop buttons and approval decisions use `card.action.trigger`. The bridge ignores slash commands from apps, cards and unidentified senders. Custom adapters must pass `senderType: "user"` only for verified human events and supply `commandText` from the body for posts.

Session hosts receive Feishu text as a JSON envelope with `history`, `quote`, `peer_message` and `operator_instruction`. Each message carries `sender_type`, `msg_type`, `message_id` and `parent_id`. The bridge reads supported card text nodes and ignores controls. If the platform only returns flattened text, it stays in the peer message or read-only context. Cards without structural state markers remain unclassified, regardless of their wording.

For keyless setup, provide `--app-id`, set `feishu.appId` in the user settings, or reuse the last successful keyless `up` selection. Use `--profile` to select a saved profile explicitly. When keyless authentication fails, scripts get exit 4 and a suggested profile command.

```bash
onlyloops feishu groups --app-id "$APP_ID" --query infra --limit 10 --json
onlyloops feishu up --app-id "$APP_ID" --pair --pair-scope all --setup-card "$CHAT_ID" --json
onlyloops feishu setup-card --app-id "$APP_ID" --owner "$OWNER_OPEN_ID" --chat "$CHAT_ID" --json
```

`groups` filters one page of recently active groups per call. Continue with `--cursor` while `next_cursor` is present, even when no matches appear on the current page. The total is `null` when it cannot be determined from one page. Exact names work when the first 100 groups form a complete list and the name is unique. Otherwise use a chat ID from the search results.

Setup and `/wire` cards use Feishu temporary messages visible only to the recipient. Feishu selects Chinese or English from the client language. `up` uses the paired or explicit owner. For standalone `setup-card`, supply the same owner’s app-specific open ID. Delivery errors never fall back to a group post. Sending a setup card grants no access. Start the service with all-chat pairing or an explicit `--owner ou_...` to enable owner-only confirmation. The owner can set collaborators (empty grants all group members access), mention requirements, model and sandbox. Use `/wire` to edit existing bindings. `--allow-chat` and `--allow-user` are separate filters and cannot be combined with owner setup.

To find IDs without starting a service, run `onlyloops feishu ids` with the same `--profile`. DM the code or add the bot to a group and @mention it followed by the code (requires group mention permission). The terminal shows the sender's app-specific `open_id` (`ou_...`) and that conversation's `chat_id` (`oc_...`). The app ID (`cli_...`) and bot's own open ID are separate. For unattended startup, pass both `--allow-user ou_... --allow-chat oc_...` to restrict by sender and chat. `--allow-user` alone applies across chats. `--allow-chat` alone allows everyone in that chat. Explicit flags override `chats.json` bindings.

For a missing profile, `auth` opens the native setup menu to create an app or configure an existing one. If `lark-cli` is missing, confirm installation under `~/.onlyloops/lark-cli`. OnlyLoops finds it on later runs without shell changes or sudo. Switch profiles with `onlyloops feishu profile use my-bot` and switch back with `onlyloops feishu profile use -`.

Switching from a keyless bot to a profile preserves the workspace, model, sandbox, networking and native CoT flags. Grants, setup-card targets and app-specific storage paths are never transferred. With multiple installed services, specify `--app-id` or `--profile` for status, logs, restart, stop and uninstall.

Manage the running service with `onlyloops feishu status`, `onlyloops feishu logs -f`, `onlyloops feishu restart`, and `onlyloops feishu stop`. For programmatic embedding (`FeishuSessionBridge` / `connectBot`), see the [Docs](https://onlyloops.github.io/onlyloops/docs.html).

#### Keyless self-built bots

With a trusted identity provider installed, use the public app ID to select your bot. This bypasses the saved `lark-cli` profile. `doctor` checks the bot API, `ids` listens for a pairing message without granting access, and `up` pairs and starts a user service.

```bash
onlyloops feishu doctor --app-id "$APP_ID"
onlyloops feishu ids --app-id "$APP_ID"
onlyloops feishu up --app-id "$APP_ID"
onlyloops feishu status --app-id "$APP_ID"
onlyloops feishu stop --app-id "$APP_ID"
```

Use `--app-id` in place of `--profile` for `auth`, `start`, `install` and service management too. The app ID names the service. Default chat bindings and sessions are isolated under `$ONLYLOOPS_HOME/feishu/<app-id>/` (home defaults to `~/.onlyloops`). The service saves the absolute provider path and needs access to the same authorized identity on restart.

**First-time provider installation.** In a terminal, run `onlyloops feishu up --app-id "$APP_ID"`. If the default provider is missing, paste a trusted setup link from your administrator or press Enter to skip to the profile option. Check the registry, package and destination before confirming. npm installs a stable 1.x release without lifecycle scripts. OnlyLoops runs the provider with your user permissions and reuses it on subsequent launches. Installation does not grant bot access. Complete any identity binding required by your administrator first.

Administrators can preset `ONLYLOOPS_FEISHU_PROVIDER_SOURCE=https://registry.example.org/@team/onlyloops-feishu-tsp` with the trusted host and scope. The registry must serve the package and dependencies from the same HTTPS origin without npm credentials. The package must expose a default ESM provider at `dist/index.js`. The installer links that file at `$ONLYLOOPS_HOME/feishu/provider.mjs` and retains its adjacent installation directory and lockfile. Existing paths, including broken links, are never replaced. Explicit `--bot-provider`, JSON output, noninteractive invocations, diagnostics and service startup never trigger installation.

**Manual provider setup.** Install a trusted ESM module at `~/.onlyloops/feishu/provider.mjs` or select one with `--bot-provider <file>`. It runs as the host user, so keep it outside agent-writable workspaces. Install `@larksuiteoapi/node-sdk` (tested with 1.77.0) and your identity SDK alongside the module. Its default export receives the app ID, or the profile name when using `--profile` with an explicit provider.

```js
import * as sdk from "@larksuiteoapi/node-sdk";
import { resolveBotIdentity } from "./identity.mjs";

export default async function bot(profile) {
  const { appId, clientAssertionProvider } = await resolveBotIdentity(profile);
  return { sdk, appId, clientAssertionProvider };
}
```

`resolveBotIdentity` selects a self-built app bound to the authenticated user or workload. For user federation, use the signed-in account and a matching user runtime identity. Do not configure a service identity or pass personal login tokens as bot tokens. Its provider implements the SDK's `retrieveToken(audience)` and optionally `close()`. For custom deployments supply both `domain` and `oauthBaseUrl` as trusted HTTPS origins. The SDK handles the OAuth exchange and WebSocket handshake. OnlyLoops does not save assertions or fall back to a CLI identity.

### 3. Self-Evolving Extensions & Hot Reload

Ask OnlyLoops to add a capability or write an extension under `~/.onlyloops/extensions/`, then run `/reload` to activate it live without restarting. On the Feishu host (`scripts/feishu-host/`), turn-boundary hot reload stages versioned releases and swaps modules between turns with zero disconnect and automatic rollback.

### 4. Headless Scripts & Local Daemon

```bash
# Single headless run inside OS native sandbox (Linux bwrap / macOS Seatbelt)
onlyloops -p "Inspect this repository and summarize its test setup" --sandbox workspace-write

# Daemon control plane (HTTP JSON-RPC + SSE)
onlyloops daemon --port 4180

# Inspect background Bash jobs inside a session
onlyloops jobs list
onlyloops jobs poll JOB_ID --wait 5
onlyloops jobs kill JOB_ID
```

The default runtime waits up to 60 seconds for Bash. Set the optional Bash tool argument `yield_s` per call to change that wait. It accepts nonnegative integer seconds. Zero requests immediate backgrounding. A command still running after the wait returns partial output and a job ID. Poll that job and check its exit code before dependent work.

For example, run `onlyloops jobs poll JOB_ID --wait 60` with `yield_s: 65` to allow time for CLI startup.

Automatic background jobs have no timeout: they keep running until they exit, the agent stops them with `onlyloops jobs kill`, or the session closes. Cancellation signals still apply to the process group. If automatic backgrounding is unavailable or fails (for example, if the log or job record cannot be created, or the session already has 128 automatic background jobs), the command stays in the foreground under the kernel's fallback timeout.

On graceful shutdown, ACP and daemon hosts cancel automatic background process groups and wait for their final job records, even after a model turn ends. Jobs detached by user steering keep their existing independent lifetime. Embedded hosts should await `kernel.close()` when disposing a session.

A short exit notice accompanies the next tool turn after completion. Idle sessions do not start extra model requests. The latest 32 pending notices are retained per session. Custom kernels can add `createDetachedJobsModule(foregroundMs)` to their modules. Direct `runBashProcess` calls remain synchronous by default.

---

## Architecture: Closed Microkernel

`src/core/` is **closed to modification** and strictly forbidden from importing `src/modules/` (enforced by automated architecture tests):

1. **One prompt (~200 words)** — descriptive, not procedural.
2. **One tool (`bash`)** — no multi-dozen tool schema catalog resent every turn.
3. **One editable context file (`$ONLYLOOPS_SESSION/transcript.json`)** — an escape hatch for long sessions approaching the window limit, guarded by SHA-256 verification and automatic `last_good` rollback.

Everything else lives in 15 decoupled modules under `src/modules/`:

| Area | Modules |
| :--- | :--- |
| **Model & Runtime** | `discovery-router` · `sandbox-guard` · `tree-session` · `meter-xray` · `detached-jobs` · `multimodal` |
| **Front Ends** | `protocol-acp` · `protocol-daemon` · `protocol-im` |
| **Collaboration** | `peer-exchange` · `session-mesh` |
| **Extensibility** | `mcp-bridge` · `skills` · `extensions` · `user-instructions` |

Full CLI reference, configuration files (`auth.json`, `models.json`, `mcp.json`, `trust.json`), and per-module documentation live on the [Docs page](https://onlyloops.github.io/onlyloops/docs.html).

---

## Releasing (maintainers)

1. On a branch from `main`, run `make release-prepare VERSION=0.1.2` with the intended version. Review the diff and open a PR. For a candidate such as `0.1.2-rc.1`, the download examples stay on the stable version.
2. After merge, update your checkout to the latest `main` and run `make release-check`. This previews the tag from `package.json` and checks the working tree, public GitHub origin, remote commit and tag availability.
3. Run `make release` to repeat the checks and push just that tag. Follow the [Release workflow](https://github.com/onlyloops/onlyloops/actions/workflows/release.yml) for npm publication (`latest` or `next`) and the GitHub Release.

## Acknowledgments & License

In the lineage of [FreeHand](https://github.com/microsoft/FreeHand), [pi](https://pi.dev), and Codex.

Released under the [MIT License](LICENSE).

### Unified Feishu Send & Recall (`--as bot|me`)

```bash
# Bot identity (works from any terminal via lark-cli --as bot)
onlyloops feishu send --as bot --to oc_CHAT --text "Hello" [--reply-to om_MSG] [--in-thread]
onlyloops feishu recall --as bot --message-id om_MSG

# First-time personal login (pure TS QR or --cookie-stdin, writes mode 0600)
onlyloops feishu personal-login [--region feishu|lark] [--cookie-stdin] [--out <path>]

# Opt in to native personal identity (requires --owner; zero Python/Avatar/OpenAPI --as user)
onlyloops feishu up --owner ou_OWNER --personal-credentials ~/.onlyloops/personal-send/default-credentials.json [--personal-chats-file chats-map.json]
```

When `--personal-credentials` is configured, owner Feishu sessions also intercept:
- `onlyloops feishu send --as me --to <target> --text "..." [--reply-to <nativeId>] [--in-thread] [--mention <nativeUid[:name]>]` (or `--json <<'EOF'`) — always creates an owner-only ephemeral confirmation card before sending via the native Web gateway (`cmd=5` + mandatory `cmd=8` readback) and records state in a per-profile `0600` ledger.
- `onlyloops feishu recall --as me --message-id <nativeId>` — recalls via native `DeleteMessageRequest` (`cmd=9`).
