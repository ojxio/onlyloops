import { AGENT_PLAN_URL } from "./agent-plan.js";
import fs from "node:fs";
import path from "node:path";
import type {
  ModelCompatSpec,
  ModelCostSpec,
  ModelSpec,
  ProviderApi,
  ProviderConfig,
  ReasoningEffort,
} from "../../core/types.js";
import { resolveOnlyloopsHome, type UserInstructionsOptions } from "../user-instructions/index.js";
import {
  formatSafeJsonParseError,
  readAuthStoreFile,
  resolveAuthStorePath,
  type AuthCredential,
  type AuthStorageData,
} from "./auth-storage.js";
import {
  isCommandConfigValue,
  partitionConfigHeaders,
  resolveConfigValue,
} from "./resolve-config-value.js";

import {
  BUILTIN_PROVIDERS,
  canonicalizeProviderId,
  CLAUDE_OAUTH_CLIENT_ID,
  CLAUDE_OAUTH_TOKEN_URL,
  findBuiltinProvider,
  OPENAI_CODEX_OAUTH_CLIENT_ID,
  OPENAI_CODEX_OAUTH_TOKEN_URL,
  type BuiltinProviderDefinition,
} from "./builtin-providers.js";

export {
  BUILTIN_PROVIDERS,
  canonicalizeProviderId,
  CLAUDE_OAUTH_CLIENT_ID,
  CLAUDE_OAUTH_TOKEN_URL,
  findBuiltinProvider,
  OPENAI_CODEX_OAUTH_CLIENT_ID,
  OPENAI_CODEX_OAUTH_TOKEN_URL,
  type BuiltinProviderDefinition,
};

export interface ModelsConfigDiagnostic {
  level: "error" | "warning";
  path: string;
  message: string;
}

export interface RawModelsConfig {
  $schema?: string;
  providers: Record<string, Record<string, unknown>>;
}

export interface LoadedModelsConfig {
  path: string;
  exists: boolean;
  config?: RawModelsConfig;
  diagnostics: ModelsConfigDiagnostic[];
}

export interface ModelsConfigOptions extends Pick<UserInstructionsOptions, "onlyloopsHome" | "homeDir" | "env"> {
  modelsPath?: string;
  authPath?: string;
  resolveCommands?: boolean;
}

export function resolveModelsConfigPath(options: ModelsConfigOptions = {}): string {
  if (options.modelsPath?.trim()) return path.resolve(options.modelsPath);
  return path.join(resolveOnlyloopsHome(options), "models.json");
}

/**
 * Strip `//` and `/* ... *\/` comments from JSONC while preserving string literals.
 */
export function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i++;
      if (i < input.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export function normalizeProviderApi(raw: unknown): ProviderApi | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const s = raw.trim().toLowerCase();
  if (s === "anthropic-messages" || s.includes("anthropic")) return "anthropic-messages";
  if (s === "google-gemini" || s === "google-generative-ai" || s.includes("gemini")) return "google-gemini";
  if (s === "openai-responses" || s.includes("responses")) return "openai-responses";
  if (s === "openai-chat" || s === "openai-completions" || s.includes("chat") || s.includes("completions")) {
    return "openai-chat";
  }
  return undefined;
}

function parseCostSpec(raw: unknown): ModelCostSpec | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.input !== "number" || !Number.isFinite(o.input)) return undefined;
  if (typeof o.output !== "number" || !Number.isFinite(o.output)) return undefined;
  const out: ModelCostSpec = { input: o.input, output: o.output };
  if (typeof o.cacheRead === "number" && Number.isFinite(o.cacheRead)) out.cacheRead = o.cacheRead;
  if (typeof o.cacheWrite === "number" && Number.isFinite(o.cacheWrite)) out.cacheWrite = o.cacheWrite;
  return out;
}

function parseCompatSpec(raw: unknown): ModelCompatSpec | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const out: ModelCompatSpec = {};
  if (typeof o.forceAdaptiveThinking === "boolean") out.forceAdaptiveThinking = o.forceAdaptiveThinking;
  if (typeof o.supportsTemperature === "boolean") out.supportsTemperature = o.supportsTemperature;
  if (typeof o.allowEmptySignature === "boolean") out.allowEmptySignature = o.allowEmptySignature;
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseThinkingLevelMap(raw: unknown): Partial<Record<ReasoningEffort | "max", string | null>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const allowed = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  const out: Partial<Record<ReasoningEffort | "max", string | null>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowed.has(k)) continue;
    if (v === null || typeof v === "string") {
      out[k as ReasoningEffort | "max"] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseRawStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parsePiModelEntry(
  entry: unknown,
  opts: {
    providerCompat?: ModelCompatSpec;
    env?: NodeJS.ProcessEnv;
    providerEnv?: Record<string, string>;
    cacheScope?: string;
    allowCommand?: boolean;
  } = {},
): ModelSpec | undefined {
  if (typeof entry === "string" && entry.trim()) return { id: entry.trim() };
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const o = entry as Record<string, unknown>;
  const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : typeof o.name === "string" && o.name.trim() ? o.name.trim() : "";
  if (!id) return undefined;

  const compat = { ...opts.providerCompat, ...parseCompatSpec(o.compat) };
  const hasCompat = Object.keys(compat).length > 0;
  const rawHeaders = parseRawStringRecord(o.headers);
  const { headers, headerConfigs } = partitionConfigHeaders(rawHeaders, {
    env: opts.env,
    providerEnv: opts.providerEnv,
    cacheScope: opts.cacheScope,
    allowCommand: opts.allowCommand,
  });
  const input = Array.isArray(o.input)
    ? (o.input.filter((v): v is "text" | "image" => v === "text" || v === "image"))
    : undefined;

  return {
    id,
    name: typeof o.name === "string" && o.name.trim() ? o.name.trim() : undefined,
    api: normalizeProviderApi(o.api),
    baseUrl: typeof o.baseUrl === "string" && o.baseUrl.trim() ? o.baseUrl.trim().replace(/\/+$/, "") : undefined,
    reasoning: typeof o.reasoning === "boolean" ? o.reasoning : undefined,
    input: input && input.length > 0 ? input : undefined,
    contextWindow:
      typeof o.contextWindow === "number" && o.contextWindow > 0
        ? o.contextWindow
        : typeof o.context_window === "number" && o.context_window > 0
          ? o.context_window
          : undefined,
    maxOutputTokens:
      typeof o.maxTokens === "number" && o.maxTokens > 0
        ? o.maxTokens
        : typeof o.max_output_tokens === "number" && o.max_output_tokens > 0
          ? o.max_output_tokens
          : undefined,
    cost: parseCostSpec(o.cost),
    headers,
    headerConfigs,
    forceAdaptiveThinking: typeof compat.forceAdaptiveThinking === "boolean" ? compat.forceAdaptiveThinking : undefined,
    compat: hasCompat ? compat : undefined,
    thinkingLevelMap: parseThinkingLevelMap(o.thinkingLevelMap),
  };
}

function applyModelOverride(
  base: ModelSpec,
  overrideRaw: unknown,
  opts: { env?: NodeJS.ProcessEnv; providerEnv?: Record<string, string>; cacheScope?: string; allowCommand?: boolean },
): ModelSpec {
  if (!overrideRaw || typeof overrideRaw !== "object" || Array.isArray(overrideRaw)) return base;
  const o = overrideRaw as Record<string, unknown>;
  const compatPatch = parseCompatSpec(o.compat);
  const mergedCompat = compatPatch ? { ...base.compat, ...compatPatch } : base.compat;
  const rawHeaders = parseRawStringRecord(o.headers);
  const { headers, headerConfigs } = partitionConfigHeaders(rawHeaders, opts);
  const costPatch = o.cost && typeof o.cost === "object" && !Array.isArray(o.cost)
    ? (o.cost as Record<string, unknown>)
    : undefined;
  let mergedCost = base.cost;
  if (costPatch) {
    const input = typeof costPatch.input === "number" ? costPatch.input : base.cost?.input;
    const output = typeof costPatch.output === "number" ? costPatch.output : base.cost?.output;
    if (input !== undefined && output !== undefined) {
      mergedCost = {
        input,
        output,
        cacheRead: typeof costPatch.cacheRead === "number" ? costPatch.cacheRead : base.cost?.cacheRead,
        cacheWrite: typeof costPatch.cacheWrite === "number" ? costPatch.cacheWrite : base.cost?.cacheWrite,
      };
    }
  }
  const thinkingPatch = parseThinkingLevelMap(o.thinkingLevelMap);
  return {
    ...base,
    name: typeof o.name === "string" && o.name.trim() ? o.name.trim() : base.name,
    api: normalizeProviderApi(o.api) ?? base.api,
    baseUrl: typeof o.baseUrl === "string" && o.baseUrl.trim() ? o.baseUrl.trim().replace(/\/+$/, "") : base.baseUrl,
    reasoning: typeof o.reasoning === "boolean" ? o.reasoning : base.reasoning,
    contextWindow: typeof o.contextWindow === "number" && o.contextWindow > 0 ? o.contextWindow : base.contextWindow,
    maxOutputTokens: typeof o.maxTokens === "number" && o.maxTokens > 0 ? o.maxTokens : base.maxOutputTokens,
    cost: mergedCost,
    headers: headers ? { ...base.headers, ...headers } : base.headers,
    headerConfigs: headerConfigs ? { ...base.headerConfigs, ...headerConfigs } : base.headerConfigs,
    compat: mergedCompat,
    forceAdaptiveThinking:
      mergedCompat?.forceAdaptiveThinking !== undefined
        ? mergedCompat.forceAdaptiveThinking
        : base.forceAdaptiveThinking,
    thinkingLevelMap: thinkingPatch ? { ...base.thinkingLevelMap, ...thinkingPatch } : base.thinkingLevelMap,
  };
}

export function loadModelsConfigFile(filePath: string): LoadedModelsConfig {
  const diagnostics: ModelsConfigDiagnostic[] = [];
  if (!fs.existsSync(filePath)) {
    return { path: filePath, exists: false, diagnostics };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
  } catch (err) {
    diagnostics.push({
      level: "error",
      path: filePath,
      message: `Failed to read models.json "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    });
    return { path: filePath, exists: true, diagnostics };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(raw));
  } catch (err) {
    diagnostics.push({
      level: "error",
      path: filePath,
      message: `Invalid JSON in models.json "${filePath}": ${formatSafeJsonParseError(err)}`,
    });
    return { path: filePath, exists: true, diagnostics };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    diagnostics.push({ level: "error", path: filePath, message: "models.json root must be a JSON object" });
    return { path: filePath, exists: true, diagnostics };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.providers !== undefined && (typeof obj.providers !== "object" || obj.providers === null || Array.isArray(obj.providers))) {
    diagnostics.push({ level: "error", path: filePath, message: "models.json `providers` must be an object map" });
    return { path: filePath, exists: true, diagnostics };
  }
  const providers: Record<string, Record<string, unknown>> = {};
  for (const [pid, val] of Object.entries((obj.providers as Record<string, unknown>) ?? {})) {
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      diagnostics.push({ level: "warning", path: filePath, message: `Provider "${pid}" entry must be an object; skipped` });
      continue;
    }
    const cfg = val as Record<string, unknown>;
    const builtin = findBuiltinProvider(pid);
    if (!builtin) {
      const hasBaseUrl = typeof cfg.baseUrl === "string" && cfg.baseUrl.trim().length > 0;
      const hasApi = normalizeProviderApi(cfg.api) !== undefined ||
        (Array.isArray(cfg.models) && cfg.models.some((m) => m && typeof m === "object" && normalizeProviderApi((m as Record<string, unknown>).api) !== undefined));
      if (!hasBaseUrl) {
        diagnostics.push({ level: "error", path: filePath, message: `Custom provider "${pid}" is missing required "baseUrl"` });
        continue;
      }
      if (!hasApi) {
        diagnostics.push({ level: "warning", path: filePath, message: `Custom provider "${pid}" has no "api" field; defaulting to openai-chat` });
      }
    }
    providers[pid] = cfg;
  }
  return {
    path: filePath,
    exists: true,
    config: { $schema: typeof obj.$schema === "string" ? obj.$schema : undefined, providers },
    diagnostics,
  };
}

function resolveEnvAuthForBuiltin(
  builtin: BuiltinProviderDefinition,
  env: NodeJS.ProcessEnv,
  providerEnv?: Record<string, string>,
): { apiKey?: string; authMode: "api_key" | "oauth" | "none" } {
  const lookup = (name: string) => providerEnv?.[name] || env[name] || undefined;
  for (const v of builtin.envVars) {
    const val = lookup(v);
    if (val?.trim()) return { apiKey: val.trim(), authMode: "api_key" };
  }
  for (const v of builtin.bearerEnvVars ?? []) {
    const val = lookup(v);
    if (val?.trim()) return { apiKey: val.trim(), authMode: "oauth" };
  }
  return { authMode: "none" };
}

function resolveCredentialValue(
  rawValue: string | undefined,
  opts: { env: NodeJS.ProcessEnv; providerEnv?: Record<string, string>; cacheScope?: string; allowCommand: boolean },
): { apiKey?: string; apiKeyConfig?: string } {
  if (!rawValue || !rawValue.trim()) return {};
  const trimmed = rawValue.trim();
  if (isCommandConfigValue(trimmed) && !opts.allowCommand) {
    return { apiKeyConfig: trimmed };
  }
  const resolved = resolveConfigValue(trimmed, {
    env: opts.env,
    providerEnv: opts.providerEnv,
    cacheScope: opts.cacheScope,
    allowCommand: opts.allowCommand,
  });
  return resolved ? { apiKey: resolved } : {};
}

function mergeProviderModels(
  builtinModels: ModelSpec[],
  rawModels: unknown,
  rawOverrides: unknown,
  opts: {
    providerCompat?: ModelCompatSpec;
    env: NodeJS.ProcessEnv;
    providerEnv?: Record<string, string>;
    cacheScope?: string;
    allowCommand: boolean;
  },
): ModelSpec[] {
  const byId = new Map<string, ModelSpec>();
  for (const m of builtinModels) {
    const compat = opts.providerCompat ? { ...opts.providerCompat, ...m.compat } : m.compat;
    byId.set(m.id, {
      ...m,
      compat,
      forceAdaptiveThinking: compat?.forceAdaptiveThinking ?? m.forceAdaptiveThinking,
    });
  }
  if (rawOverrides && typeof rawOverrides === "object" && !Array.isArray(rawOverrides)) {
    for (const [mid, ov] of Object.entries(rawOverrides as Record<string, unknown>)) {
      const existing = byId.get(mid);
      if (existing) byId.set(mid, applyModelOverride(existing, ov, opts));
    }
  }
  if (Array.isArray(rawModels)) {
    for (const entry of rawModels) {
      const parsed = parsePiModelEntry(entry, opts);
      if (!parsed) continue;
      byId.set(parsed.id, parsed);
    }
  }
  return [...byId.values()];
}

export interface BuildPiProvidersParams {
  modelsConfig?: RawModelsConfig;
  authData: AuthStorageData;
  env: NodeJS.ProcessEnv;
  basePriority: number;
  allowCommand: boolean;
  includeBuiltinsFromAuth: boolean;
}

/**
 * Pi-aligned provider materializer for `~/.onlyloops/{models,auth}.json`.
 */
export function buildPiAlignedProviders(params: BuildPiProvidersParams): ProviderConfig[] {
  const {
    modelsConfig,
    authData,
    env,
    basePriority,
    allowCommand,
    includeBuiltinsFromAuth,
  } = params;

  interface ProviderBuildInput {
    effectiveId: string;
    rawConfigId: string;
    cfg?: Record<string, unknown>;
    builtin?: BuiltinProviderDefinition;
  }

  const byEffectiveId = new Map<string, ProviderBuildInput>();
  for (const [rawId, cfg] of Object.entries(modelsConfig?.providers ?? {})) {
    const builtin = findBuiltinProvider(rawId);
    const effectiveId = builtin ? builtin.id : rawId;
    const prev = byEffectiveId.get(effectiveId);
    // Prefer exact canonical key if both canonical ID and alias appear in models.json
    if (!prev || rawId === effectiveId) {
      byEffectiveId.set(effectiveId, { effectiveId, rawConfigId: rawId, cfg, builtin });
    }
  }
  if (includeBuiltinsFromAuth) {
    for (const authKey of Object.keys(authData)) {
      const builtin = findBuiltinProvider(authKey);
      if (builtin && !byEffectiveId.has(builtin.id)) {
        byEffectiveId.set(builtin.id, { effectiveId: builtin.id, rawConfigId: authKey, builtin });
      }
    }
  }

  const resolveAuthBinding = (
    effectiveId: string,
    rawConfigId: string,
    builtin?: BuiltinProviderDefinition,
  ): { authProviderId: string; authEntry?: AuthCredential } => {
    if (authData[effectiveId]) return { authProviderId: effectiveId, authEntry: authData[effectiveId] };
    if (rawConfigId !== effectiveId && authData[rawConfigId]) {
      return { authProviderId: rawConfigId, authEntry: authData[rawConfigId] };
    }
    if (builtin) {
      for (const key of Object.keys(authData)) {
        if (canonicalizeProviderId(key) === builtin.id) {
          return { authProviderId: key, authEntry: authData[key] };
        }
      }
    }
    return { authProviderId: effectiveId, authEntry: undefined };
  };

  const results: ProviderConfig[] = [];
  const plan = authData["agent-plan"];
  if (includeBuiltinsFromAuth && plan?.type === "agent_plan") {
    byEffectiveId.delete("agent-plan");
    results.push({
      id: "agent-plan", name: "Agent Plan", source: "onlyloops", api: "openai-chat",
      baseUrl: AGENT_PLAN_URL, authMode: "oauth", authProviderId: "agent-plan",
      models: plan.models, defaultModel: plan.models[0]?.id, priority: basePriority,
    });
  }
  for (const { effectiveId, rawConfigId, cfg, builtin } of byEffectiveId.values()) {
    const effectiveProviderId = effectiveId;
    const { authProviderId, authEntry } = resolveAuthBinding(effectiveId, rawConfigId, builtin);
    const cacheScope = authProviderId;
    const providerEnv = authEntry?.type === "api_key" ? authEntry.env : undefined;

    const oauthBaseUrl =
      authEntry?.type === "oauth" && typeof authEntry.baseUrl === "string" && authEntry.baseUrl.trim()
        ? authEntry.baseUrl.trim().replace(/\/+$/, "")
        : undefined;
    const cfgBaseUrl =
      typeof cfg?.baseUrl === "string" && cfg.baseUrl.trim()
        ? cfg.baseUrl.trim().replace(/\/+$/, "")
        : undefined;
    const baseUrl = cfgBaseUrl ?? oauthBaseUrl ?? builtin?.baseUrl ?? "";
    if (!baseUrl) continue;

    const api =
      normalizeProviderApi(cfg?.api) ??
      (Array.isArray(cfg?.models)
        ? cfg.models.map((m) => (m && typeof m === "object" ? normalizeProviderApi((m as Record<string, unknown>).api) : undefined)).find(Boolean)
        : undefined) ??
      builtin?.api ??
      "openai-chat";

    // Precedence (exact Pi semantics): auth.json > env var (built-in) > models.json apiKey > none
    let apiKey: string | undefined;
    let apiKeyConfig: string | undefined;
    let authMode: ProviderConfig["authMode"] = "none";
    let oauth: ProviderConfig["oauth"];

    if (authEntry?.type === "codex_cli") {
      if (effectiveId !== "openai-codex") continue;
      authMode = "oauth";
      oauth = { codexLoginFile: authEntry.file, accountId: authEntry.accountId };
    } else if (authEntry?.type === "oauth") {
      apiKey = authEntry.access || undefined;
      authMode = "oauth";
      const tokenUrl =
        typeof authEntry.tokenUrl === "string" && authEntry.tokenUrl.trim()
          ? authEntry.tokenUrl.trim()
          : builtin?.oauthDefaults?.tokenUrl;
      const clientId =
        typeof authEntry.clientId === "string" && authEntry.clientId.trim()
          ? authEntry.clientId.trim()
          : builtin?.oauthDefaults?.clientId;
      const tokenEncoding =
        authEntry.tokenEncoding === "json" || authEntry.tokenEncoding === "form"
          ? authEntry.tokenEncoding
          : builtin?.oauthDefaults?.tokenEncoding;
      oauth = {
        refreshToken: authEntry.refresh || undefined,
        expiresAtMs: authEntry.expires > 0 ? authEntry.expires : undefined,
        ...(tokenUrl ? { tokenUrl } : {}),
        ...(clientId ? { clientId } : {}),
        ...(tokenEncoding ? { tokenEncoding } : {}),
        ...(typeof authEntry.enterpriseDomain === "string" ? { enterpriseDomain: authEntry.enterpriseDomain } : {}),
        ...(typeof authEntry.accountId === "string" ? { accountId: authEntry.accountId } : {}),
      };
    } else if (authEntry?.type === "api_key" && authEntry.key) {
      const resolved = resolveCredentialValue(authEntry.key, { env, providerEnv, cacheScope, allowCommand });
      apiKey = resolved.apiKey;
      apiKeyConfig = resolved.apiKeyConfig;
      if (apiKey || apiKeyConfig) authMode = "api_key";
    }

    const hasExplicitAuthKey =
      authEntry?.type === "oauth" || Boolean(authEntry?.type === "api_key" && authEntry.key);

    if (!hasExplicitAuthKey && authMode === "none" && builtin) {
      const envAuth = resolveEnvAuthForBuiltin(builtin, env, providerEnv);
      if (envAuth.apiKey) {
        apiKey = envAuth.apiKey;
        authMode = envAuth.authMode;
      }
    }

    if (!hasExplicitAuthKey && authMode === "none" && typeof cfg?.apiKey === "string" && cfg.apiKey.trim()) {
      const resolved = resolveCredentialValue(cfg.apiKey, { env, providerEnv, cacheScope, allowCommand });
      apiKey = resolved.apiKey;
      apiKeyConfig = resolved.apiKeyConfig;
      if (apiKey || apiKeyConfig) authMode = "api_key";
    }

    const providerCompat = parseCompatSpec(cfg?.compat);
    const models = mergeProviderModels(builtin?.models ?? [], cfg?.models, cfg?.modelOverrides, {
      providerCompat,
      env,
      providerEnv,
      cacheScope,
      allowCommand,
    });

    if (authEntry?.type === "codex_cli" && !cfg?.models) {
      models.sort((a, b) => Number(b.id === "gpt-5.4") - Number(a.id === "gpt-5.4"));
    }
    const rawCfgHeaders = parseRawStringRecord(cfg?.headers);
    const mergedRawHeaders = builtin?.defaultHeaders || rawCfgHeaders
      ? { ...builtin?.defaultHeaders, ...rawCfgHeaders }
      : undefined;
    const { headers, headerConfigs } = partitionConfigHeaders(mergedRawHeaders, {
      env,
      providerEnv,
      cacheScope,
      allowCommand,
    });

    const authHeader = cfg?.authHeader === true ? true : undefined;
    const displayName =
      typeof cfg?.name === "string" && cfg.name.trim()
        ? cfg.name.trim()
        : builtin
          ? builtin.name
          : effectiveProviderId;

    const priorityBoost = api === "openai-responses" ? 5 : 0;
    results.push({
      id: effectiveProviderId,
      name: displayName,
      source: "onlyloops",
      api,
      baseUrl,
      apiKey,
      apiKeyConfig,
      authHeader,
      authProviderId,
      authEnv: providerEnv,
      authMode,
      oauth,
      models,
      defaultModel: models[0]?.id ?? (builtin?.defaultModel || undefined),
      headers,
      headerConfigs,
      priority: basePriority + priorityBoost,
    });
  }

  return results;
}

export function discoverOnlyloopsProviders(options: ModelsConfigOptions = {}): {
  providers: ProviderConfig[];
  modelsDiagnostics: ModelsConfigDiagnostic[];
  modelsPath: string;
  authPath: string;
} {
  const modelsPath = resolveModelsConfigPath(options);
  const authPath = resolveAuthStorePath(options);
  const loadedModels = loadModelsConfigFile(modelsPath);
  const authData = readAuthStoreFile(authPath);
  const env = options.env ?? process.env;
  const providers = buildPiAlignedProviders({
    modelsConfig: loadedModels.config,
    authData,
    env,
    basePriority: 100,
    allowCommand: options.resolveCommands === true,
    includeBuiltinsFromAuth: true,
  });
  return {
    providers,
    modelsDiagnostics: loadedModels.diagnostics,
    modelsPath,
    authPath,
  };
}

export function createStarterModelsJson(): string {
  return `${JSON.stringify(
    {
      $schema: "https://pi.dev/schemas/models.schema.json",
      providers: {
        "local-openai": {
          name: "Local OpenAI-Compatible Server",
          baseUrl: "http://127.0.0.1:11434/v1",
          api: "openai-completions",
          models: [
            {
              id: "qwen2.5-coder:32b",
              name: "Qwen 2.5 Coder 32B",
              reasoning: false,
              input: ["text"],
              contextWindow: 131072,
              maxTokens: 8192,
            },
          ],
        },
      },
    },
    null,
    2,
  )}\n`;
}
