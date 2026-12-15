# RFC · OnlyLoops CLI for agents and people

**Draft for discussion.** Baseline `50b3ac7` includes #15. The [survey](cli-survey.md) characterizes the CLI built from that commit. Every `onlyloops api` example below is proposed. Do not run proposed writes against an older binary.

**Decision requested.** Review the validation boundary, the distinction between observation and planning, and recovery after an interrupted Feishu setup. Gates 0–2 define the first delivery. Later journeys are illustrative and may change after the first acceptance run.

## The product test

Give a fresh agent a goal, a workspace and an installed binary. It should discover what is possible, explain the exact blocker, perform only authorized work, and verify the outcome. Interrupt it after any step. A new process should be able to establish what happened without the previous transcript, screen scraping, or repeating an uncertain external action.

A person gets the same operations through keyboard choices, previews and contextual explanations. For example, checking Codex and Agent Plan in `init` produces two independent actions with two outcomes. A failure of the second leaves the successful first action visible. Retrying offers just the incomplete work.

## What breaks today

The [37-case offline survey](cli-survey.md) used one empty home per command and a synthetic provider for selected cases. These are observations, not 37 distinct bugs. The survey is deliberately bounded to CLI behavior. It does not test production OAuth, service installation, external messages or billing.

| Observation | Consequence | First fix |
|---|---|---|
| `models init --dry-run --json` writes `models.json`. `trust allow --dry-run --json` writes `trust.json`. | A caller can change persistent state while requesting a preview. | Refuse unsupported flags before dispatch. Implement genuine offline previews only where advertised. |
| `provdiers --json` fails for missing credentials in an empty home. With a provider it creates a session and exits 0. `run hello --model --json` makes one fixture request despite a missing model value. The typo alone made zero requests. | A typo can become a successful, potentially billable invocation. | Validate the complete command first. Enter the REPL only on an explicit interactive route. |
| `version` works. `version --json` and `help` reach onboarding. `run --json` reports different input errors depending on provider availability. | Discovery and syntax validation depend on unrelated state. | Route meta commands and argument errors before loading the runtime. |
| `login --json` prints a picker and fails on EOF. `init --json` prints prose even on success. Feishu and upgrade reject `--json`. | Agents can wait for input or lose the result. | Guarantee a machine channel, including on a PTY and on every error path. |
| `sessions --json` reads saved history. `session list --json` requires a daemon. Jobs need a session directory. | Similar names hide different resources and prerequisites. | Describe storage, scope, live dependencies and accepted IDs. |
| `run --json` emits event lines ending in `turn_end` in the fixture. The kernel also returns a separate run stop reason. | A caller cannot infer run completion from the last model turn. | Emit a terminal run result and distinguish incomplete output. |

The code also shows that job polling advances a shared cursor by default, the daemon emits connection material at startup, and Feishu setup can begin before provider readiness is checked. Treat these as design constraints. Preserve intentional legacy protocols during migration.

## Working with the current build

Until a strict machine interface exists, use these explicit operations on `50b3ac7`. Keep separate decoders for the single-document and event-stream results. Check the exit code before consuming output and set a host-side deadline. Use a temporary home and workspace for any experiment with state changes. Never treat an undocumented flag as a safety guarantee.

| Goal | Existing command | Limitation |
|---|---|---|
| Identify build and available commands | `onlyloops --version`, `onlyloops --help` | Plain text. The version alone may identify multiple commits. |
| Inspect setup | `onlyloops doctor`, `onlyloops providers --json`, `onlyloops login --list --json` | JSON document per invocation. Presence does not establish live access. |
| Check model configuration | `onlyloops models list --json`, `onlyloops models validate --json` | Inspect `exists`, `valid` and diagnostics independently. |
| Run once without saving defaults | `onlyloops run --provider <id> --model <id> --prompt <text> --json` | Consumes model capacity. Read NDJSON and preserve stderr separately. The exit code alone does not prove completion. |
| Read background output again | `onlyloops jobs poll <id> --session-dir <dir> --offset 0 --no-advance --json` | Store the returned next offset on the caller side. |
| Check bot access | `onlyloops feishu doctor --profile <name>` | External probe. Text output. Native setup remains a separate human step. |

## One implementation, two entry points

| Audience | Entry point | Behavior |
|---|---|---|
| Human | `onlyloops`, `init`, `login`, existing subcommands | Guide only on a terminal. Resolve missing choices with a picker. Show exact targets and changed values before broad changes. |
| Automation | `onlyloops api <command path> [flags]` | Always noninteractive, even on a PTY. One versioned JSON result by default. Explicit opt-in to streaming. |
| Existing integrations | `run --json`, ACP, daemon, IM adapters | Preserve existing framing, startup and downstream compatibility. Share typed operations incrementally. |

`api` is a mode selected **before** the legacy parser. A dedicated first token makes the new contract distinguishable from combinations of flags older releases may ignore. Both renderers use one registry and the same action handlers. Do not ship two sets of business rules or a new server. A new installation advertises `api` in `--help`. Hosts must verify support with that read-only check and a valid `api describe` response before sending any new commands. Unsupported versions stop with an upgrade hint. Never retry a write by removing an unrecognized option.

## Gate 0 · Validate every entry point before any effect

The first change ships independently of `api`. In `src/cli.ts`, both `feishu` and `upgrade` currently dispatch before `parseArgs`. In `src/cli-args.ts` a missing option value can become `true`. Move path resolution and validation ahead of **all** handlers, including those with their own parsers. Keep module-specific grammar in the module. Validate the full invocation against its declared options, positional arity, types, enums, conflicts, duplicate policy, input channels and supported output modes. Reject an invalid invocation before reading settings, resolving credentials, probing providers, checking updates or initializing a session.

| Input family | Required outcome |
|---|---|
| `help`, `--help`, `version`, `--version`, `version --json` | Exit 0 offline in an empty home. The new JSON version form returns a version document. No provider or daemon required. |
| `provdiers --json`, `providers --typo`, `run hello --model --json`, `run --json` | Exit 2 for the same argument error with or without providers. Suggest corrections without executing them. |
| `feishu up --profile`, `upgrade --check --yes`, `models init --dry-run`, `trust allow --dry-run` | Exit 2 for missing, conflicting or unsupported options. A command may accept `--dry-run` only after it implements and advertises an offline preview. |
| `login --json` without a provider or input method | Exit 2 with missing fields. Never display a picker or wait for input. |
| Valid `run <text>` or `-p <text>` without a provider | Syntax succeeds. Report a provider prerequisite failure at the next stage. |

Invalid input and unsupported previews must produce **zero writes, zero child processes and zero model or network calls**. An advertised preview may read local state but must meet the same effect budget, including no receipts, caches, token refreshes, installs or telemetry. Unknown paths never enter the REPL. Use bare `onlyloops` on a terminal for interactive use and `run` or `-p` for prompts. Handle named extension commands only through their documented dispatch path. Reject unknown options even if a recognized option is present. Follow the same rules with stdin closed and under a PTY.

## Gate 1 · Separate observation, planning and execution

```sh
onlyloops api describe
onlyloops api describe feishu up
onlyloops api status --goal feishu.up --profile dev --cwd /work/app
onlyloops api plan --goal feishu.up --profile dev --cwd /work/app
```

**Describe.** Read the static built-in index without runtime initialization. Return CLI and protocol versions, implemented operations and short summaries. `describe <path>` adds closed input schemas, output schemas, errors, effects, scopes, prerequisites, replay policy, deadlines and preview support. Use JSON Schema 2020-12 and generate help from the same definitions. An extension or external server cannot supply an operation name that the host treats as implicitly authorized.

**Status.** Report evidence only. Every check includes its source and observation time. `missing` requires evidence of absence. `unknown` covers unavailable, stale or skipped checks. A saved profile is `configured` until an explicit probe verifies access. `ready` is true only when all required checks for the requested goal are verified. A failed probe is a reported check result. If the query itself cannot run, return an error instead of fabricating checks. Static inspection never launches configured programs or asks for secrets.

```json
{
  "v": 1, "op": "status", "status": "ok",
  "data": {
    "goal": "feishu.up", "profile": "dev", "cwd": "/work/app", "ready": false,
    "observedAt": "2026-01-01T12:00:00Z",
    "checks": [
      {"id":"provider", "state":"configured", "source":"environment"},
      {"id":"larkCli", "state":"missing", "source":"path_and_local_prefix"},
      {"id":"bot", "state":"unknown", "source":"skipped", "reason":"CLI_MISSING"},
      {"id":"audience", "state":"missing", "source":"goal_input"}
    ]
  }
}
```

**Plan.** Compute a dependency graph from the same observations and requested target. This is a read-only calculation. No step runs and no operation record is created. Each step has a stable ID, operation, effect, explicit target and scope, dependencies and missing inputs. `input_required` takes precedence over `blocked` when both apply. `executable` means prerequisites are satisfied under the stated authority. A missing permission produces `input_required` with the decision needed. `satisfied` means checked evidence already meets the goal. An unknown prerequisite requires a probe, never a speculative installation or app creation.

The example assumes the host already permits a user-local installation, npm is present, and the caller omitted the audience. `bot` is a probe. It can lead to a human handoff only during an explicit execution request.

```json
{
  "v":1, "op":"plan", "status":"ok",
  "data":{
    "goal":"feishu.up", "ready":false, "revision":"r17",
    "steps":[
      {"id":"install", "op":"feishu.install", "effect":"install", "state":"executable",
       "profile":"dev", "cwd":"/work/app", "scope":"user", "dependsOn":[], "missing":[]},
      {"id":"bot", "op":"feishu.doctor", "effect":"probe", "state":"blocked",
       "profile":"dev", "cwd":"/work/app", "scope":"profile", "dependsOn":["install"], "missing":[]},
      {"id":"start", "op":"feishu.up", "effect":"service", "state":"input_required",
       "profile":"dev", "cwd":"/work/app", "scope":"profile", "dependsOn":["bot"], "missing":["allowUserOrChat"]}
    ]
  }
}
```

**Execute.** The caller supplies missing inputs and requests a new plan. Supply a revision on writes, revalidate target, authority and prerequisites immediately before each effect, and replan when a dependency changes. Treat remote output as data. Never execute free-form shell suggestions. The host decides which steps it may invoke. `feishu.up` does not implicitly install software, create an app, grant trust or widen an audience.

## Wire compatibility and outcomes

| Interface | Commitment |
|---|---|
| Existing `run --json` | Keep the current newline-delimited KernelEvent stream. Do not append a new result type or wrap the stream. A `turn_end` event describes one turn. |
| Existing documented JSON commands | Preserve successful object vs array shapes. Retain documented validation diagnostics. Do not silently reinterpret unsupported `--json` or `--dry-run`. Reject invalid syntax with exit 2. |
| ACP, daemon, `--im-json`, `--feishu-json` | Preserve framing, startup handshakes and adapter-specific payloads. Never inject CLI notices into protocol streams. |
| `api` default | One UTF-8 JSON document on stdout on success or failure, even for validation errors on a PTY. Optional redacted diagnostics on stderr. No banners, ANSI, update hints or raw child output. |
| `api … --stream` where advertised | NDJSON records with monotonic `seq` and a common `operationId`. Exactly one final `result` containing the same envelope as the nonstreaming form. Nothing follows it. |

`v`, `op` and `status` are required. Optional fields are `data`, `error`, `changes` and `operationId`. Error codes and field names are stable. Messages may vary. Ignore unknown output fields within a major protocol version. Negotiate incompatible changes. Never return tokens, credential material or private reasoning. Permit one stdin consumer per invocation. A JSON input object cannot share stdin with a secret or prompt. Reject unknown fields before dispatch. Bound list results to 25 by default and return an opaque continuation cursor. Use explicit limits and truncation markers for large payloads. Bound local checks to 5 seconds and external probes to 30 seconds by default. Long operations declare their own deadlines.

| Exit | `status` | Caller behavior |
|---:|---|---|
| 0 | `ok` | Operation completed. Check `data.ready` for readiness queries. |
| 2 | `error` | Invalid input or unsupported operation. Correct using `field`, `allowed` and `describe`. |
| 3 | `action_required` | Obtain an explicit human decision or external authorization. No prompt on stdin. |
| 4 | `error` | Missing prerequisite or configuration conflict. Refresh state and replan. |
| 5 | `error` | Transient dependency failure. Respect retry policy and deadline. |
| 6 | `partial` | Some effects completed, work is incomplete or outcome is uncertain. Inspect individual results. |
| 1 / 130 | `error` / `cancelled` | Unexpected failure or acknowledged interruption. A hard kill may produce no result. |

`status:ok` describes the query itself. `data.ready:false` means the goal still needs work. The same distinction holds for `operations get` and its nested `data.state`. A caught error, cancellation, timeout or handoff must still terminate a live stream with one result. For `api run`, distinguish run completion, model truncation, `max_turns`, cancellation and failure. A hard kill, invalid frame or disconnect before the terminal record leaves the outcome **unknown**. Do not infer success from the process exit, last turn or last byte. Query durable operations when available. Do not resubmit an unrecorded model request automatically.

## Gate 2 · First acceptance journey

**Goal.** From a clean home, run profile `dev` in `/work/app` for exactly `user_A`. These are synthetic identifiers. The test host supplies an authorized fixture provider through the environment, a user service manager, a local package fixture and an explicit installation grant. No cloud accounts, global npm changes, real messages or paid inference. Repeat with the provider absent to verify that it is a reported blocker. Start with no OnlyLoops state, CLI dependency, bot profile or service. A separate preservation run seeds unrelated defaults and profiles.

1. Discover commands through `describe`. Query status and plan with `--goal feishu.up --profile dev --cwd /work/app --allow-user user_A`. Retain this target across processes. A negative test omits the user and must not start a service.
2. Preview `feishu install --scope user --dry-run` and `feishu up --dry-run` with target flags. Show the local path, service identity, audience diff, unresolved dependencies and planned checks. An incomplete offline preview cannot assert live readiness. Apply the authorized install, verify rediscovery in a fresh process and obtain a fresh revision.
3. Probe the exact profile with `feishu doctor`. Unknown or unreadable configuration must stop before registration. If a missing profile is confirmed, request `feishu auth` for that target. For the first journey, the host stores the goal and a caller-selected idempotency key before invoking a mutating step. The CLI stores the goal with the resulting receipt. Authorization can outlive the process.
4. Verify the resulting bot identity. Replan for the original profile, workspace and audience. On explicit approval apply `feishu up` with those same inputs, a fresh revision and its own idempotency key. Read the effective service configuration and runtime state. Success requires the intended bot identity, matching workspace, running service, both event streams ready, exact user allowlist and no alternate chat or wiring rule that grants other users access.
5. Test the actual admission function with two synthetic actors. `user_A` is admitted and `user_B` is refused in the same chat. Verify persisted service state again after restarting the client. Report unobserved live message delivery separately. No implicit outbound test message.

### Human handoff and restart

A handoff includes a human-readable action, a trusted local command expressed as argv, a completion check, a deadline and a repeatable query. Only the person can complete the native flow. A handoff must not automatically create a new app. A protocol ID is a reference, never permission to proceed.

```json
{
  "v":1, "op":"feishu.auth", "status":"action_required", "operationId":"op_42",
  "error":{"code":"AUTH.USER_REQUIRED", "retry":"after_user"},
  "data":{
    "goal":{"op":"feishu.up", "profile":"dev", "cwd":"/work/app", "scope":"profile", "allowUser":["user_A"]},
    "humanAction":{"kind":"native_terminal", "instruction":"On this host, open the setup menu, select the intended app and complete authorization for dev.",
      "argv":["onlyloops","feishu","auth","--profile","dev"]},
    "completion":{"op":"feishu.doctor", "profile":"dev", "requires":["profile_configured","bot_identity_verified"]},
    "expiresAt":"2026-01-01T12:15:00Z",
    "query":{"op":"operations.get", "id":"op_42"}
  }
}
```

```sh
onlyloops api operations get op_42
onlyloops api operations resume op_42
onlyloops api operations cancel op_42
```

- `get` is repeatable and reads the receipt only. Report `waiting_for_user`, `running`, `unknown`, `completed`, `failed`, `denied`, `expired` or `cancelled`, the original goal, completed steps, evidence, pending checks and expiry. Return the recorded goal even when the caller has changed directories or selected another profile.
- `resume` revalidates caller authority and rechecks the exact saved target. For `op_42` it probes the authorized profile. If still missing, return the same handoff within its lifetime. If verified, complete **only the authorization step** and return the goal for replanning. Service start always requires its own explicit request. A changed bot identity requires a fresh decision.
- `cancel` prevents further pending steps and is idempotent. It does not uninstall software, revoke an account or undo completed effects. Explicit denial and expiry close the handoff. An abandoned native flow with no observable outcome stays pending until cancellation or expiry. Never infer denial from a missing callback alone.

### Lost responses and reconciliation

Persist a bounded, private, versioned receipt before dispatch, with the caller, normalized intent, target, operation ID, key, progress and timestamps. Exclude secrets and raw child output. Bind receipts to the same user or authorized host identity. Serialize changes for the same service across clients. `operations get --key <key>` supports recovery if the process lost even the initial ID. A repeated key with a different target or audience returns `OPERATION.CONFLICT`. Reconcile a known key **before** treating an earlier revision as stale. A new operation still requires a fresh state check.

For a lost `up` response, first look up the receipt and inspect the actual service under the saved profile. Compare bot identity, workspace and effective audience, not just PID. If it matches and is ready, persist and return the existing success. If starting, poll to a bounded deadline without starting again. A mismatched service is a conflict. If the result is inconclusive, return `partial` with `outcome:unknown` and a check operation. Reissue only after establishing absence and excluding an in-flight start under the same lock. A missing or expired receipt by itself proves nothing about the service. Do not promise exactly-once delivery for remote effects.

### Required fault-injection cases

| Case | Observable pass condition |
|---|---|
| Clean home | The agent uses CLI metadata alone. Only the native authorization requires a human. One install, one start, exact effective audience and both admission assertions pass. |
| Missing provider or missing audience | Report all known blockers in one inspection. No service start, trust grant or broader allowlist. |
| Missing or unreadable profile | Confirmed absence permits a handoff. An unreadable profile remains unknown and cannot trigger creation. |
| Denial, expiry or cancellation | No service start. A repeated resume cannot bypass a terminal decision. |
| Kill the client after authorization | A fresh process with a different cwd and active profile recovers the original goal by ID, verifies `dev` and performs no second registration. |
| Lose the start reply before the ID arrives | Recover by key, inspect the same service and return its result. Count exactly one start across retries. |
| Service is still starting, conflicting or unobservable | Wait, report conflict or report an unknown outcome respectively. No duplicate starts. |
| Repeat the goal or race two clients | One matching service, one start, no duplicate external effects. A different audience under the same key conflicts. |
| Preserve unrelated state | Compare user and project settings, unrelated profiles and services before and after every case. Only the approved installation, target profile, service and bounded receipts may change. |
| Query and stream boundaries | Exit 0 with `ready:false` is a blocked goal. Check one terminal result for normal and caught-error streams. Truncate before it and observe reconciliation, never automatic resubmission. |

## Subsequent journeys

### 1. A clean machine can reach its first answer

```sh
onlyloops api status --goal run
onlyloops api login --provider openai --method api-key --key-stdin
onlyloops api models resolve --provider openai --model example --cwd /work/app
onlyloops api run --provider openai --model example --prompt 'Summarize this workspace'
```

These are separate example invocations. The host supplies the key on stdin only for the second command. If an environment-based provider is ready, skip persistence entirely. Report the source and account approval required for local Codex reuse. Keep discovery read-only. An Agent Plan gateway check uses an explicit probe. Show catalog origin and freshness. A static catalog cannot establish access or invalidate an unlisted ID. Any paid test request is an explicit operation. Smoke checks are opt-in when they can incur cost.

### 2. Change one default without surprising other projects

```sh
onlyloops api config explain --cwd /work/app
onlyloops api config set --scope project --cwd /work/app --provider agent-plan --model agent-plan/kept --dry-run
onlyloops api config set --scope project --cwd /work/app --provider agent-plan --model agent-plan/kept --if-revision r17
onlyloops api models resolve --cwd /work/app
```

Resolve each field separately across CLI, project, user and automatic routing. Report the effective value, source file, winning key, legacy aliases, shadowed values and warnings. Show whether a user-level change actually affects the current project. `models resolve` uses the same router as the next run, reports the requested and selected target, and performs no inference. Call-scoped flags need no file mutation.

An offline preview returns a redacted diff, touched paths, dependencies, expected effective values and a revision of relevant local state. It performs no writes, subprocesses or network calls. Apply rechecks the revision under a write lock and uses atomic file replacement. On concurrent changes return `CONFIG.CONFLICT` and preserve both edits. A second identical request returns `changed:false`. For `scope=both`, require an explicit choice, validate both targets first and return per-file outcomes. A failure after one replacement is `partial`. Never claim cross-file atomicity or silently overwrite a subsequent edit on rollback.

### 3. Recover from interrupted work

Expose saved history and live daemon sessions separately through `sessions list --source saved|live`. Resolve job scope by session ID and report which directory was used. Read job output with caller-provided offsets and `nextOffset`, without advancing a shared cursor. Keep poll, wait, cancel and fetch-result separate. Bound every wait. For side effects such as session spawn, peer send and service changes, accept an idempotency key tied to actor, operation and normalized arguments. Persist a bounded receipt before dispatch. A repeated key with different arguments conflicts. After a crash or ambiguous remote response, reconcile with the destination or return `partial` with `outcome:unknown`. Local receipts alone cannot guarantee exactly-once remote execution.

### 4. Discover tools and operate within a host

`describe` distinguishes static built-ins, project extensions, MCP tools, peers and daemon-only capabilities. Report `requires` such as a live daemon, a session directory, explicit project trust or a connected MCP server. Listing local configuration must not launch a configured executable. Active discovery is separate. Reuse MCP tool schemas and existing ACP/daemon transports. Preserve the authority of the caller, tool approvals and user identity boundaries. Require explicit operation intent for trust changes, upgrades, sending messages, terminating jobs and exposing a service. A machine-mode flag grants no permission.

## Implementation order and acceptance gates

| Slice | Code and behavior | Release gate |
|---|---|---|
| 0 · Stop accidental effects | `src/cli-args.ts`, `src/cli.ts`, module parsers. Reject unknown flags and commands, missing values and conflicting output modes. Route help/version early. Explicit prompt input stays available through `run` and `-p`. Reject unsupported previews on every mutator. | Repeat the characterization cases. No typo, help, invalid input or rejected preview creates files, starts a session, calls providers or changes trust. Confirm existing supported positional forms and extension dispatch before tightening parsing. |
| 1 · Define a small contract | Implement the registry, `api describe`, `status`, `plan`, strict output writer and scoped receipts for the Feishu journey. | In a blank home, distinguish unknowns, missing inputs and executable actions without any mutation. |
| 2 · Ship one complete journey | Integrate installation, native authorization handoff, explicit service reconciliation and exact audience verification using the existing Feishu handlers. | Pass every Gate 2 case before expanding the protocol to more modules. |
| 3 · Configure and run | Extract setup actions from `onboarding.ts`, `init-providers.ts`, discovery-router and settings. Add explicit login methods, scope-aware preview/apply and `api run` results. | Test clean first run, partial sign-in, stale project overrides, failed second write, max turns and actual routing with a local fixture. |
| 4 · Long-running and external work | Jobs, session mesh, peer exchange, MCP, extensions, trust and upgrades. Add effect classifications, cursors, bounded receipts and reconciliation only where supported. | Two readers do not interfere. A timeout after an external action never triggers an unverified duplicate. Existing ACP, daemon and IM framing remains unchanged. |

Land legacy validation first. Use the Feishu journey to validate the protocol before generalizing it. Each migrated operation owns a small definition alongside its module with path, inputs, effects, scopes, prerequisites, offline preview policy, handler and verification. The runtime passes explicit context and cancellation into handlers. Only adapters touch readline and output streams. Keep the microkernel, resident model prompt and tool surface unchanged. Add no runtime dependencies.

For each operation run a shared contract suite with empty and configured homes, pipe and PTY input, invalid arguments, timeout, cancellation and repeated invocation. Assert stdout framing and exit code together, compare side effects against the declaration, inject canary values to check redaction, and verify successful changes from a fresh process. CI should reject a newly exposed operation without a schema, effect declaration, failure fixture and documented recovery path. Track completion of the five journeys, unexpected prompts, unintended writes, duplicate effects and manual interventions. Count required consent separately from avoidable workarounds.
