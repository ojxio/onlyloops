import { randomUUID } from "node:crypto";
import os from "node:os";
import type { ReasoningEffort } from "../../core/types.js";
import fs from "node:fs";
import path from "node:path";
import type { DefaultProjectTrust } from "../extensions/trust.js";
import type { SandboxMode } from "../sandbox-guard/sandbox.js";
import { resolveOnlyloopsHome, type UserInstructionsOptions } from "./index.js";

export interface OnlyloopsSettings {
  model?: string;
  provider?: string;
  reasoningEffort?: ReasoningEffort;
  sandbox?: SandboxMode;
  allowNetwork?: boolean;
  maxTurns?: number;
  contextWindow?: number;
  promptCacheKey?: string;
  sessionsDir?: string;
  loadUserInstructions?: boolean;
  loadProjectInstructions?: boolean;
  memorySearch?: boolean;
  builtinSkills?: boolean;
  mcpConfig?: string;
  mcpOAuthTokens?: string;
  /** User-global default trust policy for repository-local extensions ("ask" | "always" | "never"). Ignored in project settings. */
  defaultProjectTrust?: DefaultProjectTrust;
  /** Extra extension file/directory paths to load. Project-declared entries are gated by project trust. */
  extensions?: string[];
}

export interface LoadSettingsOptions extends Pick<UserInstructionsOptions, "onlyloopsHome" | "homeDir" | "env"> {
  cwd?: string;
}

export interface LoadedOnlyloopsSettings {
  settings: OnlyloopsSettings;
  userPath: string;
  projectPath?: string;
  /** Present when either effective routing key comes from project settings. */
  projectDefaultsPath?: string;
  loadedPaths: string[];
  /** Resolved extension paths declared in user-global `~/.onlyloops/settings.json`. */
  userExtensions: string[];
  /** Resolved extension paths declared in project `<cwd>/.onlyloops/settings.json` (trust-gated). */
  projectExtensions: string[];
}

export function resolveUserSettingsPath(
  options: Pick<UserInstructionsOptions, "onlyloopsHome" | "homeDir" | "env"> = {},
): string {
  return path.join(resolveOnlyloopsHome(options), "settings.json");
}

export function resolveProjectSettingsPath(cwd: string): string {
  return path.join(path.resolve(cwd), ".onlyloops", "settings.json");
}

function resolveExtensionSettingPath(raw: string, baseDir: string, homeDir: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseDir, trimmed);
}

function settingId(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function readSettingsFile(
  filePath: string,
  scope: "user" | "project",
  baseDir: string,
  homeDir: string,
): OnlyloopsSettings | undefined {
  let raw: string;
  try {
    if (!fs.statSync(filePath).isFile()) return undefined;
    raw = fs.readFileSync(filePath, "utf-8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const out: OnlyloopsSettings = {};

  // Resolve aliases per file so legacy project settings still override user defaults.
  function readDefault(key: "defaultModel" | "defaultProvider", legacy: "model" | "provider") {
    const previous = settingId(obj[legacy]);
    const next = settingId(obj[key]);
    if (previous && next && previous !== next) {
      console.warn(`Conflicting ${legacy} and ${key} in ${filePath}. Keeping ${legacy}. Remove ${legacy} to use ${key}.`);
    }
    return previous ?? next;
  }
  const model = readDefault("defaultModel", "model");
  const provider = readDefault("defaultProvider", "provider");
  if (model) out.model = model;
  if (provider) out.provider = provider;
  if (obj.reasoningEffort === "off" || obj.reasoningEffort === "minimal" || obj.reasoningEffort === "low" || obj.reasoningEffort === "medium" || obj.reasoningEffort === "high" || obj.reasoningEffort === "xhigh") {
    out.reasoningEffort = obj.reasoningEffort;
  }
  if (obj.sandbox === "off" || obj.sandbox === "workspace-write" || obj.sandbox === "read-only") {
    out.sandbox = obj.sandbox;
  }
  if (typeof obj.allowNetwork === "boolean") out.allowNetwork = obj.allowNetwork;
  if (typeof obj.maxTurns === "number" && Number.isInteger(obj.maxTurns) && obj.maxTurns > 0) {
    out.maxTurns = obj.maxTurns;
  }
  if (typeof obj.contextWindow === "number" && Number.isInteger(obj.contextWindow) && obj.contextWindow > 0) {
    out.contextWindow = obj.contextWindow;
  }
  if (typeof obj.promptCacheKey === "string" && obj.promptCacheKey.trim()) {
    out.promptCacheKey = obj.promptCacheKey.trim();
  }
  if (typeof obj.sessionsDir === "string" && obj.sessionsDir.trim()) {
    out.sessionsDir = obj.sessionsDir.trim();
  }
  if (typeof obj.loadUserInstructions === "boolean") out.loadUserInstructions = obj.loadUserInstructions;
  if (typeof obj.loadProjectInstructions === "boolean") out.loadProjectInstructions = obj.loadProjectInstructions;
  if (typeof obj.memorySearch === "boolean") out.memorySearch = obj.memorySearch;
  if (typeof obj.builtinSkills === "boolean") out.builtinSkills = obj.builtinSkills;
  if (typeof obj.mcpConfig === "string" && obj.mcpConfig.trim()) out.mcpConfig = obj.mcpConfig.trim();
  if (typeof obj.mcpOAuthTokens === "string" && obj.mcpOAuthTokens.trim()) {
    out.mcpOAuthTokens = obj.mcpOAuthTokens.trim();
  }
  // Security boundary: defaultProjectTrust is strictly user-global (never honor it from untrusted repo settings).
  if (
    scope === "user" &&
    (obj.defaultProjectTrust === "ask" || obj.defaultProjectTrust === "always" || obj.defaultProjectTrust === "never")
  ) {
    out.defaultProjectTrust = obj.defaultProjectTrust;
  }
  if (Array.isArray(obj.extensions)) {
    const extPaths = obj.extensions
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => resolveExtensionSettingPath(item, baseDir, homeDir));
    if (extPaths.length > 0) out.extensions = extPaths;
  }
  return out;
}

/**
 * Load merged user (`~/.onlyloops/settings.json`) and project (`<cwd>/.onlyloops/settings.json`) settings.
 * Precedence: project settings override user settings; callers apply CLI flags on top.
 * `defaultProjectTrust` is strictly user-global, and `projectExtensions` is returned separately so
 * callers can gate project-declared extensions behind project trust.
 */
export function loadOnlyloopsSettings(options: LoadSettingsOptions = {}): LoadedOnlyloopsSettings {
  const homeDir = options.homeDir ?? os.homedir();
  const userPath = resolveUserSettingsPath(options);
  const projectPath = options.cwd ? resolveProjectSettingsPath(options.cwd) : undefined;
  const loadedPaths: string[] = [];

  const user = readSettingsFile(userPath, "user", path.dirname(userPath), homeDir);
  if (user) loadedPaths.push(userPath);

  const sameFile = projectPath && path.resolve(projectPath) === path.resolve(userPath);
  const project =
    projectPath && !sameFile && options.cwd
      ? readSettingsFile(projectPath, "project", path.resolve(options.cwd), homeDir)
      : undefined;
  if (project && projectPath) loadedPaths.push(projectPath);

  const userExtensions = user?.extensions ?? [];
  const projectExtensions = project?.extensions ?? [];
  const merged: OnlyloopsSettings = { ...(user ?? {}), ...(project ?? {}) };
  if (user?.defaultProjectTrust !== undefined) {
    merged.defaultProjectTrust = user.defaultProjectTrust;
  }
  if (userExtensions.length > 0 || projectExtensions.length > 0) {
    merged.extensions = [...userExtensions, ...projectExtensions];
  }

  return {
    settings: merged,
    userPath,
    projectPath,
    projectDefaultsPath: project?.provider || project?.model ? projectPath : undefined,
    loadedPaths,
    userExtensions,
    projectExtensions,
  };
}

export function saveOnlyloopsSettings(settings: OnlyloopsSettings, filePath: string): void {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.${randomUUID()}.tmp`;
  const { model, provider, ...rest } = settings;
  const stored = { ...rest, defaultProvider: provider, defaultModel: model };
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(stored, null, 2) + "\n"); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, resolved);
  } finally { fs.rmSync(tmp, { force: true }); }
}
