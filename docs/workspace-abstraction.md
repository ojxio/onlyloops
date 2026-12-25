# RFC · Workspace Abstraction and Feishu Drive Backend

**Draft for discussion (includes Amendment 1).** Baseline: `d48b9c3` (`origin/main`), stacked on #22 (`a628b46`). CLI behavior documented below was verified directly against the installed `lark-cli` binary. **Current status:** Gate 0 exists as open PR #23 (`b27cfba`, not yet merged); live Feishu Drive wiring, `ws init`, pinned remote-instruction opt-in, and sync exclusion filters described in Amendment 1 (Section 12) are **proposed** and not implemented yet.

**Decision requested (Round 1 — two questions).**
1. Should OnlyLoops keep a real local `execCwd` and model remote collaboration state (starting with Feishu Drive) as a separate optional `WorkspaceBinding`—and does this justify a thin host abstraction over calling `lark-cli` directly?
2. For v1, who may read/write which Drive objects (scope and sandbox proxy; default identity is decided as `--as bot`, human identity gated via `sendAsMe`), and which concurrent-edit or destructive operations must halt and ask the user?

All five implementation-detail questions from Section 11 are decided (2026-12-25). Amendment 1 (Section 12) defines explicit workspace initialization, pinned remote `AGENTS.md` opt-in vs. staging, bidirectional sync boundaries, machine-swap recovery, and reconciled contradictions from `a628b46`.

## 1. Motivation and Product Test

**End-to-end scenario.** A Feishu group binds a shared Drive folder containing a product spec (`docx`), a rollout ledger (`sheet`), and a task board (`base`). An operator asks the agent—running under `workspace-write` + `--no-net`—to read the requirements from the Cloud Doc, check open rows in the Sheet ledger, draft a review summary back to a Markdown file in the folder, and update the assigned row in Bitable so a teammate or another agent can pick up the next step. Every read and write stays pinned to that bound folder and allowlisted tokens, with no silent overwrites and no unrestricted cloud-drive access.

Today, an OnlyLoops session treats a single local POSIX directory (`cwd`) as both its process execution directory and its collaborative workspace. For chat-native and team workflows—especially Feishu groups—artifacts often live in Feishu Drive instead of a local checkout:

- **Files & documents** (Drive files, Markdown files, Cloud Docs) act as specifications, notes, reports, and drafts.
- **Spreadsheets** (Sheets) act as lightweight structured tables, configs, and ledgers.
- **Multidimensional tables** (Base / Bitable) act as a shared blackboard for multi-agent and human-agent coordination (tasks, owners, status, artifact links, and change history).

**The product test.** Bind a Feishu group (or CLI session) to a scoped Drive folder (plus optional Sheet and Base tokens). Give a fresh agent a task while running inside `workspace-write` + `--no-net`. Without enlarging `src/core/`, adding a second model tool, or bloating resident prompts, the agent should be able to:

1. Discover the workspace capabilities and bound scope on demand.
2. Read and update scoped documents/files with explicit conflict detection (never silent overwrite).
3. Query and append/update structured rows in bound Sheets and Base tables with honest concurrency semantics.
4. Refuse out-of-scope tokens, destructive actions without approval, and remote-injected instructions/extensions.
5. Recover cleanly after a crash or network failure via `status` reconciliation without duplicating remote entries.

## 2. Why Not Replace `cwd`?

Replacing `cwd` directly with a remote URI (e.g. `feishu-drive://...`) would cut across core invariants and multiple host modules that legitimately require a real POSIX path:

| Area | Existing dependency on local POSIX `cwd` | File |
|---|---|---|
| Microkernel & shell | `path.resolve(options.cwd)`, `buildBashToolSpecs({ workdir })`, `spawn(..., { cwd: req.cwd })` | `src/core/kernel.ts` (lines 40, 99, 231, 376) |
| Core contracts | `KernelContext.cwd`, `BashRunRequest.cwd`, `session_start.cwd` | `src/core/types.ts` (lines 122, 153, 160) |
| OS sandbox | `realOrResolve(options.cwd)`; `workspace-write` restricts writes to `ctx.cwd` and `ctx.sessionDir` | `src/modules/sandbox-guard/sandbox.ts` (line 47), `index.ts` (line 34) |
| Project instructions & skills | Hierarchical `AGENTS.md` / `.onlyloops/APPEND_SYSTEM.md`, `<cwd>/.onlyloops/skills`, `<cwd>/.onlyloops/prompts` | `src/modules/user-instructions/index.ts` (line 109), `src/modules/skills/index.ts` (lines 302, 530) |
| Project extensions & trust | `<cwd>/.onlyloops/extensions` and project `settings.json` gated by `trust.json` | `src/runtime.ts` (lines 224–259) |
| Host protocols | `resolveScopedSpawnCwd` requires an existing directory; ACP `requireAbsoluteDir` checks exact `cwd` match on resume | `src/modules/protocol-daemon/index.ts` (lines 381, 425), `src/modules/protocol-acp/index.ts` (lines 181, 219) |
| Feishu bindings | `ChatBinding.cwd: string`; `ChatBindingStore.load()` skips entries without string `cwd` | `src/modules/protocol-im/feishu-wiring.ts` (lines 10, 155) |
| Session browser | Filters recorded `cwd` via `directoryKey(s.cwd)` | `src/cli-sessions.ts` (lines 45–47) |

### Alternatives Considered and Trade-offs

| Option | Pros | Why not recommended |
|---|---|---|
| **Call `lark-cli` directly from `bash` (status quo)** | Zero new code; full upstream CLI surface. | Fails under `workspace-write` + `--no-net`; requires exposing broad `lark-cli` credentials inside the sandbox; zero folder/token scope enforcement; each session reinvents duplicate-name, `revision_id`, `allow-overwrite`, and `upload_all` capability handling; easy to accidentally overwrite concurrent edits or treat remote docs as trusted files. |
| **Replace `cwd` with a remote URI** | Single conceptual field. | Breaks `spawn`, OS sandboxing, hierarchical `AGENTS.md`/skills/extensions, ACP/Daemon path checks, and existing `chats.json` bindings (table above). |
| **FUSE / WebDAV filesystem mount** | Standard POSIX tools appear to work on Drive paths. | High OS/runtime dependency and failure modes; poor fit for structured objects (`sheets`, `base`); hides Drive-specific realities (duplicate names, `type=file` vs. online docs, missing POSIX atomicity/locks). |
| **Two-axis `execCwd` + `WorkspaceBinding` + `runBuiltin` proxy (recommended)** | Keeps `src/core/` closed, single `bash` tool, and zero resident prompt delta; isolates sandboxed credentials; enforces token scope and conflict rules in one reusable host module; keeps `sheets` and `base` structured. | Adds a thin host module (`src/modules/workspace/`) and intentionally exposes a narrower, safer subset than raw `lark-cli`. |

## 3. Core Design: Two-Axis Workspace Model

Separate execution location from logical collaboration state:

1. **`execCwd` (unchanged `cwd`)**: Always a real local POSIX directory. For `local` workspaces it is the repo/project directory itself. For `feishu-drive` workspaces it is a managed local staging/cache directory (e.g. `$ONLYLOOPS_HOME/workspaces/<bindingId>/staging`) where `bash`, OS sandboxing, and temporary tools execute normally.
2. **`workspace` (new optional logical binding)**: A typed host-level binding (`WorkspaceBinding`) describing where durable artifacts live and which resources are in scope.

### Architectural Invariants (Non-Negotiable)

- **Closed `src/core/`**: Zero changes to `src/core/kernel.ts`, `src/core/prompt.ts`, `src/core/transcript.ts`, or `src/core/types.ts`. Budgets in `tests/architecture-guard.test.ts` remain untouched.
- **Single `bash` tool**: All workspace operations are invoked through the existing `bash` tool via a CLI / intercepted host command.
- **Minimal resident prompt (discovery loop closed explicitly)**: Do not add workspace documentation to `buildSystemPrompt` or any default `promptFragment()` for `local` workspaces (0 bytes added). For non-`local` (`feishu-drive`) bindings, surface discovery via `extraEnv` (`ONLYLOOPS_WORKSPACE_URI`, `ONLYLOOPS_WORKSPACE_COMMAND=onlyloops ws`, matching `ONLYLOOPS_FEISHU_HISTORY_COMMAND` in `src/feishu-cli.ts:472`). Optionally—**only with explicit human maintainer approval per `AGENTS.md`**—add a single factual conditional `promptFragment()` line (modeled on `sandbox-guard` line 34, e.g. `Workspace: feishu-drive://folder/<token> (run onlyloops ws inspect --json).`) so a fresh session immediately knows to inspect its bound Drive workspace.
- **Host-agnostic abstraction**: `src/modules/workspace/` defines generic provider contracts. Feishu Drive is one backend adapter, not hardcoded into the workspace core or unrelated modules.
- **Structured bindings over regex parsing**: Bindings are stored as validated JSON objects (`WorkspaceBinding`), never inferred by ad-hoc regexes over chat text or URLs.

## 4. Proposed Module Layout (`src/modules/workspace/`)

Keep v1 intentionally lean—with a single remote backend (`feishu-drive`), `WorkspaceProvider` and `WorkspaceRegistry` stay the thinnest contract required rather than a speculative multi-cloud plugin framework. Each file stays well under the 800-line ceiling enforced by `tests/architecture-guard.test.ts`:

```text
src/modules/workspace/
  types.ts              # WorkspaceBinding, capabilities, result envelopes, error codes
  registry.ts           # Provider registry, root-identity bindingId hash (`{kind, folderToken, profile, identity}`), config validation
  manifest.ts           # Local atomic staging manifest (.onlyloops-ws/manifest.json)
  local.ts              # Default provider wrapping local POSIX paths
  cli.ts                # `onlyloops ws ...` progressive-disclosure CLI
  module.ts             # OnlyLoopsModule (`beforeBash` + `runBuiltin` scoped host proxy)
  providers/
    feishu-drive/
      adapter.ts        # Maps WorkspaceProvider ops to scoped lark-cli invocations
      scope.ts          # Token allowlist & folder-ancestry verification
      conflict.ts       # Version/hash checks and structured CONFLICT responses
      index.ts          # Provider export
```

### Key Contracts (Illustrative)

```ts
export type WorkspaceKind = "local" | "feishu-drive";

export interface LocalWorkspaceBinding {
  kind: "local";
  rootPath: string;
}

export interface FeishuDriveWorkspaceBinding {
  kind: "feishu-drive";
  /** Canonical root folder token; all Drive file/doc ops must resolve under this folder. */
  folderToken: string;
  /** Optional explicit allowlist of spreadsheet tokens reachable through `ws sheet`. */
  sheetTokens?: string[];
  /** Optional explicit allowlist of base (bitable) tokens reachable through `ws board`. */
  baseTokens?: string[];
  /** Pinned lark-cli profile name. Default and v1 workspace identity is always "bot"; any human-identity action must go through a sendAsMe-style owner gate. */
  profile: string;
  identity: "bot";
  /** Explicit opt-ins; default false. */
  allowDelete?: boolean;
  allowExternalLinks?: boolean;
}

export type WorkspaceBinding = LocalWorkspaceBinding | FeishuDriveWorkspaceBinding;

export type WorkspaceErrorCode =
  | "INVALID_REQUEST"
  | "NOT_FOUND"
  | "OUT_OF_SCOPE"
  | "CONFLICT"
  | "DUPLICATE_NAME"
  | "PERMISSION_DENIED"
  | "CAPABILITY_UNAVAILABLE"
  | "RATE_LIMITED"
  | "REMOTE_ERROR";
```

A canonical display URI (e.g. `feishu-drive://folder/<folderToken>`) is derived strictly from the validated binding for logs, status output, and UI labels—not parsed back as the source of truth for security checks.

### CLI Surface (`onlyloops ws`)

Modeled after the agent-first CLI contract (strict flag validation before dispatch, `--json` structured output, genuine offline/no-write `--dry-run`, bounded output):

| Command | Purpose |
|---|---|
| `onlyloops ws inspect [--json]` | Show binding kind, canonical URI, pinned identity (redacted), allowed scope summary, and declared capabilities. |
| `onlyloops ws doctor [--json]` | Verify local staging state, `lark-cli` availability, profile identity, and tenant capabilities (e.g. overwrite-version support). |
| `onlyloops ws ls [path] [--json]` | List entries in the bound folder (`type=file` and online objects clearly tagged with `obj_type` + `token`). |
| `onlyloops ws status [--quick] [--json]` | Compare staging dir against remote `type=file` entries; report clean / local-only / remote-only / modified / conflict / duplicate. |
| `onlyloops ws pull [--path P] [--dry-run]` | Pull `type=file` entries into local staging (skips online docs; fails on duplicate remote paths). |
| `onlyloops ws push [--path P] [--dry-run]` | Push staged `type=file` entries after manifest conflict check; never uses silent `overwrite` over newer remote bytes. |
| `onlyloops ws doc <fetch\|create\|update\|history> ...` | Operate on scoped `docx` (explicit non-negative `--revision-id` required; **`-1` rejected**) or Drive-native Markdown (`+fetch`/`+diff`/`+overwrite`/`+patch`). Supports `--body-file <relPath>` inside `staging/` for large content, spaces, and CJK text. |
| `onlyloops ws sheet <get\|set\|search\|append\|changes> ...` | Structured cell/range access on scoped spreadsheets (default `--allow-overwrite=false`; overwriting non-empty cells requires explicit `--allow-overwrite=true` and host approval). Supports `--values-file <relPath>` inside `staging/`. |
| `onlyloops ws board <tables\|fields\|list\|search\|create\|update\|history> ...` | Structured record access on allowlisted Bases (explicit `--record-id` for updates; never fakes business-key upsert). |

## 5. Semantic Mapping and Verified `lark-cli` Realities

The local `lark-cli` already exposes `drive`, `markdown`, `docs`, `sheets`, and `base` shortcuts, plus raw `drive files list`, `drive metas batch_query`, `drive file.comments`, and `drive permission.members`. Reusing it avoids re-implementing OpenAPI auth/refresh, but several **real constraints verified from `lark-cli --help`** shape the design:

| Logical concept | Feishu object | Verified `lark-cli` commands | Verified caveats this RFC MUST handle |
|---|---|---|---|
| Binary/text files | Drive `type=file` | `drive +pull`, `drive +push`, `drive +status`, `drive +sync`, `drive +version-history`, `drive files list` | `drive +pull`/`+push`/`+status` handle **only `type=file`**; online docs (`docx`, `sheet`, `bitable`, `mindnote`, `slides`) and shortcuts are skipped. Drive allows duplicate names in the same folder (`--on-duplicate-remote` defaults to `fail`). `drive +push --if-exists=overwrite` (and `smart` fallback) requires the `upload_all` overwrite-version field; tenants without it return a structured `api_error` and exit non-zero. Default `--if-exists=skip`. |
| Cloud Docs | `docx` | `docs +fetch`, `docs +create`, `docs +update`, `docs +history-list`, `docs +history-revert`, `docs +search` | `docs +update` **supports `--revision-id <int>`** (`-1` = latest), enabling explicit base-revision optimistic concurrency. Not mirrored as raw files by `drive +pull`. |
| Drive Markdown | Native `.md` | `markdown +create`, `markdown +fetch`, `markdown +diff`, `markdown +patch`, `markdown +overwrite` | `+patch` executes fetch → local replace → overwrite. Neither `+overwrite` nor `+patch` accepts a server-side ETag/version precondition flag; conflict detection requires pre-check/diff and carries a narrow TOCTOU window. |
| Lightweight database | `sheets` | `sheets +cells-get`, `sheets +cells-set`, `sheets +cells-search`, `sheets +batch-update`, `sheets +changeset-get` | No transactions, foreign keys, or row-level locks. `+cells-set` defaults to `--allow-overwrite=true`; our adapter should default to `false` on append/create paths and require explicit intent to overwrite. Suitable for ledgers, configs, and reports—not SQLite/Postgres replacement. |
| Shared blackboard | `base` (Bitable) | `base +table-list`, `base +field-list`, `base +record-list`, `base +record-search`, `base +record-upsert`, `base +record-batch-update`, `base +record-history-list` | `+record-upsert` creates without `--record-id` and updates with `--record-id`: **it does not auto-upsert by business key**, and has no server-side CAS/conditional update on field values. Schema/field discovery (`+field-list`) is required before writing. |

### Crucial Distinction: Do Not Flatten Online Docs into Fake POSIX Files

- `drive +pull` / `+push` mirror **only** `type=file` objects into staging.
- Online objects (`docx`, `sheet`, `base`) stay first-class structured resources accessed through `ws doc`, `ws sheet`, and `ws board`.
- Listing a folder (`ws ls`) exposes both `type=file` entries and online objects with explicit `kind` and `token`, so agents never wonder why a doc or Bitable did not appear in `ls` inside `staging/`.

### Shared Blackboard Convention (Base / Bitable)

**Decided (2026-12-25):** The `ws board` adapter stays strictly **schema-agnostic**—it works against any existing Base by inspecting `+table-list` and `+field-list` before reading or writing, with no hard-coded `Tasks` / `Artifacts` / `Decisions` table contract. (Any team template remains optional documentation or a user-triggered `--dry-run` seed, not required by the adapter.)

**Honest concurrency guarantee:** Because Base lacks atomic compare-and-swap on `task_key`, two agents racing to claim the same record can both succeed in writing. For multi-agent claim safety, either:
1. Route claims through a single host-side coordinator / daemon lock when agents share a host, or
2. Use a re-read check after write (claim → sleep/jitter or check `+record-history-list` → yield if another writer won) and document it as **best-effort**, never strict mutual exclusion.

## 6. Security, Scope Containment, and Trust Boundaries

1. **Sandboxed Host Proxy (`beforeBash` + `runBuiltin`)**
   - In `workspace-write` + `--no-net` mode, raw `lark-cli` commands inside the sandbox have no network (and should not receive broad credentials).
   - Mirror `createFeishuHistoryModule` (`src/modules/protocol-im/feishu-history.ts`): `createWorkspaceModule` intercepts standalone `onlyloops ws ...` invocations in `beforeBash` and executes them through `runBuiltin` on the host with bounded timeout, abort/detach signal propagation, output size caps, and secret redaction.
   - **Strict argv tokenizer & file payloads:** Do NOT reuse `feishu-history.ts`'s `split(/\s+/)`; parse standalone `onlyloops ws` invocations with a strict quote-aware argv tokenizer (handling spaces, CJK filenames, and rejecting `;`, `&`, `|`, `<`, `>`, `` ` ``, `$()`, newlines, NUL). Support `--body-file` / `--values-file` / `--fields-file` (resolved strictly inside `staging/`) so large Markdown/JSON payloads avoid shell-escaping pitfalls and argv limits.
   - Shell pipelines or compound commands attempting to wrap `onlyloops ws` (e.g. `onlyloops ws ...; curl ...`) are NOT bypassed into `runBuiltin` so shell injection cannot piggyback on host privileges.

2. **Hard Scope Containment**
   - Every Drive file/doc operation verifies that the target token equals or is a direct/transitive child of the bound `folderToken` (via `drive files list` / ancestor metadata cache, rejecting shortcuts pointing outside the bound folder unless `allowExternalLinks: true`).
   - **Locked v1 scope rule:** A `sheet` or `base` token is in scope iff it is inside the **bound `folderToken` subtree ∪ explicit `sheetTokens` / `baseTokens` allowlist**. Shortcuts pointing outside the bound folder remain rejected by default (`allowExternalLinks: false`). Model-supplied tokens outside that union fail with `OUT_OF_SCOPE`.
   - Local staging rejects `..` traversal, absolute paths, and symlink escapes (canonicalize with `realpath` check before read/write).

3. **Remote Content Is Untrusted Input**
   - Mirroring `source: "untrusted Feishu history"` in `feishu-history.ts`, all remote file contents, Docs, Sheet cells, Base records, and comments are tagged as untrusted data.
   - **Never auto-load `AGENTS.md`, `APPEND_SYSTEM.md`, skills, prompts, hooks, or `.onlyloops/extensions` from a Drive-staged directory.** Repo-local extensions continue to use `~/.onlyloops/trust.json` (outside Drive); remote root `AGENTS.md` instruction activation is governed exclusively by `.onlyloops-ws/trusted-instructions.json` (Section 12.2), never by `trust.json`.
   - **Required runtime fix (verified on `d48b9c3`):** `src/runtime.ts:86-90` passes `includeProjectAgents: params.loadProjectInstructions`, which defaults to `true` (`src/modules/user-instructions/index.ts:197`), and `src/feishu-cli.ts:469-476` does not disable it. When `binding.workspace?.kind === "feishu-drive"`, `assembleKernel` MUST force `loadProjectInstructions: false` and disable `execCwd`-based project skills, prompts, and extensions discovery.

4. **Identity Pinning, `sendAsMe` Gate, and Cache Invalidation**
   - **Decided (2026-12-25):** Every `FeishuDriveWorkspaceBinding` executes as `--as bot` by default (never `--as user` silently or by binding toggle). The bot app must hold explicit collaborator access to the bound folder / Sheet / Base; missing access returns `PERMISSION_DENIED` with the exact remediation hint rather than falling back to a human identity.
   - If a specific future action must execute as the human user (`--as user`), it MUST be gated through a `PersonalSendGate` / `PersonalTransport` (`sendAsMe`)-style flow (`src/modules/protocol-im/personal-send.ts`): owner-only confirmation card (`ownerActorId` check), target allowlist, cancel/supersede support, and explicit audit marking.
   - Store the resolved bot profile identity digest in `.onlyloops-ws/manifest.json`. If the profile identity changes, cached metadata, token ancestry maps, and sync state are invalidated immediately (requiring re-verification via `ws doctor` / `ws status`).

5. **Halt & Ask, Destructive Actions, and `beforeBash` Ordering**
   - **Conflicts & ambiguity always halt:** `CONFLICT` (`type=file` drift, `docx` revision mismatch, `markdown`/`base` snapshot drift), `DUPLICATE_NAME`, and `CAPABILITY_UNAVAILABLE` (missing `upload_all` overwrite-version; never downgrade to delete+re-upload) MUST stop writes and surface the diff/summary to the user—zero silent overwrites or auto-merges.
   - **Destructive / escalated / bulk writes always halt for approval:** Remote deletion, permission changes (`member-add`, `permission.public`), multi-file bulk `push`, overwriting non-empty Sheet ranges (`--allow-overwrite=true`), and any `--as user` action (`sendAsMe`) are **blocked by default** (`PERMISSION_DENIED`) unless configured and explicitly approved by the host.
   - **Verified `beforeBash` ordering (`src/runtime.ts:120-126`):** `sandboxGuard` (which hosts `options.guardian`) runs *before* `extraModules`. Therefore, `ws` approval MUST be invoked inside `createWorkspaceModule` *after* structured argument parsing via an explicit host approval callback (leaving read-only subcommands prompt-free)—never via regex matching inside `guardian`.
   - `--dry-run` MUST perform zero remote or local state mutations and exit non-zero on unsupported flags (never silently ignore flags).

6. **Bounded Subprocess Execution**
   - Reuse the timeout, `AbortSignal`, and `maxBuffer` discipline from `src/modules/protocol-im/lark-cli.ts` (lines 29–35). Avoid passing large JSON payloads on command lines where `@file` or stdin is supported.

## 7. Consistency, Conflict Handling, and Recovery

| Resource | Pre-write check | Conflict behavior | Crash / retry safety |
|---|---|---|---|
| `type=file` | Manifest stores `{ relPath, fileToken, lastSyncedSha256, remoteModifiedTime, remoteVersion }`. Never call `drive +sync` with default `remote-wins`. | If both local SHA-256 and remote hash/mtime drifted since manifest baseline → return `CONFLICT` with both digests and paths. On duplicate remote names → return `DUPLICATE_NAME`. If tenant lacks `upload_all` overwrite-version → return `CAPABILITY_UNAVAILABLE` (do **not** delete + re-upload, which destroys `fileToken` and links). | Manifest written atomically (temp file + rename, matching `ChatBindingStore.save()`). Re-running `ws status` detects partial pulls/pushes cleanly. |
| `docx` | Fetch current `revision_id` and pass an explicit non-negative `--revision-id` to `docs +update` (**`--revision-id -1` rejected**). | Remote revision mismatch → return `CONFLICT` with current revision ID and section/diff hint. | `docs +history-list` allows inspecting whether a timed-out write landed before retrying. |
| `markdown` | Fetch base content hash / version before edit; run `markdown +diff` or re-fetch immediately before `+overwrite`. | Drift detected before overwrite → return `CONFLICT`. **Residual risk:** no server-side ETag precondition on `markdown +overwrite`, so concurrent writes within the check-to-write RTT can still collide; document this explicitly in JSON output metadata. | Re-read remote hash after timeout before retrying. |
| `sheets` | Capture target range before update; default `--allow-overwrite=false` for append/create. | Non-empty cell collision → fail without overwriting; inspect via `sheets +changeset-get` when diagnosing concurrent edits. | Use deterministic row checks (or avoid using Sheets as a queue/lock). |
| `base` | Require explicit `--record-id` for updates; compare snapshot hash/modified timestamp if available before writing. | Drift detected → return `CONFLICT` (best-effort; residual window documented above). | Creating a record persists an idempotency note / local journal mapping before retrying after timeout. |

### Intra-Host Concurrency Lock (Decision 2A)

Because Decision 2A shares one persistent `$ONLYLOOPS_HOME/workspaces/<bindingId>/staging/` across turns and threads (for example, multiple Feishu topics with `replyInThread: true` inside the same group), two local sessions can race on `staging/` and `.onlyloops-ws/manifest.json`. Acquire a **per-`bindingId` host-side lockfile / mutex** under `.onlyloops-ws/workspace.lock` around `pull`, `push`, `manifest.json` writes, and `journal.jsonl` appends (with stale-lock detection and bounded wait timeout returning `CONFLICT` or `RATE_LIMITED` rather than corrupting state).

### Staging Directory Layout

```text
$ONLYLOOPS_HOME/workspaces/<bindingId>/
  staging/                 # execCwd (type=file mirror only; OS sandbox workspace-write target)
  .onlyloops-ws/           # kept OUTSIDE staging/ so it is never pushed to Drive or writable by stray commands
    manifest.json          # binding digest, profile identity digest, fileToken & hash baselines
    journal.jsonl          # append-only op log for interrupted remote writes
    ancestry-cache.json    # short-TTL folder-child token verification cache
```

Keeping `.onlyloops-ws/` **outside** `staging/` prevents the agent (or `drive +push`) from accidentally corrupting sync metadata or uploading internal state to Drive.

## 8. Integration with Existing Hosts

### `ChatBinding` (`src/modules/protocol-im/feishu-wiring.ts`)

Add an **optional** field while keeping `cwd: string` mandatory for backward compatibility:

```ts
export interface ChatBinding {
  // ...existing fields unchanged...
  cwd: string;
  /** Optional logical workspace binding; absent means local workspace at `cwd`. */
  workspace?: WorkspaceBinding;
}
```

- Existing `chats.json` files without `workspace` load unchanged.
- When `binding.workspace?.kind === "feishu-drive"`, `src/feishu-cli.ts` MUST:
  - set `execCwd` to `$ONLYLOOPS_HOME/workspaces/<bindingId>/staging`,
  - **hard-set `loadProjectInstructions: false`** (and disable `execCwd`-based project skills/prompts/extensions discovery so remote Drive content cannot enter system prompts or execute code),
  - pass `extraEnv` (`ONLYLOOPS_WORKSPACE_URI`, `ONLYLOOPS_WORKSPACE_COMMAND=onlyloops ws`),
  - attach `createWorkspaceModule(binding.workspace, { confirmAction })` via `extraModules` (alongside `createFeishuHistoryModule`) so approvals execute after structured parsing rather than inside `sandboxGuard`'s regex `guardian`, and
  - keep `workspace-write` + `--no-net` active if configured.
- `ChatBindingStore.load()` validates `workspace` strictly and drops/flags malformed bindings rather than falling back silently to a broader scope.
- `protocol-acp` and `protocol-daemon` require no breaking changes in Gate 0–2.

### CLI & Standalone Sessions

Outside Feishu, a user can pass `--workspace <file-or-uri>` in a later phase or store a workspace config under `$ONLYLOOPS_HOME/workspaces.json`. That is deferred until Gates 0–2 prove the provider contract.

## 9. Non-Goals

- FUSE / WebDAV / kernel-level filesystem mounting of Drive.
- Replacing Git for codebases, builds, or CI workflows.
- Using Sheets as an ACID / transactional database or lock manager.
- Auto-loading Drive docs as trusted instructions (`AGENTS.md` / `APPEND_SYSTEM.md`) or **ever** loading Drive-staged skills, prompts, hooks, or extensions. *(Amendment 1 permits only an explicit, Owner-approved, version-pinned single-file remote `AGENTS.md` opt-in; see Section 12.2.)*
- Expanding `src/core/`, adding a second model tool, or adding unapproved resident system-prompt text (any conditional single-line non-`local` discovery fragment requires explicit maintainer sign-off per `AGENTS.md`).
- Unscoped crawling or modification of a user's entire Feishu Drive.

## 10. Phased Delivery & Acceptance Gates

### Gate 0 — Offline Contracts & Core Module
- Implement `src/modules/workspace/{types,registry,manifest,local,cli,module}.ts` plus an in-memory `fakeFeishuDrive` test fixture.
- Verify: `src/core/` unchanged; `tests/architecture-guard.test.ts` green; zero resident prompt delta; strict CLI flag/dry-run validation; `ChatBinding` backward compatibility; staging traversal/symlink rejection; `.onlyloops-ws/` stays outside `staging/` and outside `workspace-write` mutations.
- Verify `runBuiltin` interception rejects piped/compound shell bypasses and enforces `OUT_OF_SCOPE` / `PERMISSION_DENIED` / `CONFLICT` / `DUPLICATE_NAME`.

### Gate 1 — Read-Only & File/Doc Sync MVP
- Implement `providers/feishu-drive/` for `ls`, `status`, `pull`, `push`, and `doc` (`docx` + `markdown`).
- Run real capability probe against target Feishu tenant for `drive +push --if-exists=overwrite` (must surface `CAPABILITY_UNAVAILABLE` if unsupported, never delete+re-upload).
- Verify: online docs are clearly listed in `ws ls` and skipped by `pull`/`push`; `docx` update passes `--revision-id` and rejects stale revisions; `markdown` conflict check detects drift; sandboxed `workspace-write` + `--no-net` session succeeds solely through `runBuiltin` proxy; crash after staging write leaves recoverable `journal.jsonl` + `status`.

### Gate 2 — Sheets & Base (Blackboard)
- Implement `ws sheet` (default `--allow-overwrite=false` for append/create) and `ws board` (strictly schema-agnostic: explicit `--record-id` and dynamic schema discovery via `+table-list` / `+field-list`; any table template is documentation only, not required by the adapter).
- Verify concurrent-write tests prove honest conflict reporting (no silent clobbering, no false claim of business-key atomic upsert or strict CAS mutual exclusion).

### Gate 3 — Group Wiring & Approval UX
- Expose `workspace` configuration via CLI flags and owner-only setup/wiring cards (no regex parsing of natural language).
- Wire destructive/escalated remote ops (`delete`, permission changes, bulk `push`, non-empty Sheet overwrite) through structured post-parse `confirmAction` inside `createWorkspaceModule` (not regex matching in `sandboxGuard`'s `guardian`), and verify `createIMApprovalGuardian` does not prompt on read-only or standalone `onlyloops ws` invocations (Section 6.5).
- Publish concise operator documentation.

## 11. Recorded Design Decisions (5/5 Decided)

All five implementation-detail questions have been resolved (2026-12-25). PR #22 is ready for maintainer merge and PR #23 (Gate 0) is open under review; Section 12 adds Amendment 1:

1. ~~**Default identity**~~ — **Decided (2026-12-25):** Always `--as bot` (`identity: "bot"`). Any action that needs to act as the human user must go through a `sendAsMe` / `PersonalSendGate`-style owner confirmation flow (`src/modules/protocol-im/personal-send.ts`); never fall back silently to `--as user`.
2. ~~**Local working copy lifetime**~~ — **Decided (2026-12-25, 2A):** Reuse one persistent per-binding cache folder (`$ONLYLOOPS_HOME/workspaces/<bindingId>/staging`, with `.onlyloops-ws/` kept outside `staging/`) and enforce pre-write conflict checks so concurrent edits stop and surface `CONFLICT` instead of silently overwriting.
3. ~~**Sandboxed command name**~~ — **Decided (2026-12-25, 3A):** Use the unified `onlyloops ws ...` command surface for both humans and agents (intercepted via `beforeBash` + `runBuiltin` inside no-network sandboxes, invoked directly outside sandboxes).
4. ~~**Package boundary**~~ — **Decided (2026-12-25):** Place `providers/feishu-drive/` directly inside `src/modules/workspace/`, reusing `lark-cli` with zero new npm dependencies.
5. ~~**Blackboard schema**~~ — **Decided (2026-12-25):** Keep `ws board` strictly **schema-agnostic**—discover tables/fields dynamically via `+table-list` and `+field-list`; do not hard-code a built-in table schema.

## 12. Amendment 1 — Explicit Initialization, Pinned Remote Instructions, and Bidirectional Sync Boundaries

**Status:** **Proposed amendment** (stacked on #22 @ `a628b46`). **No implementation code changes in this PR.**

**Current baseline vs. proposed behavior:**
- *Current (`origin/main` `d48b9c3`):* No workspace abstraction exists yet; `src/runtime.ts:86-90` defaults `loadProjectInstructions: true`, loading `<cwd>/AGENTS.md` automatically. Global `$ONLYLOOPS_HOME/AGENTS.md` and `$ONLYLOOPS_HOME/APPEND_SYSTEM.md` always load locally (`src/modules/user-instructions/index.ts:193-196`).
- *Current (open Gate 0 PR #23 @ `b27cfba`, not yet merged):* Provides `src/modules/workspace/` offline contracts, `buildFeishuWorkspaceKernelOptions` (forcing `loadProjectInstructions: false`), `.onlyloops-ws/` outside `staging/`, `withWorkspaceLock`, root-identity `bindingId` (`{kind, folderToken, profile, identity}` — profile name only, not bot app digest), and strict `onlyloops ws` parsing. Does **not** implement `ws init`, remote-instruction trust pinning, exclusion rules, or live `feishu-cli.ts` wiring.
- *Proposed below:* Adds explicit `ws init`, strict separation between staging bytes and activating the single pinned root `AGENTS.md` (`type=file`), unified `init`/`push`/`pull` exclusion rules (safe under custom `$ONLYLOOPS_HOME`), and machine-swap recovery semantics.

### 12.1 Explicit Workspace Initialization (`ws init`, Proposed)

Nothing is ever copied automatically from local directories into Feishu Drive. Initializing a `feishu-drive` workspace is an explicit, Owner-initiated action:

```text
onlyloops ws init (--empty | --from-file <relOrAbsPath> --project-root <absLocalDir> | --template <name>)
                  [--target <relPath>] [--target-kind file|markdown|docx] [--dry-run] [--json]
```

| Aspect | Proposed rule |
|---|---|
| **Sources & relative-path base** | `--empty` (default): initialize local `staging/` and `.onlyloops-ws/` only, creating zero remote files.<br>`--from-file <path>`: explicitly seed one local project `AGENTS.md`. Because Drive sessions set `execCwd` to `staging/`, **relative paths MUST resolve against the Owner-supplied `--project-root <absLocalDir>`, never against `execCwd` / `staging/`** (and `--from-file` resolving inside `staging/` or `$ONLYLOOPS_HOME` private areas is rejected). Both `--project-root` and the resolved file are canonicalized with `realpath`.<br>`--template <name>`: seed a neutral built-in starter file containing zero host-specific or personal data. |
| **Authority boundary** | Source selection (`ws init --from-file`), `ws instructions trust`, and `ws instructions revoke` are **accepted ONLY through a trusted human entrypoint** (direct host CLI outside an agent sandbox) or a **host-verified confirmation bound to `ownerActorId`**. An agent inside `bash` cannot select a local source or self-approve instructions using a hash it computed itself. |
| **Hard-blocked sources (unified with Section 12.3)** | Computed dynamically against the resolved `$ONLYLOOPS_HOME` (never hardcoded to `~/.onlyloops`): `$ONLYLOOPS_HOME/AGENTS.md`, `APPEND_SYSTEM.md`, `auth.json`, `oauth-tokens.json`, `models.json`, `trust.json`, `chats.json`, `profiles/`, `memos/`, `sessions/` (`transcript.json`), `.onlyloops-ws/`, other `$ONLYLOOPS_HOME/workspaces/*` directories, and any `staging/` path or symlink/dangling symlink. Any match fails with `PERMISSION_DENIED` / `OUT_OF_SCOPE`. |
| **Target & format** | Explicit destination strictly inside the bound `folderToken` (default target `AGENTS.md` with `--target-kind file` when seeding from file/template; `--target-kind markdown` also creates a Drive raw `type=file` `.md` entry via `markdown +create`; `--target-kind docx` creates an online Cloud Doc). Hidden/traversal paths are rejected. |
| **First-time target collision vs. repeat init** | **First-time init** (no matching `initRecord` in `.onlyloops-ws/manifest.json`): if the target already exists remotely—**even with identical bytes**—`ws init` halts with `CONFLICT` (or `DUPLICATE_NAME` when multiple remote entries share that name). It never silently adopts or overwrites a pre-existing remote file.<br>**Repeat init** (`manifest.json` already contains an `initRecord` matching `{ bindingId, target, sourceKind, seededSha256 }`): if the remote file still matches that token and hash, `ws init` exits `0` with `status: "already_initialized"` and performs zero writes. If the requested source/template or the remote file differs from `initRecord`, it returns `CONFLICT`. |
| **Preview (`--dry-run`)** | Emits `{ source, projectRoot, target, targetKind, bytes, sha256, conflictState, excluded: [{ path, reason }], status }` with zero local or remote mutations. |

### 12.2 File Staging vs. Instruction Activation (Proposed)

Two independent gates prevent shared Drive documents from becoming silent prompt-injection vectors:

1. **Staging gate (`ws pull`):** Downloading a remote root `AGENTS.md` (`type=file`) into `staging/AGENTS.md` treats it strictly as **untrusted data bytes**. With `loadProjectInstructions: false`, it is **never** injected into the system prompt and **never** executed.
2. **Activation gate (`ws instructions trust`, v1 scope: root `AGENTS.md` `type=file` ONLY):** Disabled by default. Only after trusted human confirmation (direct host CLI or host-verified `ownerActorId` card) may **the single root Drive `type=file` entry named `AGENTS.md`** be pinned:

```text
onlyloops ws instructions <list | trust AGENTS.md --sha256 <hex> | revoke AGENTS.md> [--dry-run] [--json]
```

| Lifecycle rule | Exact semantics |
|---|---|
| **v1 target restriction** | Only the direct root child `AGENTS.md` with **raw Drive type `type=file`** under `binding.folderToken` may be trusted in v1. Subfolder files, `docx`, `sheet`, `base`, and shortcuts are rejected with `INVALID_REQUEST` / `OUT_OF_SCOPE`. |
| **Binding of trust & authority** | Stored **strictly locally** in `$ONLYLOOPS_HOME/workspaces/<bindingId>/.onlyloops-ws/trusted-instructions.json` (never in Drive, never in `staging/`, separate from `~/.onlyloops/trust.json` which governs repo-local extensions only). Entry pins `{ bindingId, profileIdentityDigest, fileToken, relPath: "AGENTS.md", pinnedSha256, approvedBy, approvedAt }`. **`approvedBy` is populated strictly by the verified host confirmation / local operator identity—never from an agent-supplied CLI flag.** |
| **Same-profile bot swap (`profileIdentityDigest`)** | Because PR #23's `bindingId` hashes `{ kind, folderToken, profile, identity }` (profile *name* only, not the resolved bot app), every new session MUST compare the live bot `profileIdentityDigest` against the pinned trust record. Re-pointing the same profile name to a different bot app **immediately invalidates trust** (fail closed) and requires fresh Owner approval. |
| **Per-session live verification** | At **every new session start**, the host verifies under `--as bot` that: (1) `profileIdentityDigest` matches, (2) the **exact pinned `fileToken`** is still directly at root `AGENTS.md` (`type=file`) inside `binding.folderToken` (not moved, replaced, or duplicated), (3) the **remote bytes' `sha256`** equals `pinnedSha256`, and (4) the **local staged copy** (if present) also matches `pinnedSha256`. On any failure—offline, API error, timeout, duplicate, swapped token, 1-byte drift, or local mismatch—loading **fails closed** (injects 0 bytes) and emits a visible warning. On success, the host injects the **exact verified byte buffer** read during that check (never re-reading an unverified path). |
| **Revocation** | `ws instructions revoke AGENTS.md` (via trusted human entrypoint / verified `ownerActorId` confirmation, or removing the local record, or changing `profileIdentityDigest`) immediately disables loading for subsequent sessions. |
| **Cross-machine semantics** | Trust grants are **machine-local and non-syncing**. Binding the same Drive folder on another machine pulls `AGENTS.md` as untrusted data until the Owner explicitly approves that pinned hash locally on the new machine. |
| **Session snapshot semantics** | Mirroring `createUserInstructionsModule` (`src/modules/user-instructions/index.ts:216-222`), verified remote instruction bytes are snapshotted **once at session start** (preserving prompt-cache stability), wrapped in `<remote_workspace_instructions token="..." sha256="...">` with bounded `maxChars` budget and **strictly lower precedence** than host/user-global instructions. Mid-session edits, drift, or revocation do not mutate an active session's prefix; they emit a notice and take effect on the next session. |
| **Other remote executable/instruction surfaces** | Drive-staged `<execCwd>/.onlyloops/AGENTS.md`, `APPEND_SYSTEM.md`, `<execCwd>/.onlyloops/skills`, `<execCwd>/.onlyloops/prompts`, `<execCwd>/.onlyloops/extensions`, project `settings.json`, and hooks remain **unconditionally disabled** for `feishu-drive` workspaces and cannot be opted in via `ws instructions trust`. Only explicitly reviewed local installations outside `staging/` may enable them. |

### 12.3 Bidirectional Sync Boundaries (`ws` ↔ `execCwd`), Exclusions, and Machine-Swap Recovery (Proposed)

Syncability is decided **strictly by raw Drive object `type`**, never by file extension alone:
- **Raw `type=file` (including `.md` files created via `markdown +create`)** → syncable into `staging/` via explicit `ws pull` / `ws push`.
- **Online structured objects (`docx`, `sheet`, `bitable`/`base`)** → never mirrored into `staging/`; accessed solely via `ws doc` / `ws sheet` / `ws board`.

| Asset class | Examples | Sync direction | Unified exclusion rule |
|---|---|---|---|
| **Syncable shared files** | Drive raw `type=file` under bound `folderToken` (including `.md` files from `markdown +create`, CSV, PDF, images, root `AGENTS.md`) | `ws` ↔ `staging/` (explicit `ws pull` / `ws push` only) | Manifest-tracked SHA-256 baseline; halts on `CONFLICT` or `DUPLICATE_NAME`. |
| **Hard-excluded `$ONLYLOOPS_HOME` private areas** *(computed dynamically from resolved `onlyloopsHome`)* | `$ONLYLOOPS_HOME/{AGENTS.md,APPEND_SYSTEM.md,auth.json,oauth-tokens.json,models.json,trust.json,chats.json}`, `$ONLYLOOPS_HOME/{profiles,memos,sessions}/`, `.onlyloops-ws/`, and all other `$ONLYLOOPS_HOME/workspaces/*` dirs. **The bound workspace's own `staging/` subtree is explicitly permitted for relative-path sync (not excluded by a naive `$ONLYLOOPS_HOME/*` rule).** | **Never synced / never init source** | Hard-excluded across `init --from-file`, `push`, and `pull`. |
| **Hard-excluded patterns inside `staging/`** | `.env*`, `*.key`, `*.pem`, `*.p12`, `*.tmp`, `*.swp`, `.git/`, `node_modules/`, `dist/`, `.onlyloops/`, `transcript.json`, `auth.json`, symlinks & dangling symlinks | **Never synced** | Hard-excluded across `init --from-file`, `push`, and `pull`. |
| **Sync & trust metadata** | `$ONLYLOOPS_HOME/workspaces/<bindingId>/.onlyloops-ws/` (`manifest.json`, `journal.jsonl`, `ancestry-cache.json`, `workspace.lock`, `trusted-instructions.json`) | **Never synced** | Kept outside `staging/` so neither `ws push` nor sandboxed writes touch it. |
| **Online structured objects** | `docx`, `sheet`, `bitable`/`base`, shortcuts | **Never mirrored into `staging/`** | Accessed solely via `ws doc` / `ws sheet` / `ws board` (JSON tagged `untrusted workspace content`). External shortcuts skipped unless `allowExternalLinks: true`. |

**Unified consistency rules across `init`, `push`, `pull`, explicit paths, and bulk ops:**
1. **Bulk vs. explicit path policy:**
   - **Bulk `ws push` / `ws pull`:** **Skip and report** hard-excluded items in `excluded: [{ path, reason }]` while continuing to plan/sync clean eligible items. Conflicts (`CONFLICT`) and duplicates (`DUPLICATE_NAME`) still halt the **entire batch** before approval or write.
   - **Explicit `ws init --from-file`, `ws push --path <rel>`, or `ws pull --path <rel>`:** Targeting any hard-excluded path, private `$ONLYLOOPS_HOME` path, `staging/`-as-`init`-source, or symlink/dangling symlink **fails immediately** with `PERMISSION_DENIED` / `OUT_OF_SCOPE` (zero writes).
2. **Unified preview (`--dry-run`):** Both single-path and bulk ops return `{ dryRun: true, willSync[], excluded: [{ path, reason }], skippedOnline[], conflicts[], duplicates[] }` with zero writes.
3. **Conflict-before-approval:** Bulk `ws push` checks `conflicts[]` and `duplicates[]` **before** calling `confirmAction("bulk_push")`; any conflict or duplicate halts immediately without prompting. Only clean multi-file sets (`willSync.length > 1`) trigger approval listing exact paths.
4. **Identical conflict policy:** Single-path and bulk ops share the same halt policy (`CONFLICT`, `DUPLICATE_NAME`, `CAPABILITY_UNAVAILABLE`); zero silent overwrites.

**Machine-swap recovery example.** An operator replaces their laptop and binds the same `feishu-drive` folder token on the new machine:

| Category | Status on new machine | Action needed |
|---|---|---|
| Raw `type=file` assets (including `.md` files created via `markdown +create` and root `AGENTS.md`) | **Recoverable via `ws pull`** | Run `ws doctor`, `ws ls`, `ws pull --dry-run`, then `ws pull`. |
| Online structured objects (`docx`, `sheet`, `base`) | **Accessed online (not pulled into `staging/`)** | Query/edit directly via `ws doc` / `ws sheet` / `ws board`. |
| `staging/`, `manifest.json`, `ancestry-cache.json`, `workspace.lock` | **Rebuilt locally** | Recreated automatically on first `ws doctor` / `ws pull` (no old-machine copy required). |
| `lark-cli` bot profile credentials & collaborator access | **Stays on old machine** | Re-authenticate bot profile locally (never stored in Drive). |
| Global `$ONLYLOOPS_HOME/AGENTS.md`, `APPEND_SYSTEM.md`, `profiles/`, `memos/`, `chats.json`, `trust.json` | **Stays on old machine** | Reconfigure locally (or restore from operator's private backup). |
| Prior session `transcript.json` & uncommitted `journal.jsonl` | **Stays on old machine** | Cannot resume old conversation automatically; run `ws status` to inspect Drive vs. local state before retrying interrupted writes. |
| Pinned root `AGENTS.md` approval (`trusted-instructions.json`) | **Requires fresh local approval** | Pulled `AGENTS.md` arrives in `staging/` as **untrusted data** until the Owner reviews its hash via a trusted entrypoint / verified `ownerActorId` confirmation on the new machine. |

### 12.4 Acceptance Scenarios (Proposed for Gate 1–3)

1. `ws init --from-file AGENTS.md --project-root /abs/local/repo --dry-run` previews target, `sha256`, and `conflictState` with zero writes; running without `--dry-run` via a trusted entrypoint seeds Drive once and records `initRecord`.
2. Calling `ws init --from-file ./AGENTS.md` without an explicit `--project-root`, pointing `--from-file` inside `staging/`, or running under an agent without verified `ownerActorId` confirmation all fail with `PERMISSION_DENIED` / `INVALID_REQUEST`.
3. `ws init --from-file` targeting custom `$ONLYLOOPS_HOME/{AGENTS.md,auth.json,memos/*,profiles/*}` or another workspace directory fails with `PERMISSION_DENIED`, while normal relative files inside the bound `staging/` remain syncable by `ws push` / `ws pull`.
4. First-time `ws init` (no `initRecord`) against a pre-existing remote target—even with identical bytes—halts with `CONFLICT`; repeat `ws init` matching `initRecord` and remote hash returns `already_initialized` (exit 0, zero writes); changed content returns `CONFLICT`.
5. `ws pull` downloads root `AGENTS.md` (`type=file`) and `.md` files created by `markdown +create` (`type=file`) into `staging/`, skips `docx`/`sheet`/`base`, and injects zero bytes from `AGENTS.md` when untrusted (`loadProjectInstructions: false`).
6. An agent attempting to run `ws instructions trust AGENTS.md --sha256 <self-computed>` inside `bash` without verified `ownerActorId` confirmation fails with `PERMISSION_DENIED`; `approvedBy` cannot be forged via CLI flags.
7. After trusted Owner approval of root `AGENTS.md` (`type=file`), the next session verifies live token + remote `sha256` + local copy + `profileIdentityDigest`, then snapshots the verified bytes once with lower precedence and `<remote_workspace_instructions>` tag.
8. Any of: 1-byte remote drift, local staged copy mismatch, swapped/moved/duplicated `fileToken`, offline/failed verification, or **same profile name re-pointed to a different bot app (`profileIdentityDigest` change)** causes the next session to fail closed (0 bytes injected + visible warning).
9. Trusted human `ws instructions revoke AGENTS.md` leaves an active session's snapshot immutable (with warning) and stops loading in subsequent sessions; subfolder files, `docx`, `.onlyloops/AGENTS.md`, `APPEND_SYSTEM.md`, `skills`, `prompts`, `extensions`, and hooks remain rejected/disabled even when root `AGENTS.md` is trusted.
10. Bulk `ws push` skips and reports `.env` / `.git/` / symlinks in `excluded[]` while syncing clean files (yet halts the whole batch before `confirmAction` if any file has `CONFLICT` or `DUPLICATE_NAME`); explicit `ws push --path .env` or symlink target fails immediately with `PERMISSION_DENIED` / `OUT_OF_SCOPE`.
11. Machine swap restores `type=file` assets (including `.md` files) via `ws pull` and keeps `docx`/`sheet`/`base` accessible online via `ws doc/sheet/board`, while requiring fresh bot-profile auth and fresh Owner approval for root `AGENTS.md`.

### 12.5 Contradictions Reconciled from PR #22 (`a628b46`)

| Location in `a628b46` | Contradiction found | Resolution in this amendment |
|---|---|---|
| Intro (line 9) | Stated Section 11 decisions were still "deferrable until Round 1 converges" | Updated to reflect 5/5 decisions resolved (2026-12-25) and reference Amendment 1. |
| Section 4 (`registry.ts`) | Described `bindingId` broadly as "canonical binding hash" | Clarified root-identity hash (`{kind, folderToken, profile, identity}`), matching PR #23 `b27cfba`. |
| Section 6.3 (`trust.json`, line 187) | Conflated repo-local extension `trust.json` with remote `AGENTS.md` trust | Separated `~/.onlyloops/trust.json` (extensions only) from `.onlyloops-ws/trusted-instructions.json` (root `AGENTS.md` `type=file` only). |
| Section 9 (Non-Goals) | Broadly banned treating Drive `AGENTS.md` as trusted instructions, plus banned any resident prompt text | Narrowed to ban **auto-loading** `AGENTS.md` and unconditionally ban Drive-staged skills/prompts/hooks/extensions, referencing Amendment 1's single-file pinned opt-in and `AGENTS.md`-gated conditional discovery line. |
| Section 10 (Gate 2) | Mentioned optional `board init --dry-run` template | Clarified schema-agnostic contract per Decision #5 (templates are docs only). |
| Section 10 (Gate 3) | Directed wiring destructive ops through `createIMApprovalGuardian`, contradicting Section 6.5 (`sandboxGuard` runs before `extraModules`) | Updated to use structured post-parse `confirmAction` inside `createWorkspaceModule` and verify read-only/standalone `ws` commands do not trigger spurious guardian prompts. |
| Section 11 intro | Still said Round 1 sign-off to start Gate 0 / Draft PR was pending | Updated to reflect PR #22 Ready and PR #23 open under review. |
