# AGENTS.md — onlyloops

Engineering and collaboration guidelines for AI coding agents and human contributors working on `onlyloops`.

## 1. Architecture & Boundary Rules

`onlyloops` uses a **microkernel + pluggable host modules** architecture that cleanly separates the minimal model-facing loop from host-side capabilities:

- **`src/core/` (Microkernel)** — Minimal ReAct loop (`kernel.ts`), `$ONLYLOOPS_SESSION/transcript.json` SHA-256 self-edit adoption and `last_good` rollback (`transcript.ts`), ~200-word descriptive system prompt (`prompt.ts`), and typed `OnlyLoopsModule` lifecycle hooks (`types.ts`).
- **`src/modules/` (Host Modules)** — Pluggable, single-responsibility modules (authoritative list is the `src/modules/` directory):
  - `discovery-router/` — Local credential/gateway discovery, virtual models, failover.
  - `sandbox-guard/` — OS native sandbox (`bwrap` / `sandbox-exec`), env stripping, secret masking, command guardian.
  - `tree-session/` — Append-only JSONL tree sessions (`checkout`, `fork`, sibling branches).
  - `meter-xray/` — Token/cache/cost/latency metering and Context Edit X-Ray.
  - `session-mesh/` — Local session discovery, consultation, spawning, and queued wakes.
  - `mcp-bridge/` — Host-side MCP client & bridge (`stdio` + Streamable HTTP / SSE + OAuth refresh), progressive-disclosure CLI (`onlyloops mcp`), loopback/daemon RPC, and ACP `mcpServers` integration.
  - `multimodal/` — Multimodal image input helpers (PNG/JPEG/GIF/WEBP local paths, `file://`, `data:`, and HTTP/HTTPS URLs) shared by CLI `--image`, ACP `image` blocks, and Daemon HTTP endpoints.
  - `peer-exchange/` — Channel-independent multi-party messaging and reply correlation.
  - `protocol-acp/` — Standard ACP v1 NDJSON server over stdio.
  - `protocol-daemon/` — Local HTTP JSON-RPC + SSE control plane (TCP / Unix socket).
  - `protocol-im/` — Host-agnostic `ChatBridge` primitives + Feishu Schema 2.0 adapter (`lark-cli` local-pull bot channel + `PersonalTransport`-gated `sendAsMe`).
  - `user-instructions/` — User-global `~/.onlyloops/AGENTS.md` (`$ONLYLOOPS_HOME/AGENTS.md`) loader snapshotted once per session to preserve prompt cache stability.
- **`src/providers/`** — Standard HTTP/SSE model transport (`http-transport.ts`).
- **`src/index.ts` & `src/cli.ts`** — Intentional public library exports and CLI entrypoint.
- **`tests/`** — Vitest unit, integration, and architecture-guard suites.

### Non-Negotiable Core & Host Boundaries

- **Keep `src/core/` Closed to Routine Features**: Fix only verified kernel bugs or extend typed hook contracts when strictly necessary. Add new capabilities via `OnlyLoopsModule` hooks (`promptFragment`, `onSessionStart`, `onUserMessage`, `resolveTarget`, `onModelError`, `beforeBash`, `afterBash`, `afterTurn`, `onTranscriptEdit`, `onEvent`), host modules, Daemon JSON-RPC, or CLI subcommands invoked through `bash`.
- **One-Way Dependency Rule**: `src/core/` MUST NEVER import from `src/modules/`, `src/providers/`, or `src/cli.ts`.
- **Hard Quantitative Budgets** (enforced by `tests/architecture-guard.test.ts` — never relax assertions to pass a change):
  - `src/core/` runtime code (`kernel.ts`, `prompt.ts`, `transcript.ts`) < **700 lines**; total `src/core/` including `types.ts` < **900 lines**.
  - Every source file under `src/` MUST stay **<= 800 lines**. When a module file grows past ~500 lines and accumulates multiple responsibilities, split it along clean responsibility boundaries (rather than cramming logic onto unreadable single lines or shattering cohesive code into tiny fragments).
  - Base system prompt (`buildSystemPrompt`) < **220 words** and preserves `$ONLYLOOPS_SESSION/transcript.json` self-editability.
  - Model-facing tool surface (`buildBashToolSpecs`) remains a **single `bash` tool**.
- **Minimal Resident Context (Human Approval Required)**: Do not add new content to resident/always-injected model context (`buildSystemPrompt`, any `OnlyLoopsModule.promptFragment()`, or default first-turn/per-turn injected instructions) unless strictly necessary. Prefer zero-overhead on-demand discovery via CLI/files. Any proposed addition to resident context MUST first present the exact text, trigger conditions, and token footprint and obtain explicit human maintainer confirmation before merging.
- **Host-Agnostic Design**: `onlyloops` MUST NOT know about or hardcode any external orchestrator or chat host runner (for example, specific chat-bridge hosts or IDEs). Expose standard protocols (`protocol-acp`, `protocol-daemon`, `protocol-im`) and let external hosts adapt to `onlyloops`.
- **Module Extension & Loose Coupling**:
  - Place each new capability in `src/modules/<kebab-case>/` with a barrel `index.ts` explicitly re-exported from `src/index.ts`.
  - Avoid reaching into another module's internals; coordinate through `OnlyLoopsModule` hooks, `KernelEvent`, or narrow injected interfaces (e.g., `CommandGuardian`, `ApprovalGate`, `PersonalTransport`).
  - Keep protocol modules thin: translate wire contracts to/from `OnlyLoopsKernel` without duplicating loop or sandbox logic.

## 2. Dependencies & Runtime Constraints

- **Node.js `>= 22.0.0`**, native ESM (`"type": "module"`).
- **Zero runtime `dependencies`** in `package.json`. Rely on Node.js built-ins (`node:fs`, `node:http`, `node:child_process`, `node:crypto`, etc.) and native `fetch`. Do not add runtime SDKs, databases, or framework dependencies without explicit maintainer approval.
- **Package Manager**: Use `pnpm` (`pnpm-lock.yaml`). Keep `pnpm-lock.yaml` untouched unless dependencies intentionally change; never commit `package-lock.json`, `yarn.lock`, or `bun.lock`.

## 3. Code Style & TypeScript Conventions

- **Strict TypeScript**: `strict: true`, `noUncheckedIndexedAccess: true`, `target: ES2023`, `module: NodeNext`, `moduleResolution: NodeNext`.
  - Always include explicit `.js` extensions on relative ESM imports (e.g., `import { OnlyLoopsKernel } from "./core/kernel.js";`).
  - Always use the `node:` prefix for Node built-ins.
  - Use `import type` / `export type` for type-only references.
  - Avoid `any` (prefer `unknown` with type guards or discriminated unions) and avoid unsafe `!` assertions on indexed lookups.
- **Naming & Formatting**:
  - Directories and files: `kebab-case`; types/interfaces/classes: `PascalCase`; functions/variables: `camelCase`; constants: `UPPER_SNAKE_CASE`; module factories: `create<Name>Module(options?)`.
  - 2-space indentation, double quotes, semicolons, trailing commas in multiline blocks.
  - Prefer small, flat, composable modules and pure functions over deep class hierarchies or speculative abstractions. Comment *why* (invariants, wire contracts, edge cases), not *what*.
- **Bound All In-Memory State**: Caches, dedup sets, ring buffers, queues, snapshots, and rendered payloads must have explicit size or byte limits (e.g., 1,024-entry dedup cache, 28,000-byte Feishu card ceiling).
- **Preserve Upstream Errors**: Do not swallow or over-classify unfamiliar provider or subprocess errors; keep original status/stderr/cause context (with secrets redacted) and never silently fall back across providers when `--provider` is explicitly pinned.
- **No Over-Engineering**: Solve real runtime failure modes (concurrency races, replay/duplication, abort/timeout cleanup, secret redaction) with the simplest standard mechanism.

## 4. Security, Sandbox & Integration Invariants

- **Secrets & Sandbox Guardrails**:
  - Never log, print, or serialize raw API keys, OAuth tokens, cookies, or private credentials into stdout, transcripts, cards, error messages, or tests.
  - Route shell environments and tool outputs through `filterShellEnv`, `maskSecrets`, and `sanitizeProviders`.
  - Never weaken `sandbox-guard` defaults or bypass `CommandGuardian`, `ApprovalGate`, or personal-send confirmation gates.
- **Safe Subprocess & External CLI Wrappers (e.g., `lark-cli`, `bwrap`)**:
  - Pass arguments as argv arrays and large/JSON payloads via stdin (`--data -`), never shell-interpolated strings.
  - Always URL-encode dynamic path segments (`encodeURIComponent`).
  - Enforce timeouts, output budgets, and child-process cleanup on `AbortSignal` / `stop()`.
  - Use `lark-cli` strictly with `--as bot` (never `--as user`); personal-identity sending must go through an owner-injected `PersonalTransport` behind explicit confirmation and allowlist gating.
- **Interactive Approvals & Allowlists**:
  - Never mutate allowlists or persistent state before the underlying action succeeds.
  - Claim/guard single-shot actions before awaiting async transports to prevent duplicate-click replay.
  - Bind confirmations/approvals to `ownerActorId` when available; unauthorized clicks must return `false` without cancelling the pending request.
  - Always clean up timers and `AbortSignal` listeners on completion, cancellation, or error.

## 5. Testing, Verification & Documentation

- **Required Local Gate** before opening or updating any PR:

```bash
pnpm run typecheck && pnpm run build && pnpm test
```

For focused local feedback use `pnpm -s check [filter]`. Vitest rebuilds the CLI before running tests.

  (If `pnpm` is unavailable, `npm run ...` is acceptable as long as no `package-lock.json` is created or committed.)
- **Deterministic Offline Tests**: Design external process, network, and transport calls with injectable boundaries so `pnpm test` runs offline and deterministically without hitting live accounts or networks.
- **Regression Coverage**: Extend existing `tests/*.test.ts` suites or add focused test files covering behavior changes, failure/rollback paths, cancellation (`AbortSignal`), concurrency/idempotency, and security boundaries.
- **Verify Real CLI Contracts**: Whenever adding or modifying external CLI invocations (e.g., `lark-cli api`, `bwrap`) or `onlyloops` CLI subcommands, verify the exact generated arguments and stdin against the real binary using `--dry-run` or a read-only smoke check (`node dist/cli.js doctor`, `providers`, or targeted local E2E) in addition to unit tests.
- **Keep Docs in Sync**: Update `README.md` (and `AGENTS.md` when conventions evolve) in the same PR whenever CLI commands, modules, or public exports change.

## 6. Git, PR & Open-Source Hygiene

- **Language & Internationalization (`i18n`)**:
  - Write all code, comments, commit messages, PR descriptions, and documentation in clear English; `src/core/` stays strictly English-only.
  - Do NOT hardcode non-English UI copy directly inside business logic or card/bridge renderers. Centralize user-facing localized UI strings in a zero-dependency, strongly-typed locale dictionary (such as `src/modules/protocol-im/i18n.ts`) keyed against an authoritative `en` baseline so `tsc` verifies key and parameter parity across locales (`en`, `zh-CN`, etc.).
  - Resolve locale in priority order: explicit option > per-chat/session config > `ONLYLOOPS_LOCALE` / `LC_ALL` / `LC_MESSAGES` / `LANG` > default `"en"`.
  - Platform-native bilingual payloads (e.g. Feishu CoT `{ zh_cn, en_us }`) and bilingual **input/error matchers** (e.g. regexes parsing `选项：`/`Options:`, `提醒：`/`Reminder:`, or localized upstream errors) remain allowed in documented allowlisted files (enforced by `tests/architecture-guard.test.ts`).
- **Public Repo Hygiene**: Never commit internal company names, private chat/user IDs, internal hostnames/IPs, corporate emails, machine-specific absolute paths, private protocols, or private discussion quotes.
- **Branching & Targeting**: Always fetch and branch from the latest `origin/main`; never push directly to `main`; rebase cleanly before requesting review. Verify git author identity before committing, and never open PRs against third-party upstream repositories without explicit approval.
- **Commits & PR Titles**: Use Conventional Commits (`feat(scope): ...`, `fix(scope): ...`, `refactor(scope): ...`, `test(scope): ...`, `docs(scope): ...`).
- **PR Descriptions**: State *what* changed, *why*, and any behavioral or compatibility impact concisely. Keep raw command logs out of the PR body; report verification results concisely in review summaries or comments.

### Shared test fixtures

- Use `workspace(true)` for symlinked cwd and TMPDIR, `nodePty` for Linux terminal tests (util-linux `script` and procfs), and `fakeFeishu()` for offline message, callback and group tests. Call `servicePair(platform).protectOther()` after staging the second instance.
- Global teardown checks direct children, referenced timers and increases in active Node resource counts. Overlapping tests share a worker baseline. Close resources in the test or `afterEach` before the guard runs.
- Metadata checks cover real settings, models, auth, chats, host release links and OnlyLoops service files. Register additional files with `protect(path)` before exercising the operation. Use sandbox paths for all writes. These checks cannot attribute concurrent external writes or detect every transient write, detached descendant or unreferenced handle.
