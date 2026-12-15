import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { OnlyLoopsModule } from "../../core/types.js";
import { resolveOnlyloopsHome } from "../user-instructions/index.js";
import {
  composeExtensionModules,
  createExtensionApiBuilder,
  type ExtensionAPI,
} from "./api.js";
import {
  resolveProjectTrust,
  type DefaultProjectTrust,
  type ResolvedProjectTrust,
} from "./trust.js";

export * from "./trust.js";
export * from "./api.js";

export type ExtensionSource = "user" | "project" | "explicit";

export interface ExtensionCommandContext {
  cwd: string;
  sessionId?: string;
  sessionDir?: string;
  registry: ExtensionRegistry;
  log: (text: string) => void;
}

export interface ExtensionCommand {
  name: string;
  description?: string;
  run: (args: string, ctx: ExtensionCommandContext) => Promise<string | void> | string | void;
}

export interface ExtensionDefinition {
  name?: string;
  description?: string;
  module?: OnlyLoopsModule;
  commands?: ExtensionCommand[];
  dispose?: () => Promise<void> | void;
}

export interface ExtensionFactoryContext {
  cwd: string;
  onlyloopsHome: string;
  extensionPath: string;
}

export type ExtensionFactory = (
  api: ExtensionAPI,
) => Promise<ExtensionDefinition | OnlyLoopsModule | void> | ExtensionDefinition | OnlyLoopsModule | void;

export interface LoadedExtension {
  name: string;
  path: string;
  source: ExtensionSource;
  description?: string;
  module?: OnlyLoopsModule;
  commands: ExtensionCommand[];
  dispose?: () => Promise<void> | void;
}

export interface ExtensionDiagnostic {
  level: "warning" | "error";
  path: string;
  message: string;
}

export interface ExtensionLoadResult {
  extensions: LoadedExtension[];
  diagnostics: ExtensionDiagnostic[];
}

export interface ExtensionDiscoveryOptions {
  cwd?: string;
  onlyloopsHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** User-authorized explicit extension file/directory paths (e.g. CLI -e or user settings.json). */
  paths?: string[];
  /** Repository-declared extension paths (e.g. project .onlyloops/settings.json); gated by project trust. */
  projectPaths?: string[];
  includeDefaults?: boolean;
  /**
   * Explicit project-trust override:
   * - `true`: allow repository-local extensions (`--approve` / `--allow-project-extensions`)
   * - `false`: deny repository-local extensions (`--no-approve`), overriding saved trust.json
   * - `undefined`: resolve via `~/.onlyloops/trust.json` and user-global `defaultProjectTrust` (defaults to untrusted)
   */
  allowProjectExtensions?: boolean;
  /** User-global default trust policy when no override or saved trust.json entry applies (default: "ask"). */
  defaultProjectTrust?: DefaultProjectTrust;
  /** Maximum number of retained load/runtime diagnostics in memory (default: 200). */
  maxDiagnostics?: number;
  enabled?: boolean;
}

export const DEFAULT_MAX_EXTENSION_DIAGNOSTICS = 200;
const MAX_EXTENSION_DIAGNOSTIC_MESSAGE_CHARS = 1024;
const EXTENSION_FILE_EXTS = new Set([".js", ".mjs", ".ts", ".mts"]);
const INDEX_CANDIDATES = ["index.ts", "index.mts", "index.mjs", "index.js"];
const MODULE_HOOK_KEYS = new Set([
  "promptFragment",
  "onSessionStart",
  "onUserMessage",
  "resolveTarget",
  "onModelError",
  "beforeBash",
  "afterBash",
  "afterTurn",
  "onTranscriptEdit",
  "onEvent",
]);

let reloadSequence = 0;

function safeRealpath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function isInsideDir(baseDir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidate));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolvePackageEntries(dirPath: string): string[] {
  const pkgPath = path.join(dirPath, "package.json");
  try {
    if (!fs.statSync(pkgPath).isFile()) return [];
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
      onlyloops?: { extension?: unknown; extensions?: unknown };
      main?: unknown;
    };
    const declared: string[] = [];
    if (Array.isArray(pkg.onlyloops?.extensions)) {
      for (const item of pkg.onlyloops.extensions) {
        if (typeof item === "string" && item.trim()) declared.push(item.trim());
      }
    }
    if (declared.length === 0 && typeof pkg.onlyloops?.extension === "string" && pkg.onlyloops.extension.trim()) {
      declared.push(pkg.onlyloops.extension.trim());
    }
    if (declared.length === 0 && typeof pkg.main === "string" && pkg.main.trim()) {
      declared.push(pkg.main.trim());
    }

    const out: string[] = [];
    for (const rel of declared) {
      const resolved = path.resolve(dirPath, rel);
      if (!isInsideDir(dirPath, resolved)) continue;
      if (!EXTENSION_FILE_EXTS.has(path.extname(resolved))) continue;
      try {
        if (fs.statSync(resolved).isFile()) out.push(resolved);
      } catch {
        /* ignore missing entry */
      }
    }
    return out;
  } catch {
    return [];
  }
}

function resolveDirEntrypoints(dirPath: string): string[] {
  const fromPkg = resolvePackageEntries(dirPath);
  if (fromPkg.length > 0) return fromPkg;
  for (const name of INDEX_CANDIDATES) {
    const candidate = path.join(dirPath, name);
    try {
      if (fs.statSync(candidate).isFile()) return [candidate];
    } catch {
      /* try next */
    }
  }
  return [];
}

function resolveEffectiveProjectTrust(options: ExtensionDiscoveryOptions): ResolvedProjectTrust | undefined {
  if (!options.cwd) return undefined;
  const override =
    options.allowProjectExtensions === true
      ? "allow"
      : options.allowProjectExtensions === false
        ? "deny"
        : undefined;
  return resolveProjectTrust(options.cwd, {
    onlyloopsHome: options.onlyloopsHome,
    homeDir: options.homeDir,
    env: options.env,
    override,
    defaultTrust: options.defaultProjectTrust,
  });
}

interface ExtensionRoot {
  dirOrFile: string;
  source: ExtensionSource;
  declaredDirectly?: boolean;
}

function collectExtensionsFromRoots(
  roots: ExtensionRoot[],
): Array<{ path: string; source: ExtensionSource }> {
  const found: Array<{ path: string; source: ExtensionSource }> = [];
  const seenReal = new Set<string>();

  const addCandidate = (candidatePath: string, source: ExtensionSource) => {
    const resolved = path.resolve(candidatePath);
    const real = safeRealpath(resolved);
    if (seenReal.has(real)) return;
    seenReal.add(real);
    found.push({ path: resolved, source });
  };

  for (const root of roots) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(root.dirOrFile);
    } catch {
      continue;
    }

    if (stat.isFile()) {
      if (EXTENSION_FILE_EXTS.has(path.extname(root.dirOrFile))) {
        addCandidate(root.dirOrFile, root.source);
      }
      continue;
    }

    if (!stat.isDirectory()) continue;

    if (root.declaredDirectly) {
      const direct = resolveDirEntrypoints(root.dirOrFile);
      if (direct.length > 0) {
        for (const p of direct) addCandidate(p, root.source);
        continue;
      }
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dirOrFile, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = path.join(root.dirOrFile, entry.name);
      let entryStat: fs.Stats;
      try {
        entryStat = fs.statSync(full);
      } catch {
        continue;
      }
      if (entryStat.isFile() && EXTENSION_FILE_EXTS.has(path.extname(entry.name))) {
        addCandidate(full, root.source);
      } else if (entryStat.isDirectory()) {
        for (const subEntry of resolveDirEntrypoints(full)) {
          addCandidate(subEntry, root.source);
        }
      }
    }
  }

  return found;
}

export function discoverExtensionPaths(
  options: ExtensionDiscoveryOptions = {},
): Array<{ path: string; source: ExtensionSource }> {
  if (options.enabled === false) return [];
  const trust = resolveEffectiveProjectTrust(options);
  const projectTrusted = trust?.trusted === true;
  const roots: ExtensionRoot[] = [];

  if (options.includeDefaults !== false) {
    const onlyloopsHome = resolveOnlyloopsHome(options);
    roots.push({ dirOrFile: path.join(onlyloopsHome, "extensions"), source: "user" });
    if (options.cwd && projectTrusted) {
      roots.push({ dirOrFile: path.join(path.resolve(options.cwd), ".onlyloops", "extensions"), source: "project" });
    }
  }
  for (const p of options.paths ?? []) {
    if (p.trim()) roots.push({ dirOrFile: path.resolve(p), source: "explicit", declaredDirectly: true });
  }
  if (projectTrusted) {
    for (const p of options.projectPaths ?? []) {
      if (p.trim()) roots.push({ dirOrFile: path.resolve(p), source: "project", declaredDirectly: true });
    }
  }

  return collectExtensionsFromRoots(roots);
}

function isPlainOnlyLoopsModule(value: unknown): value is OnlyLoopsModule {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  if ("module" in rec || "commands" in rec || "dispose" in rec) return false;
  return Object.keys(rec).some((k) => MODULE_HOOK_KEYS.has(k));
}

function defaultExtensionName(filePath: string): string {
  const base = path.basename(filePath, path.extname(filePath));
  return base === "index" ? path.basename(path.dirname(filePath)) : base;
}

function normalizeExtensionResult(
  raw: unknown,
  apiBuilt: { module?: OnlyLoopsModule; commands: ExtensionCommand[]; dispose?: () => Promise<void> },
  filePath: string,
  source: ExtensionSource,
  diagnostics: ExtensionDiagnostic[],
): LoadedExtension | undefined {
  const fallbackName = defaultExtensionName(filePath);
  const commands: ExtensionCommand[] = [...apiBuilt.commands];

  if (raw === undefined || raw === null) {
    if (!apiBuilt.module && commands.length === 0 && !apiBuilt.dispose) {
      diagnostics.push({
        level: "warning",
        path: filePath,
        message: "Extension factory returned no module, commands, or disposer",
      });
      return undefined;
    }
    return {
      name: fallbackName,
      path: filePath,
      source,
      module: apiBuilt.module ? { ...apiBuilt.module, name: fallbackName } : undefined,
      commands,
      dispose: apiBuilt.dispose,
    };
  }

  if (typeof raw !== "object") {
    diagnostics.push({
      level: "warning",
      path: filePath,
      message: "Extension factory returned an unsupported value",
    });
    return undefined;
  }

  if (isPlainOnlyLoopsModule(raw)) {
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : fallbackName;
    return {
      name,
      path: filePath,
      source,
      module: composeExtensionModules(name, apiBuilt.module, raw),
      commands,
      dispose: apiBuilt.dispose,
    };
  }

  const def = raw as ExtensionDefinition;
  const name =
    (typeof def.name === "string" && def.name.trim()) ||
    (typeof def.module?.name === "string" && def.module.name.trim()) ||
    fallbackName;

  for (const cmd of def.commands ?? []) {
    const cleanName = typeof cmd?.name === "string" ? cmd.name.trim().replace(/^\/+/, "") : "";
    if (!cleanName || typeof cmd?.run !== "function") {
      diagnostics.push({
        level: "warning",
        path: filePath,
        message: `Ignoring invalid command registration in extension "${name}"`,
      });
      continue;
    }
    commands.push({ name: cleanName, description: cmd.description, run: cmd.run });
  }

  const rawDispose = typeof def.dispose === "function" ? def.dispose : undefined;
  const dispose =
    apiBuilt.dispose && rawDispose
      ? async () => {
          await apiBuilt.dispose?.();
          await rawDispose();
        }
      : rawDispose ?? apiBuilt.dispose;

  const mod = composeExtensionModules(name, apiBuilt.module, def.module);
  if (!mod && commands.length === 0 && !dispose) {
    diagnostics.push({
      level: "warning",
      path: filePath,
      message: `Extension "${name}" exported neither a module, commands, nor a disposer`,
    });
    return undefined;
  }

  return {
    name,
    path: filePath,
    source,
    description: def.description,
    module: mod,
    commands,
    dispose,
  };
}

/**
 * Dynamic ESM extension registry supporting `.ts`/`.mts`/`.js`/`.mjs` modules, Pi-style `api.on(...)`
 * subscriptions, persistent `~/.onlyloops/trust.json` project-trust gating, hot-reload (`reload()`),
 * clean disposal, custom slash commands, and bounded per-extension diagnostics.
 */
export class ExtensionRegistry {
  private readonly options: ExtensionDiscoveryOptions;
  private readonly maxDiagnostics: number;
  private extensions: LoadedExtension[] = [];
  private diagnostics: ExtensionDiagnostic[] = [];
  private commandMap = new Map<string, ExtensionCommand>();
  private hasLoaded = false;
  private loadGeneration = 0;
  private inflightLoad?: Promise<ExtensionLoadResult>;

  constructor(options: ExtensionDiscoveryOptions = {}) {
    this.options = options;
    this.maxDiagnostics =
      typeof options.maxDiagnostics === "number" && Number.isFinite(options.maxDiagnostics) && options.maxDiagnostics >= 1
        ? Math.floor(options.maxDiagnostics)
        : DEFAULT_MAX_EXTENSION_DIAGNOSTICS;
  }

  getExtensions(): LoadedExtension[] {
    return [...this.extensions];
  }

  getDiagnostics(): ExtensionDiagnostic[] {
    return [...this.diagnostics];
  }

  getLoadGeneration(): number {
    return this.loadGeneration;
  }

  recordDiagnostic(diagnostic: ExtensionDiagnostic): void {
    const message =
      diagnostic.message.length > MAX_EXTENSION_DIAGNOSTIC_MESSAGE_CHARS
        ? `${diagnostic.message.slice(0, MAX_EXTENSION_DIAGNOSTIC_MESSAGE_CHARS)}...`
        : diagnostic.message;
    this.diagnostics.push({ ...diagnostic, message });
    if (this.diagnostics.length > this.maxDiagnostics) {
      this.diagnostics.splice(0, this.diagnostics.length - this.maxDiagnostics);
    }
  }

  getCommands(): ExtensionCommand[] {
    return [...this.commandMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  findCommand(name: string): ExtensionCommand | undefined {
    return this.commandMap.get(name.trim().replace(/^\/+/, ""));
  }

  /** Idempotent single-flight loader used by hosts that attach the extension module synchronously (e.g. Daemon). */
  async ensureLoaded(): Promise<ExtensionLoadResult> {
    if (this.hasLoaded) {
      return { extensions: this.getExtensions(), diagnostics: this.getDiagnostics() };
    }
    this.inflightLoad ??= this.load().finally(() => {
      this.inflightLoad = undefined;
    });
    return this.inflightLoad;
  }

  async load(): Promise<ExtensionLoadResult> {
    await this.dispose();
    const diagnostics: ExtensionDiagnostic[] = [];
    const loaded: LoadedExtension[] = [];
    const commandMap = new Map<string, ExtensionCommand>();

    const cwd = path.resolve(this.options.cwd ?? process.cwd());
    const onlyloopsHome = resolveOnlyloopsHome(this.options);
    const trust = resolveEffectiveProjectTrust(this.options);

    if (this.options.enabled !== false && this.options.cwd && trust && !trust.trusted) {
      if (trust.error) {
        diagnostics.push({
          level: "error",
          path: trust.storePath,
          message: `${trust.error} (project extensions disabled until trust store is repaired)`,
        });
      }
      const skippedRoots: ExtensionRoot[] = [];
      if (this.options.includeDefaults !== false) {
        skippedRoots.push({ dirOrFile: path.join(cwd, ".onlyloops", "extensions"), source: "project" });
      }
      for (const p of this.options.projectPaths ?? []) {
        if (p.trim()) skippedRoots.push({ dirOrFile: path.resolve(p), source: "project", declaredDirectly: true });
      }
      const skipped = collectExtensionsFromRoots(skippedRoots);
      if (skipped.length > 0) {
        diagnostics.push({
          level: "warning",
          path: path.join(cwd, ".onlyloops", "extensions"),
          message: trust.error
            ? `Skipped ${skipped.length} project extension(s) because the trust store could not be read`
            : `Skipped ${skipped.length} project extension(s) in untrusted workspace; run "onlyloops trust allow" or pass --approve / --allow-project-extensions to load them`,
        });
      }
    }

    const candidates = discoverExtensionPaths(this.options);

    for (const candidate of candidates) {
      try {
        const mtimeMs = Math.floor(fs.statSync(candidate.path).mtimeMs);
        reloadSequence += 1;
        const specifier = `${pathToFileURL(candidate.path).href}?onlyloops_reload=${mtimeMs}-${reloadSequence}`;
        const imported = (await import(specifier)) as Record<string, unknown>;
        const exported = imported.default ?? imported.createExtension ?? imported.extension;

        if (exported === undefined) {
          diagnostics.push({
            level: "error",
            path: candidate.path,
            message: "Extension must export a default factory/object or named createExtension",
          });
          continue;
        }

        const builder = createExtensionApiBuilder(
          { cwd, onlyloopsHome, extensionPath: candidate.path },
          defaultExtensionName(candidate.path),
        );
        const resolved =
          typeof exported === "function"
            ? await (exported as ExtensionFactory)(builder.api)
            : exported;

        const apiBuilt = builder.build();
        const ext = normalizeExtensionResult(resolved, apiBuilt, candidate.path, candidate.source, diagnostics);
        if (!ext) continue;
        loaded.push(ext);

        for (const cmd of ext.commands) {
          if (commandMap.has(cmd.name)) {
            diagnostics.push({
              level: "warning",
              path: candidate.path,
              message: `Command "/${cmd.name}" from extension "${ext.name}" overrides an earlier command`,
            });
          }
          commandMap.set(cmd.name, cmd);
        }
      } catch (error) {
        diagnostics.push({
          level: "error",
          path: candidate.path,
          message: `Failed to load extension: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }

    this.extensions = loaded;
    this.diagnostics = [];
    for (const d of diagnostics) this.recordDiagnostic(d);
    this.commandMap = commandMap;
    this.hasLoaded = true;
    this.loadGeneration += 1;
    return { extensions: this.getExtensions(), diagnostics: this.getDiagnostics() };
  }

  async reload(overrides?: Partial<Pick<ExtensionDiscoveryOptions, "paths" | "projectPaths" | "defaultProjectTrust">>): Promise<ExtensionLoadResult> {
    if (overrides) {
      if ("paths" in overrides) this.options.paths = overrides.paths;
      if ("projectPaths" in overrides) this.options.projectPaths = overrides.projectPaths;
      if ("defaultProjectTrust" in overrides) this.options.defaultProjectTrust = overrides.defaultProjectTrust;
    }
    return this.load();
  }

  async dispose(): Promise<void> {
    this.hasLoaded = false;
    const previous = this.extensions.splice(0);
    this.commandMap.clear();
    for (const ext of previous) {
      if (!ext.dispose) continue;
      try {
        await ext.dispose();
      } catch {
        /* isolate disposal errors */
      }
    }
  }

  async runCommand(
    input: string,
    ctx: Omit<ExtensionCommandContext, "registry">,
  ): Promise<{ handled: boolean; output?: string }> {
    const trimmed = input.trim();
    if (!trimmed.startsWith("/")) return { handled: false };
    const rest = trimmed.slice(1);
    const spaceIdx = rest.search(/\s/);
    const cmdName = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).trim();
    if (!cmdName) return { handled: false };
    const cmd = this.commandMap.get(cmdName);
    if (!cmd) return { handled: false };
    const args = spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1).trim();
    const result = await cmd.run(args, { ...ctx, registry: this });
    return { handled: true, output: typeof result === "string" ? result : undefined };
  }
}

export async function loadExtensions(options: ExtensionDiscoveryOptions = {}): Promise<{
  registry: ExtensionRegistry;
  extensions: LoadedExtension[];
  diagnostics: ExtensionDiagnostic[];
}> {
  const registry = new ExtensionRegistry(options);
  const { extensions, diagnostics } = await registry.load();
  return { registry, extensions, diagnostics };
}

export * from "./host.js";
