import { createDetachedJobsModule } from "./modules/detached-jobs/index.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OnlyLoopsKernel } from "./core/kernel.js";
import type { OnlyLoopsModule, ModelTransport, ProviderConfig, ReasoningEffort } from "./core/types.js";
import { collectKnownSecrets, createDiscoveryRouterModule, discoverLocalProviders } from "./modules/discovery-router/index.js";
import {
  collectMcpSecrets,
  loadMcpServers,
  McpBridgeManager,
  startMcpLoopbackServer,
  type McpLoopbackHandle,
  type McpServerConfig,
} from "./modules/mcp-bridge/index.js";
import { createMeterXRayModule } from "./modules/meter-xray/index.js";
import { createMemorySearchModule } from "./modules/memory-search/index.js";
import { createSkillsModule } from "./modules/skills/index.js";
import { createSandboxGuardModule, type CommandGuardian, type SandboxMode } from "./modules/sandbox-guard/index.js";
import { createTreeSessionModule } from "./modules/tree-session/index.js";
import {
  createExtensionHostModule,
  ExtensionRegistry,
  type ExtensionDiagnostic,
  type ExtensionLoadResult,
} from "./modules/extensions/index.js";
import { createUserInstructionsModule, loadOnlyloopsSettings, resolveOnlyloopsHome } from "./modules/user-instructions/index.js";
import { HttpModelTransport } from "./providers/http-transport.js";
import { removeSessionRuntime, writeSessionRuntime, type SessionRuntimeState } from "./session-runtime.js";

export interface AssembleKernelParams {
  sessionId: string;
  sessionDir: string;
  cwd: string;
  model?: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
  promptCacheKey?: string | "auto";
  contextWindow?: number;
  maxTurns?: number;
  sandboxMode: SandboxMode;
  guardian?: CommandGuardian;
  allowNetwork?: boolean;
  extraEnv?: Record<string, string>;
  extraSecrets?: string[];
  /** Optional modules registered before sandboxGuard (e.g. upgradeContextModule so denied commands never hit guardian). */
  preSandboxModules?: OnlyLoopsModule[];
  extraModules?: OnlyLoopsModule[];
  providers?: ProviderConfig[];
  transport?: ModelTransport;
  /** Override `~/.onlyloops` root directory when loading user-global `AGENTS.md`. */
  onlyloopsHome?: string;
  /** Enable or disable loading user-global `~/.onlyloops/AGENTS.md` (default: true). */
  loadUserInstructions?: boolean;
  /** Enable or disable hierarchical project `AGENTS.md` / `APPEND_SYSTEM.md` discovery (default: true). */
  loadProjectInstructions?: boolean;
  /** Optional host-supplied instructions appended to the static per-session system prompt. */
  appendSystemPrompt?: string;
  /** Optional session isolation scope persisted to session_meta and runtime.json. */
  sessionScopeKey?: string;
  /** Optional session-scoped runtime state persisted to `$ONLYLOOPS_SESSION/runtime.json` (0600). */
  runtimeState?: Partial<SessionRuntimeState>;
  /** Session store root scanned (read-only) to decide whether to inject the memory-search hint. */
  memorySearchSessionsRoot?: string;
  /** Enable or disable the conditional memory-search prompt fragment (disabled in unscoped IM/Feishu hosts). */
  memorySearch?: boolean;
  /** Advertise compact built-in skills hint (default: false; opt-in via true or settings.builtinSkills). */
  builtinSkills?: boolean;
}

export interface AssembledKernel {
  kernel: OnlyLoopsKernel;
  discoveryRouter: ReturnType<typeof createDiscoveryRouterModule>;
  treeMod: ReturnType<typeof createTreeSessionModule>;
  meterMod: ReturnType<typeof createMeterXRayModule>;
}

/**
 * Assemble a ready-to-run OnlyLoopsKernel with the default host modules
 * (discovery-router, sandbox-guard, tree-session, meter-xray).
 * Keeps systemPrompt static by default; dynamic capabilities are exposed via
 * environment/RPC and discovered on demand rather than injected into resident context.
 */
export function assembleKernel(params: AssembleKernelParams): AssembledKernel {
  const sessionScopeKey = params.sessionScopeKey?.trim() || undefined;
  const runtimeScope = params.runtimeState?.searchScope?.trim() || undefined;
  if (sessionScopeKey && runtimeScope && runtimeScope !== sessionScopeKey) {
    throw new Error(`Conflicting sessionScopeKey ("${sessionScopeKey}") and runtimeState.searchScope ("${runtimeScope}").`);
  }
  const effectiveScope = sessionScopeKey ?? runtimeScope;
  writeSessionRuntime(params.sessionDir, {
    ...params.runtimeState,
    sessionId: params.sessionId,
    ...(effectiveScope ? { searchScope: effectiveScope } : {}),
  });
  const effectiveExtraEnv = params.extraEnv;
  // Match the subprocess env so --sessions-dir is only omitted when `onlyloops search` resolves the same default store.
  const searchEnv = effectiveExtraEnv ? { ...process.env, ...effectiveExtraEnv } : process.env;
  const providers = params.providers ?? discoverLocalProviders({ onlyloopsHome: params.onlyloopsHome });
  const discoveryRouter = createDiscoveryRouterModule({ providers });
  const sandboxGuard = createSandboxGuardModule({
    sandboxMode: params.sandboxMode,
    guardian: params.guardian,
    allowNetwork: params.allowNetwork,
    envPolicy: { inherit: "all", excludeDefaultSecrets: true, set: effectiveExtraEnv },
    suppressRawOutput: Boolean(params.extraSecrets?.length),
    knownSecrets: () => [...collectKnownSecrets(discoveryRouter.router.listProviders()), ...(params.extraSecrets ?? [])],
  });
  const treeMod = createTreeSessionModule(
    params.sessionDir,
    params.sessionId,
    sessionScopeKey ? { scopeKey: sessionScopeKey } : undefined,
  );
  const meterMod = createMeterXRayModule({
    sessionDir: params.sessionDir,
    contextWindow: params.contextWindow,
  });
  const memorySearchMod = createMemorySearchModule({
    sessionsRoot: params.memorySearchSessionsRoot,
    currentSessionDir: params.sessionDir,
    scopeKey: effectiveScope,
    enabled: params.memorySearch,
    env: searchEnv,
  });
  const skillsMod = createSkillsModule({
    includeDefaults: false,
    includeBuiltins: true,
    includeCatalogInPrompt: params.builtinSkills ?? loadOnlyloopsSettings({ cwd: params.loadProjectInstructions === false ? undefined : params.cwd, onlyloopsHome: params.onlyloopsHome }).settings.builtinSkills ?? false,
    catalogFormat: "compact",
  });
  const userInstructionsMod = createUserInstructionsModule({
    onlyloopsHome: params.onlyloopsHome,
    cwd: params.cwd,
    enabled: params.loadUserInstructions,
    includeProjectAgents: params.loadProjectInstructions,
  });
  const hostSystemPrompt = params.appendSystemPrompt?.trim();
  const hostSystemPromptMod: OnlyLoopsModule | undefined = hostSystemPrompt
    ? {
        name: "host-system-prompt",
        promptFragment() {
          return hostSystemPrompt;
        },
      }
    : undefined;
  const resolvedCacheKey =
    params.promptCacheKey === "auto" ? params.sessionId : params.promptCacheKey;

  const kernel = new OnlyLoopsKernel({
    cwd: params.cwd,
    sessionDir: params.sessionDir,
    sessionId: params.sessionId,
    transport:
      params.transport ??
      new HttpModelTransport({
        oauthTokenStorePath: path.join(resolveOnlyloopsHome({ onlyloopsHome: params.onlyloopsHome }), "oauth-tokens.json"),
        authStorePath: path.join(resolveOnlyloopsHome({ onlyloopsHome: params.onlyloopsHome }), "auth.json"),
      }),
    requestedModel: params.model,
    requestedProviderId: params.providerId,
    reasoningEffort: params.reasoningEffort,
    promptCacheKey: resolvedCacheKey,
    maxTurns: params.maxTurns,
    modules: [
      discoveryRouter,
      ...(params.preSandboxModules ?? []),
      sandboxGuard,
      createDetachedJobsModule(),
      treeMod,
      meterMod,
      userInstructionsMod,
      ...(hostSystemPromptMod ? [hostSystemPromptMod] : []),
      {
        name: "session-runtime-cleanup",
        onSessionClose() { removeSessionRuntime(params.sessionDir); },
      },
      memorySearchMod,
      skillsMod,
      ...(params.extraModules ?? []),
    ],
  });

  return { kernel, discoveryRouter, treeMod, meterMod };
}

export function resolveSessionDir(
  sessionsRoot: string,
  sessionId?: string,
): { sessionId: string; sessionDir: string } {
  fs.mkdirSync(sessionsRoot, { recursive: true });
  const id = sessionId?.trim() || `fl_${crypto.randomBytes(5).toString("hex")}`;
  const dir = path.join(sessionsRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  return { sessionId: id, sessionDir: dir };
}

export interface StartMcpSessionRuntimeOptions {
  cwd: string;
  configPath?: string;
  oauthTokensPath?: string;
  extraServers?: McpServerConfig[];
}

export interface McpSessionRuntime {
  manager: McpBridgeManager;
  loopback: McpLoopbackHandle;
  runtime: Pick<SessionRuntimeState, "mcp">;
  extraEnv: Record<string, string>;
  extraSecrets: string[];
  close: () => Promise<void>;
}

/**
 * Load configured MCP servers for a session and start an authenticated loopback RPC bridge.
 * Upstream credentials stay on the host and are returned in `extraSecrets` for masking;
 * no resident system-prompt fragment is injected by default.
 */
export async function startMcpSessionRuntime(
  options: StartMcpSessionRuntimeOptions,
): Promise<McpSessionRuntime | undefined> {
  const servers = loadMcpServers({
    configPath: options.configPath,
    oauthTokensPath: options.oauthTokensPath,
    cwd: options.cwd,
    extraServers: options.extraServers,
  });
  if (servers.length === 0) return undefined;
  const manager = new McpBridgeManager(servers);
  const loopback = await startMcpLoopbackServer(manager);
  return {
    manager,
    loopback,
    runtime: {
      mcp: {
        url: loopback.url,
        token: loopback.token,
      },
    },
    extraEnv: {},
    extraSecrets: [loopback.token, ...collectMcpSecrets(servers)],
    close: async () => {
      await loopback.close();
      await manager.close();
    },
  };
}

export interface SessionExtensionsRuntimeOptions {
  cwd: string;
  onlyloopsHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  enabled?: boolean;
  /** Explicit trust override: true (--approve/--allow-project-extensions), false (--no-approve), or undefined (use trust.json). */
  allowProjectExtensions?: boolean;
  /** Extra CLI/host extension paths (e.g. from -e / --extension). Relative paths resolve against extraPathsBaseDir (defaulting to cwd). */
  extraPaths?: string[];
  /** Base directory for resolving relative extraPaths (CLI/ACP/Daemon pass startup cwd so session cwd cannot hijack -e). */
  extraPathsBaseDir?: string;
  /** Lazily load extensions on kernel onSessionStart (for synchronous session hosts like Daemon). */
  autoLoad?: boolean;
  onHookError?: (extName: string, hook: string, error: unknown) => void;
  /** Optional callback for error diagnostics produced during lazy `autoLoad` (e.g. Daemon session startup). */
  onLoadError?: (diagnostic: ExtensionDiagnostic) => void;
}

export interface SessionExtensionsRuntime {
  registry: ExtensionRegistry;
  module: OnlyLoopsModule;
  load: () => Promise<ExtensionLoadResult>;
  reload: () => Promise<ExtensionLoadResult>;
  close: () => Promise<void>;
}

/**
 * Create a unified extensions/hooks runtime for CLI, ACP, or Daemon sessions.
 * Loads user-global extensions (`~/.onlyloops/extensions` + user `settings.json` extensions + explicit `-e` paths)
 * and gates repository-local extensions (`<cwd>/.onlyloops/extensions` + project `settings.json` extensions)
 * behind `~/.onlyloops/trust.json` and user-global `defaultProjectTrust`.
 */
export function createSessionExtensionsRuntime(
  options: SessionExtensionsRuntimeOptions,
): SessionExtensionsRuntime | undefined {
  if (options.enabled === false) return undefined;
  const loadedSettings = loadOnlyloopsSettings({
    cwd: options.cwd,
    onlyloopsHome: options.onlyloopsHome,
    homeDir: options.homeDir,
    env: options.env,
  });
  const extraBase = options.extraPathsBaseDir ?? options.cwd;
  const extraPaths = (options.extraPaths ?? [])
    .filter((p) => p.trim().length > 0)
    .map((p) => path.resolve(extraBase, p));
  const registry = new ExtensionRegistry({
    cwd: options.cwd,
    onlyloopsHome: options.onlyloopsHome,
    homeDir: options.homeDir,
    env: options.env,
    paths: [...loadedSettings.userExtensions, ...extraPaths],
    projectPaths: loadedSettings.projectExtensions,
    allowProjectExtensions: options.allowProjectExtensions,
    defaultProjectTrust: loadedSettings.settings.defaultProjectTrust,
  });
  const module = createExtensionHostModule(registry, {
    onHookError: options.onHookError,
    onLoadError: options.onLoadError,
    autoLoad: options.autoLoad,
  });
  return {
    registry,
    module,
    load: () => registry.load(),
    reload: () => {
      const refreshed = loadOnlyloopsSettings({
        cwd: options.cwd,
        onlyloopsHome: options.onlyloopsHome,
        homeDir: options.homeDir,
        env: options.env,
      });
      return registry.reload({
        paths: [...refreshed.userExtensions, ...extraPaths],
        projectPaths: refreshed.projectExtensions,
        defaultProjectTrust: refreshed.settings.defaultProjectTrust,
      });
    },
    close: () => registry.dispose(),
  };
}

export interface SessionCloserResources {
  kernel: Pick<OnlyLoopsKernel, "close">;
  sessionDir?: string;
  extensionRegistry?: { dispose: () => Promise<void> };
  mcpRuntime?: { close: () => Promise<void> };
}

/** Idempotent session teardown: closes the kernel before disposing extension/MCP runtimes and runtime.json. */
export function createSessionCloser(resources: SessionCloserResources): () => Promise<void> {
  let closing: Promise<void> | undefined;
  return () => (closing ??= (async () => {
    try {
      await resources.kernel.close();
    } finally {
      removeSessionRuntime(resources.sessionDir);
      await Promise.allSettled([
        resources.extensionRegistry?.dispose(),
        resources.mcpRuntime?.close(),
      ]);
    }
  })());
}

/** Close a CLI session cleanly on SIGINT/SIGTERM and preserve POSIX signal exit codes. */
export function installSessionSignalHandlers(
  closeSession: () => Promise<void>,
  onBeforeClose?: (signal: NodeJS.Signals) => void,
): () => void {
  const onSignal = (signal: NodeJS.Signals) => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    const code = signal === "SIGINT" ? 130 : 143;
    process.exitCode = code;
    onBeforeClose?.(signal);
    void closeSession().finally(() => process.exit(code));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

export interface ReplLifecycle {
  finishIfClosed: () => boolean;
  runTurn: <T>(fn: () => Promise<T>) => Promise<T>;
}

/** Coordinate REPL readline EOF, /exit, and process signals with session teardown. */
export function createReplLifecycle(
  rl: { once: (event: "close", listener: () => void) => unknown; close: () => void },
  closeSession: () => Promise<void>,
  input?: { unref?: () => void },
): ReplLifecycle {
  let closed = false;
  let running = false;
  const finish = () => {
    clearSignals();
    void closeSession().finally(() => {
      input?.unref?.();
    });
  };
  const clearSignals = installSessionSignalHandlers(closeSession, () => {
    closed = true;
    rl.close();
  });
  rl.once("close", () => {
    closed = true;
    if (!running) finish();
  });
  return {
    finishIfClosed: () => {
      if (!closed) return false;
      finish();
      return true;
    },
    async runTurn<T>(fn: () => Promise<T>): Promise<T> {
      running = true;
      try {
        return await fn();
      } finally {
        running = false;
      }
    },
  };
}
