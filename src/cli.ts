#!/usr/bin/env node
import "./cli-runtime.js";
import { startUpdateReminder } from "./cli-upgrade.js";
import { dispatchDirectSubcommand } from "./cli-subcommands.js";
import { buildVersion } from "./version.js";
import { parseArgs, parsePositiveInt, parseReasoningEffort, resolveAppendSystemPrompt } from "./cli-args.js";
import { onboardingCommand } from "./cli-onboarding.js";
import { sessionsCommand } from "./cli-sessions.js";
import { searchCommand } from "./modules/memory-search/cli.js";
import { CliError, reportFailure } from "./ui/result.js";
import { printManifest, printHelp, printSubcommandHelp } from "./cli-help.js";
import { peerCommand } from "./modules/peer-exchange/cli.js";
import { sessionCommand } from "./modules/session-mesh/cli.js";
import { jobsCommand } from "./modules/detached-jobs/cli.js";
import { mcpCommand } from "./modules/mcp-bridge/cli.js";
import { skillCommand } from "./modules/skills/cli.js";
import { trustCommand } from "./modules/extensions/cli.js";
import {
  formatProvidersModelList,
  logoutCommand,
  modelsCommand,
} from "./modules/discovery-router/cli.js";
import { inspectRuntime, loginInRepl, onboard, requireProvider } from "./onboarding.js";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  AcpServer,
  assembleKernel,
  buildUserPromptInput,
  clearConfigValueCache,
  collectMcpSecrets,
  createReplLifecycle,
  createSessionCloser,
  createSessionExtensionsRuntime,
  installSessionSignalHandlers,
  createIMAdapterModule, createLocalMeshHost,
  createMeterXRayModule,
  discoverLocalProviders,
  discoverPromptTemplates,
  discoverSkills,
  expandPromptTemplate,
  expandSkillCommand,
  removeProjectTrust,
  resolveProjectTrust,
  setProjectTrust,
  formatForChatBridge,
  findSessionToResume,
  formatXRayReport,
  loadOnlyloopsSettings,
  OnlyLoopsDaemon,
  loadMcpServers,
  loadUserInstructions,
  logoutProvider,
  AuthStorage,
  McpBridgeManager,
  renderFeishuFinalCard,
  resolveOnlyloopsHome,
  resolveSessionDir,
  resolveUserInstructionsPath,
  sanitizeProviders,
  SessionTree,
  startMcpSessionRuntime,
  summarizeUserPrompt,
  TurnSnapshotTracker,
  type OnlyLoopsModule,
  type SandboxMode,
} from "./index.js";

const DEFAULT_HOME = resolveOnlyloopsHome();
const DEFAULT_SESSIONS_ROOT = path.join(DEFAULT_HOME, "sessions");

async function main(): Promise<void> {
  const argv = process.argv[2] === "help" ? [...process.argv.slice(3), "--help"] : process.argv.slice(2);
  const special = argv[0] === "feishu" || argv[0] === "upgrade";
  if (special && argv.includes("--json") && (argv.includes("--help") || argv.includes("-h"))) {
    return printManifest(argv[0]);
  }
  if (await dispatchDirectSubcommand(argv)) return;
  const parsed = parseArgs(argv);
  if (parsed.flags.help && parsed.flags.json) return printManifest(parsed.command);
  if (parsed.flags.help && parsed.command === "login") return void printSubcommandHelp("login");
  if (parsed.flags.version && parsed.command !== "sessions" && parsed.command !== "search") {
    console.log(buildVersion());
    return;
  }
  if (parsed.command === "mcp") return mcpCommand(parsed.positionals, parsed.flags);
  if (parsed.command === "skill") return skillCommand(parsed.positionals, parsed.flags);
  if (parsed.command === "login" || (parsed.command === "init" && parsed.flags.json)) return onboardingCommand(parsed);
  if (parsed.command === "logout") return logoutCommand(parsed.positionals, parsed.flags);
  if (parsed.command === "models") return modelsCommand(parsed.positionals, parsed.flags);
  if (parsed.command === "trust") return trustCommand(parsed.positionals, parsed.flags);
  if (parsed.command === "peer") return peerCommand(parsed.positionals, parsed.flags);
  if (parsed.command === "session") return sessionCommand(parsed.positionals, parsed.flags);
  if (parsed.command === "jobs") return jobsCommand(parsed.positionals, parsed.flags);

  if (parsed.flags.help) {
    if (parsed.command && printSubcommandHelp(parsed.command)) return;
    printHelp();
    return;
  }

  const cwd = typeof parsed.flags.cwd === "string" ? path.resolve(parsed.flags.cwd) : process.cwd();
  // For listings --cwd only filters records, never the project selecting the store.
  const { settings } = loadOnlyloopsSettings({ cwd: parsed.command === "sessions" || parsed.command === "search" ? process.cwd() : cwd });
  const envSessionsDir = process.env.ONLYLOOPS_SESSIONS_DIR?.trim();
  const sessionsRoot =
    typeof parsed.flags["sessions-dir"] === "string"
      ? path.resolve(parsed.flags["sessions-dir"])
      : envSessionsDir
        ? path.resolve(envSessionsDir)
        : settings.sessionsDir
          ? path.resolve(settings.sessionsDir)
          : DEFAULT_SESSIONS_ROOT;
  if (parsed.command === "sessions") return sessionsCommand(sessionsRoot, parsed);
  if (parsed.command === "search") return searchCommand(sessionsRoot, parsed);
  const sandboxMode = (typeof parsed.flags.sandbox === "string" ? parsed.flags.sandbox : (settings.sandbox ?? "off")) as SandboxMode;
  const allowNetwork = parsed.flags["no-net"] ? false : (settings.allowNetwork ?? true);
  const model = typeof parsed.flags.model === "string" ? parsed.flags.model : settings.model;
  const providerId = typeof parsed.flags.provider === "string" ? parsed.flags.provider : settings.provider;
  const reasoningEffort = parseReasoningEffort(parsed.flags["reasoning-effort"]) ?? settings.reasoningEffort;
  const promptCacheKey =
    parsed.flags["prompt-cache-key"] === true
      ? "auto"
      : typeof parsed.flags["prompt-cache-key"] === "string"
        ? parsed.flags["prompt-cache-key"]
        : settings.promptCacheKey;
  const contextWindow = parsePositiveInt(parsed.flags["context-window"], "context-window") ?? settings.contextWindow;
  const maxTurns = parsePositiveInt(parsed.flags["max-turns"], "max-turns") ?? settings.maxTurns;
  const loadUserInstructionsFlag = settings.loadUserInstructions;
  const loadProjectInstructionsFlag = parsed.flags["no-project-agents"] ? false : settings.loadProjectInstructions;
  const appendSystemPrompt = resolveAppendSystemPrompt(parsed.flags, cwd);
  const mcpConfigPath =
    typeof parsed.flags["mcp-config"] === "string"
      ? path.resolve(parsed.flags["mcp-config"])
      : settings.mcpConfig
        ? path.resolve(cwd, settings.mcpConfig)
        : undefined;
  const mcpOAuthTokensPath =
    typeof parsed.flags["mcp-oauth-tokens"] === "string"
      ? path.resolve(parsed.flags["mcp-oauth-tokens"])
      : settings.mcpOAuthTokens
        ? path.resolve(cwd, settings.mcpOAuthTokens)
        : undefined;
  const wantApprove = Boolean(parsed.flags["allow-project-extensions"] || parsed.flags.approve);
  const wantDeny = Boolean(parsed.flags["no-approve"]);
  if (wantApprove && wantDeny) throw new Error("Cannot combine --approve/--allow-project-extensions with --no-approve.");
  const projectTrustOverride: boolean | undefined = wantApprove ? true : wantDeny ? false : undefined;
  const extensionsEnabled = !parsed.flags["no-extensions"];
  const cliExtensionPaths = parsed.extensions
    .filter((p) => p.trim().length > 0)
    .map((p) => path.resolve(cwd, p));
  const logExtHookError = (extName: string, hook: string, err: unknown) => {
    process.stderr.write(`[extension:error] ${extName}.${hook}: ${err instanceof Error ? err.message : String(err)}\n`);
  };
  const logExtLoadError = (d: { level: string; path: string; message: string }) => {
    process.stderr.write(`[extension:${d.level}] ${d.path}: ${d.message}\n`);
  };


  if (parsed.command === "providers") {
    const sanitized = sanitizeProviders(discoverLocalProviders());
    if (parsed.flags.json) {
      console.log(JSON.stringify(sanitized, null, 2));
      return;
    }
    if (sanitized.length === 0) {
      console.log('No providers configured. Run "onlyloops login", create ~/.onlyloops/models.json ("onlyloops models init"), or set OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY.');
      return;
    }
    for (const p of sanitized) {
      console.log(
        `- ${p.id} [${p.api}] (${p.source}) auth=${p.hasCredential ? p.authMode : "none"} base=${p.baseUrl} default=${p.defaultModel ?? "(none)"} models=${p.modelCount}`,
      );
    }
    return;
  }

  if (parsed.command === "init") {
    await onboard("init", cwd);
    return;
  }

  if (parsed.command === "doctor") {
    const mcpServers = new McpBridgeManager(
      loadMcpServers({ configPath: mcpConfigPath, oauthTokensPath: mcpOAuthTokensPath, cwd }),
    ).listServers();
    const loadedUserInstructions = loadUserInstructions();
    const userInstructions = loadedUserInstructions
      ? {
          path: loadedUserInstructions.path,
          loaded: true,
          bytes: loadedUserInstructions.bytes,
          truncated: loadedUserInstructions.truncated,
        }
      : {
          path: resolveUserInstructionsPath(),
          loaded: false,
        };
    const report = {
      ...inspectRuntime(),
      sessionsRoot,
      userInstructions,
      mcpServers,
    };
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (parsed.command === "tree") {
    const id = parsed.positionals[0];
    if (!id) throw new Error("Usage: onlyloops tree <sessionId>");
    const tree = new SessionTree(path.join(sessionsRoot, id), id);
    console.log(tree.renderTree() || "(empty tree)");
    return;
  }

  if (parsed.command === "fork") {
    const id = parsed.positionals[0];
    const fromEntry = parsed.positionals[1] ?? null;
    if (!id) throw new Error("Usage: onlyloops fork <sessionId> [entryId]");
    const source = new SessionTree(path.join(sessionsRoot, id), id);
    const { sessionId: newId, sessionDir: newDir } = resolveSessionDir(sessionsRoot);
    const forked = source.fork(newDir, fromEntry ?? source.getHeadId());
    console.log(JSON.stringify({ forkedFrom: id, newSessionId: newId, sessionDir: newDir, entries: forked.allEntries().length }, null, 2));
    return;
  }

  if (parsed.command === "xray") {
    const id = parsed.positionals[0];
    if (!id) throw new Error("Usage: onlyloops xray <sessionId>");
    const dir = path.join(sessionsRoot, id);
    const tree = new SessionTree(dir, id);
    const meterMod = createMeterXRayModule({ sessionDir: dir });
    const transcriptPath = path.join(dir, "transcript.json");
    let bytes = 0;
    let count = 0;
    if (fs.existsSync(transcriptPath)) {
      const raw = fs.readFileSync(transcriptPath, "utf-8");
      bytes = Buffer.byteLength(raw, "utf-8");
      try {
        const j = JSON.parse(raw) as { items?: unknown[] };
        count = Array.isArray(j.items) ? j.items.length : 0;
      } catch { /* ignore */ }
    }
    console.log(
      formatXRayReport({
        sessionId: id,
        edits: meterMod.readEditHistory(),
        treeText: tree.renderTree(),
        transcriptBytes: bytes,
        transcriptItemCount: count,
      }),
    );
    return;
  }

  if (parsed.command === "acp" || parsed.command === "daemon") requireProvider();
  const createMeshHost = (isolateSessionTrees: boolean, cleanups?: Array<() => Promise<void>>) =>
    createLocalMeshHost({ sessionsRoot, defaultSandboxMode: sandboxMode, isolateSessionTrees, factory: {
      createSession: ({ sessionId: id, cwd: scwd, sessionDir: sdir, model: m, providerId: p, sandboxMode: s, sessionToken, sessionEnv }) => {
        const ext = createSessionExtensionsRuntime({ cwd: scwd, enabled: extensionsEnabled, allowProjectExtensions: projectTrustOverride, extraPaths: cliExtensionPaths, extraPathsBaseDir: cwd, autoLoad: true, onHookError: logExtHookError, onLoadError: logExtLoadError });
        if (ext) cleanups?.push(ext.close);
        return assembleKernel({ sessionId: id, sessionDir: sdir, cwd: scwd, memorySearchSessionsRoot: sessionsRoot, memorySearch: settings.memorySearch, model: m ?? model, providerId: p ?? providerId, reasoningEffort, promptCacheKey, contextWindow, maxTurns, sandboxMode: s ?? sandboxMode, allowNetwork, appendSystemPrompt, extraModules: ext ? [ext.module] : undefined, extraEnv: sessionEnv, extraSecrets: sessionToken ? [sessionToken] : undefined }).kernel;
      },
    } });
  if (parsed.command === "acp") {
    const cleanups: Array<() => Promise<void>> = [];
    const acpMesh = createMeshHost(true, cleanups);
    cleanups.push(() => acpMesh.close());
    const server = new AcpServer({
      sessionsRoot,
      onClose: async () => { await Promise.allSettled(cleanups.splice(0).map((fn) => fn())); },
      factory: {
        openStoredTitles: (dir, id) => new SessionTree(dir, id),
        createSession: async ({ sessionId, cwd: sessionCwd, sessionDir, mcpServers, appendSystemPrompt: sessionPrompt }) => {
          const mcpRuntime = await startMcpSessionRuntime({
            cwd: sessionCwd,
            configPath: mcpConfigPath,
            oauthTokensPath: mcpOAuthTokensPath,
            extraServers: mcpServers,
          });
          if (mcpRuntime) cleanups.push(mcpRuntime.close);
          const extRuntime = createSessionExtensionsRuntime({
            cwd: sessionCwd,
            enabled: extensionsEnabled,
            allowProjectExtensions: projectTrustOverride,
            extraPaths: cliExtensionPaths,
            extraPathsBaseDir: cwd,
            onHookError: logExtHookError,
          });
          if (extRuntime) {
            const extRes = await extRuntime.load();
            for (const d of extRes.diagnostics) {
              if (d.level === "error") process.stderr.write(`[extension:${d.level}] ${d.path}: ${d.message}\n`);
            }
            cleanups.push(extRuntime.close);
          }
          const meshSession = await acpMesh.prepareAsync(sessionId);
          const assembled = assembleKernel({
            sessionId, sessionDir, cwd: sessionCwd,
            memorySearchSessionsRoot: sessionsRoot, memorySearch: settings.memorySearch,
            model, providerId, reasoningEffort, promptCacheKey, contextWindow, maxTurns, sandboxMode,
            allowNetwork, appendSystemPrompt: sessionPrompt ?? appendSystemPrompt,
            extraModules: extRuntime ? [extRuntime.module] : undefined,
            extraEnv: { ...mcpRuntime?.extraEnv, ...meshSession?.sessionEnv },
            extraSecrets: [...(mcpRuntime?.extraSecrets ?? []), ...(meshSession ? [meshSession.sessionToken] : [])],
          });
          if (meshSession) acpMesh.register({ sessionId, sessionDir, cwd: sessionCwd, sandboxMode, kernel: assembled.kernel, sessionToken: meshSession.sessionToken });
          const allProviders = assembled.discoveryRouter.router.listProviders();
          const scopedProviders = providerId
            ? allProviders.filter((p) => p.id === providerId || p.id.endsWith(`:${providerId}`))
            : allProviders;
          const seen = new Set<string>();
          const availableModels: Array<{ modelId: string; name: string }> = [];
          for (const provider of scopedProviders) {
            for (const m of provider.models) {
              if (m.id && !seen.has(m.id)) {
                seen.add(m.id);
                availableModels.push({ modelId: m.id, name: m.name || m.id });
              }
            }
            if (provider.defaultModel && !seen.has(provider.defaultModel)) {
              seen.add(provider.defaultModel);
              availableModels.push({ modelId: provider.defaultModel, name: provider.defaultModel });
            }
          }
          return { kernel: assembled.kernel, availableModels, titles: assembled.treeMod.tree };
        },
      },
    });
    server.start();
    process.on("SIGINT", () => void server.close().then(() => process.exit(0)));
    process.on("SIGTERM", () => void server.close().then(() => process.exit(0)));
    return;
  }

  if (parsed.command === "daemon") {
    const daemonMcpServers = loadMcpServers({
      configPath: mcpConfigPath,
      oauthTokensPath: mcpOAuthTokensPath,
      cwd,
    });
    const daemonMcp = daemonMcpServers.length > 0 ? new McpBridgeManager(daemonMcpServers) : undefined;
    const daemonMcpSecrets = collectMcpSecrets(daemonMcpServers);
    const daemonCleanups: Array<() => Promise<void>> = [];
    const daemon = new OnlyLoopsDaemon({
      sessionsRoot,
      defaultSandboxMode: sandboxMode,
      mcpBridge: daemonMcp,
      factory: {
        createSession: ({ sessionId, cwd: sessionCwd, sessionDir, model: m, providerId: p, sandboxMode: s, sessionToken, sessionEnv }) => {
          const extRuntime = createSessionExtensionsRuntime({
            cwd: sessionCwd,
            enabled: extensionsEnabled,
            allowProjectExtensions: projectTrustOverride,
            extraPaths: cliExtensionPaths,
            extraPathsBaseDir: cwd,
            autoLoad: true,
            onHookError: logExtHookError,
            onLoadError: logExtLoadError,
          });
          if (extRuntime) daemonCleanups.push(extRuntime.close);
          return assembleKernel({
            sessionId,
            sessionDir,
            cwd: sessionCwd,
            memorySearchSessionsRoot: sessionsRoot, memorySearch: settings.memorySearch,
            model: m ?? model,
            providerId: p ?? providerId,
            reasoningEffort,
            promptCacheKey,
            contextWindow,
            maxTurns,
            sandboxMode: s ?? sandboxMode,
            extraModules: extRuntime ? [extRuntime.module] : undefined,
            extraEnv: sessionEnv,
            extraSecrets: [...(sessionToken ? [sessionToken] : []), ...daemonMcpSecrets],
            allowNetwork, appendSystemPrompt,
          }).kernel;
        },
      },
    });
    if (typeof parsed.flags.socket === "string") {
      const info = await daemon.listenUnix(parsed.flags.socket);
      console.log(JSON.stringify({ status: "listening", ...info, authToken: daemon.authToken }));
    } else {
      const port = typeof parsed.flags.port === "string" ? Number(parsed.flags.port) : 4180;
      const info = await daemon.listenTcp(port);
      console.log(JSON.stringify({ status: "listening", ...info, authToken: daemon.authToken }));
    }
    let closing: Promise<void> | undefined;
    const closeDaemon = () => closing ??= Promise.allSettled([...daemonCleanups.splice(0).map((fn) => fn()), daemon.close()]).then(() => process.exit(0));
    process.on("SIGINT", () => void closeDaemon());
    process.on("SIGTERM", () => void closeDaemon());
    return;
  }

  // Headless prompt run (-p or `onlyloops run "..."`)
  let promptText = typeof parsed.flags.prompt === "string" ? parsed.flags.prompt : undefined;
  if (!promptText && parsed.command === "run" && parsed.positionals.length > 0) {
    promptText = parsed.positionals.join(" ");
  }
  if (parsed.command === "run" || parsed.flags.prompt !== undefined || parsed.images.length) requireProvider();
  if (promptText === "-") {
    promptText = fs.readFileSync(0, "utf-8").trim();
  }

  let explicitSessionId = typeof parsed.flags.session === "string" ? parsed.flags.session : undefined;
  if (!explicitSessionId && (parsed.flags.continue || parsed.flags.resume !== undefined)) {
    const query = typeof parsed.flags.resume === "string" ? parsed.flags.resume : undefined;
    const match = findSessionToResume(sessionsRoot, {
      cwd,
      query,
      continueLatest: Boolean(parsed.flags.continue),
    });
    if (!match) {
      throw new Error(
        query
          ? `No saved session matching "${query}".`
          : parsed.flags.continue
            ? `No saved session found for ${cwd}.`
            : "No saved sessions found to resume.",
      );
    }
    explicitSessionId = match.sessionId;
  }
  if (!parsed.command && parsed.flags.prompt === undefined && !parsed.images.length) {
    await onboard("repl", cwd);
  } else if (!promptText && !parsed.images.length) {
    throw new Error("Supply a prompt with -p or onlyloops run.");
  }
  const { sessionId, sessionDir } = resolveSessionDir(sessionsRoot, explicitSessionId);

  const expandSlashPrompt = (raw: string): string => {
    const skillHit = expandSkillCommand(raw, { cwd });
    if (skillHit) return skillHit.expanded;
    const templates = discoverPromptTemplates({ cwd });
    const tplHit = expandPromptTemplate(raw, templates);
    return tplHit ? tplHit.expanded : raw;
  };
  if (promptText && promptText.trim().startsWith("/")) {
    promptText = expandSlashPrompt(promptText);
  }

  const hasHeadlessInput = Boolean(promptText) || parsed.images.length > 0;
  const promptInput = hasHeadlessInput ? buildUserPromptInput(promptText, parsed.images, { cwd }) : undefined;
  const extraModules: OnlyLoopsModule[] = [];
  const extRuntime = createSessionExtensionsRuntime({
    cwd,
    enabled: extensionsEnabled,
    allowProjectExtensions: projectTrustOverride,
    extraPaths: cliExtensionPaths,
    extraPathsBaseDir: cwd,
    onHookError: logExtHookError,
  });
  const extensionRegistry = extRuntime?.registry;
  if (extRuntime) {
    const extResult = await extRuntime.load();
    for (const d of extResult.diagnostics) {
      if (d.level === "error") process.stderr.write(`[extension:${d.level}] ${d.path}: ${d.message}\n`);
    }
    extraModules.push(extRuntime.module);
  }
  const tracker = promptInput !== undefined && parsed.flags["feishu-json"]
    ? new TurnSnapshotTracker(sessionId, summarizeUserPrompt(promptInput))
    : undefined;
  if (tracker) extraModules.push(createIMAdapterModule({ tracker, onIMEvent() {} }));
  else if (parsed.flags["im-json"]) {
    extraModules.push(
      createIMAdapterModule({
        onIMEvent(ev) {
          console.log(JSON.stringify({ imEvent: ev, chatBridge: formatForChatBridge(ev) }));
        },
      }),
    );
  }

  const mcpRuntime = await startMcpSessionRuntime({
    cwd,
    configPath: mcpConfigPath,
    oauthTokensPath: mcpOAuthTokensPath,
  });

  const meshHost = createMeshHost(false);
  const meshSession = await meshHost.prepareAsync(sessionId);
  const { kernel, discoveryRouter, treeMod, meterMod } = assembleKernel({
    sessionId, sessionDir, cwd, model, providerId, reasoningEffort, promptCacheKey, contextWindow, maxTurns, sandboxMode,
    allowNetwork, appendSystemPrompt,
    loadUserInstructions: loadUserInstructionsFlag, loadProjectInstructions: loadProjectInstructionsFlag,
    memorySearchSessionsRoot: sessionsRoot, memorySearch: parsed.flags["im-json"] || parsed.flags["feishu-json"] ? false : settings.memorySearch,
    extraModules,
    extraEnv: { ...mcpRuntime?.extraEnv, ...meshSession?.sessionEnv },
    extraSecrets: [...(mcpRuntime?.extraSecrets ?? []), ...(meshSession ? [meshSession.sessionToken] : [])],
  });
  if (meshSession) meshHost.register({ sessionId, sessionDir, cwd, sandboxMode, kernel, sessionToken: meshSession.sessionToken });
  const closeSession = createSessionCloser({ kernel, extensionRegistry, mcpRuntime, meshHost });

  if (promptInput !== undefined) {
    const clearSignals = installSessionSignalHandlers(closeSession);
    try {
      const jsonMode = Boolean(parsed.flags.json);
      const imJsonMode = Boolean(parsed.flags["im-json"]);
      kernel.subscribe((ev) => {
        if (tracker) return;
        if (jsonMode) {
          if (ev.type !== "text_delta" && ev.type !== "reasoning_delta" && ev.type !== "tool_delta") {
            console.log(JSON.stringify(ev));
          }
          return;
        }
        if (imJsonMode) return;
        if (ev.type === "tool_start") {
          process.stderr.write(`[bash] ${ev.description || ev.command}\n`);
        } else if (ev.type === "transcript_edit") {
          process.stderr.write(`[context-edit] ${ev.record.summary}\n`);
        } else if (ev.type === "module_event" && ev.name === "meter") {
          process.stderr.write(`${String(ev.payload.line ?? "")}\n`);
        }
      });

      if (tracker) {
        try {
          const result = await kernel.run(promptInput);
          tracker.finish(result.stopReason === "completed" ? "done" : result.stopReason === "cancelled" ? "aborted" : "failed", result.text);
        } catch (error) {
          tracker.finish("failed", error instanceof Error ? error.message : String(error));
          process.exitCode = 1;
        }
        const snapshot = tracker.snapshot;
        console.log(JSON.stringify(renderFeishuFinalCard(snapshot, snapshot.latestText)));
        return;
      }
      const result = await kernel.run(promptInput);
      if (!jsonMode && !imJsonMode) {
        if (result.text) console.log(result.text);
        process.stderr.write(`[session] ${result.sessionId} (${result.stopReason}, turns=${result.turns})\n`);
      }
      return;
    } finally {
      clearSignals();
      await closeSession();
    }
  }

  console.log(`onlyloops session ${sessionId} | cwd=${cwd} | sandbox=${sandboxMode}`);
  console.log("Commands: /login [provider], /logout [provider], /providers, /model [id|auto], /mcp, /skills, /prompts, /extensions, /trust [allow|deny|status], /reload, /thinking <level>, /effort <level>, /name <title>, /label <tag>, /tree, /checkout <id>, /fork, /export [file], /xray, /exit");
  kernel.subscribe((ev) => {
    if (ev.type === "text_delta") process.stdout.write(ev.delta);
    else if (ev.type === "tool_start") console.log(`\n$ ${ev.description || ev.command}`);
    else if (ev.type === "transcript_edit") console.log(`\n[context-edit] ${ev.record.summary}`);
    else if (ev.type === "module_event" && ev.name === "meter") console.log(`\n${String(ev.payload.line ?? "")}`);
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  startUpdateReminder(DEFAULT_HOME, allowNetwork, rl);
  const repl = createReplLifecycle(rl, closeSession, process.stdin);
  const ask = () => {
    if (repl.finishIfClosed()) return;
    process.stdout.write("\n"); // Keep the spacer outside readline redraws.
    rl.question("onlyloops> ", async (line) => {
      const input = line.trim();
      if (!input) return ask();
      if (input === "/exit" || input === "/quit") {
        rl.close();
        return;
      }
      if (input === "/providers") {
        console.log(JSON.stringify(sanitizeProviders(discoverLocalProviders()), null, 2));
        return ask();
      }
      if (input === "/mcp") {
        console.log(JSON.stringify(mcpRuntime ? mcpRuntime.manager.listServers() : [], null, 2));
        return ask();
      }
      if (input === "/thinking" || input.startsWith("/thinking ")) {
        const arg = input.slice(9).trim();
        if (!arg) {
          console.log(`Current thinking effort: ${kernel.getReasoningEffort() ?? "(default)"}`);
        } else if (arg === "default") {
          kernel.setReasoningEffort(undefined);
          console.log("Set thinking effort to (default)");
        } else {
          try {
            const nextEffort = parseReasoningEffort(arg);
            kernel.setReasoningEffort(nextEffort);
            console.log(`Set thinking effort to ${nextEffort ?? "(default)"}`);
          } catch (err) {
            console.error(err instanceof Error ? err.message : String(err));
          }
        }
        return ask();
      }
      if (input === "/skills") {
        const res = discoverSkills({ cwd });
        console.log(res.skills.length ? res.skills.map((s) => `- /skill:${s.name} (${s.source}): ${s.description}`).join("\n") : "(no skills)");
        return ask();
      }
      if (input === "/prompts") {
        const templates = discoverPromptTemplates({ cwd });
        console.log(templates.length ? templates.map((t) => `- /${t.name} (${t.source}): ${t.description}`).join("\n") : "(no prompt templates)");
        return ask();
      }
      if (input === "/extensions") {
        const exts = extensionRegistry?.getExtensions() ?? [];
        console.log(exts.length ? exts.map((e) => `- ${e.name} (${e.source}): ${e.path}`).join("\n") : "(no extensions)");
        return ask();
      }
      if (input === "/trust" || input.startsWith("/trust ")) {
        const sub = input.slice(6).trim().toLowerCase() || "status";
        try {
          if (sub === "allow" || sub === "deny") {
            const entry = setProjectTrust(cwd, sub);
            const extRes = extRuntime ? await extRuntime.reload() : { extensions: [], diagnostics: [] };
            console.log(`Saved trust: ${entry.decision} ${entry.path} (active extensions: ${extRes.extensions.length})`);
          } else if (sub === "remove" || sub === "clear") {
            removeProjectTrust(cwd);
            const extRes = extRuntime ? await extRuntime.reload() : { extensions: [], diagnostics: [] };
            console.log(`Removed saved trust for ${cwd} (active extensions: ${extRes.extensions.length})`);
          } else {
            const latestSettings = loadOnlyloopsSettings({ cwd }).settings;
            const st = resolveProjectTrust(cwd, { override: projectTrustOverride === true ? "allow" : projectTrustOverride === false ? "deny" : undefined, defaultTrust: latestSettings.defaultProjectTrust });
            console.log(`Project trust: ${st.decision} (${st.source}${st.matchedPath ? `, matched ${st.matchedPath}` : ""}) -> ${st.canonicalCwd}`);
            if (st.error) console.error(`[trust:error] ${st.error}`);
          }
        } catch (err) {
          console.error(`[trust:error] ${err instanceof Error ? err.message : String(err)}`);
        }
        return ask();
      }
      if (input === "/login" || input.startsWith("/login ")) {
        try {
          await loginInRepl(input.slice(6).trim() || undefined, rl);
          discoveryRouter.router.setProviders(discoverLocalProviders());
        } catch (err) {
          console.error(`[login:error] ${err instanceof Error ? err.message : String(err)}`);
        }
        return ask();
      }
      if (input === "/logout" || input.startsWith("/logout ")) {
        try {
          const arg = input.slice(7).trim();
          if (!arg) {
            const saved = new AuthStorage().list();
            console.log(saved.length ? `Usage: /logout <provider>. Saved: ${saved.map((s) => s.providerId).join(", ")}` : "No stored credentials in auth.json.");
          } else {
            const res = await logoutProvider(arg);
            discoveryRouter.router.setProviders(discoverLocalProviders());
            console.log(res.removed ? `Logged out "${res.providerId}" (providers reloaded)` : `No stored credential for "${res.providerId}"`);
          }
        } catch (err) {
          console.error(`[logout:error] ${err instanceof Error ? err.message : String(err)}`);
        }
        return ask();
      }
      if (input === "/model") {
        console.log(formatProvidersModelList(discoveryRouter.router.listProviders()) || "(no providers)");
        return ask();
      }
      if (input === "/reload") {
        clearConfigValueCache();
        const nextProviders = discoverLocalProviders();
        discoveryRouter.router.setProviders(nextProviders);
        const skillRes = discoverSkills({ cwd });
        const templates = discoverPromptTemplates({ cwd });
        const extRes = extRuntime ? await extRuntime.reload() : { extensions: [], diagnostics: [] };
        console.log(`Reloaded: ${nextProviders.length} provider(s), ${skillRes.skills.length} skill(s), ${templates.length} prompt template(s), ${extRes.extensions.length} extension(s).`);
        for (const d of [...skillRes.diagnostics, ...extRes.diagnostics]) {
          console.error(`[${d.level}] ${d.path}: ${d.message}`);
        }
        return ask();
      }
      if (input.startsWith("/model ")) {
        const nextModel = input.slice(7).trim();
        const pinnedProvider = kernel.getRequestedProviderId();
        kernel.setRequestedModel(nextModel.toLowerCase() === "auto" ? undefined : nextModel, pinnedProvider);
        console.log(`Switched model to ${nextModel}${pinnedProvider ? ` (provider=${pinnedProvider})` : ""}`);
        return ask();
      }
      if (input.startsWith("/effort ")) {
        const rawEffort = input.slice(8).trim().toLowerCase();
        if (rawEffort === "default" || rawEffort === "off" || rawEffort === "none") {
          kernel.setReasoningEffort(undefined);
          console.log("Cleared reasoning effort (using default)");
        } else if (rawEffort === "low" || rawEffort === "medium" || rawEffort === "high") {
          kernel.setReasoningEffort(rawEffort);
          console.log(`Switched reasoning effort to ${rawEffort}`);
        } else {
          console.log("Invalid reasoning effort; expected low, medium, high, or default");
        }
        return ask();
      }
      if (input.startsWith("/name ")) {
        const title = input.slice(6).trim();
        if (title) {
          treeMod.tree.setName(title);
          console.log(`Named session "${title}"`);
        }
        return ask();
      }
      if (input.startsWith("/label ")) {
        const tag = input.slice(7).trim();
        if (tag) {
          treeMod.tree.setLabel(tag);
          console.log(`Labeled head with #${tag}`);
        }
        return ask();
      }
      if (input === "/export" || input.startsWith("/export ")) {
        const outPath = input.slice(7).trim();
        const md = treeMod.tree.exportMarkdown();
        if (outPath) {
          const resolvedOut = path.resolve(cwd, outPath);
          fs.writeFileSync(resolvedOut, md, "utf-8");
          console.log(`Exported session markdown to ${resolvedOut}`);
        } else {
          console.log(md);
        }
        return ask();
      }
      if (input === "/tree") {
        console.log(treeMod.tree.renderTree() || "(empty)");
        return ask();
      }
      if (input.startsWith("/checkout ")) {
        const targetId = input.slice(10).trim();
        treeMod.tree.checkout(targetId);
        kernel.transcript.setItems(treeMod.tree.rebuildTranscript());
        kernel.transcript.save(true);
        console.log(`Checked out ${targetId}`);
        return ask();
      }
      if (input === "/fork") {
        const { sessionId: newId, sessionDir: newDir } = resolveSessionDir(sessionsRoot);
        treeMod.tree.fork(newDir);
        console.log(`Forked into session ${newId}`);
        return ask();
      }
      if (input === "/xray") {
        console.log(
          formatXRayReport({
            sessionId,
            edits: meterMod.readEditHistory(),
            treeText: treeMod.tree.renderTree(),
            transcriptBytes: Buffer.byteLength(fs.readFileSync(kernel.transcript.transcriptPath, "utf-8")),
            transcriptItemCount: kernel.transcript.getItems().length,
          }),
        );
        return ask();
      }

      await repl.runTurn(async () => {
        try {
          if (input.startsWith("/") && extensionRegistry) {
            const extCmd = await extensionRegistry.runCommand(input, { cwd, sessionId, sessionDir, log: (msg) => console.log(msg) });
            if (extCmd.handled) {
              if (extCmd.output) console.log(extCmd.output);
              return;
            }
          }
          if (input.startsWith("/skill:")) {
            const hit = expandSkillCommand(input, { cwd });
            if (!hit) {
              console.error(`Unknown skill command: ${input.split(/\s+/)[0]}. Run /skills to list available skills.`);
              return;
            }
            await kernel.run(hit.expanded);
            process.stdout.write("\n");
            return;
          }
          const effectiveInput = input.startsWith("/") ? expandSlashPrompt(input) : input;
          await kernel.run(effectiveInput);
          process.stdout.write("\n");
        } catch (err) {
          console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
      ask();
    });
  };
  ask();
}

main().catch((err) => {
  if (err instanceof CliError || process.argv[2] === "sessions" || (process.argv[2] === "--json" && process.argv[3] === "sessions")) {
    const failure = err instanceof CliError ? err : new CliError("sessions_failed", 1,
      [{ message: err instanceof Error ? err.message : String(err) }], ["onlyloops sessions --help"]);
    return reportFailure(failure.command ?? "onlyloops sessions", failure, process.argv.includes("--json"));
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
