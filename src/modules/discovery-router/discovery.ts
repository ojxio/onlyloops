import { isNativeAgentPlan } from "./agent-plan.js";
import os from "node:os";
import type { ProviderApi, ProviderConfig } from "../../core/types.js";
import {
  BUILTIN_PROVIDERS,
  canonicalizeProviderId,
  discoverOnlyloopsProviders,
  findBuiltinProvider,
} from "./models-config.js";
import { collectCachedConfigSecrets } from "./resolve-config-value.js";

export interface DiscoveryOptions {
  onlyloopsHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  customProviders?: ProviderConfig[];
  /** When true, eagerly evaluate `!command` config values during discovery (default: false — deferred to transport). */
  resolveCommands?: boolean;
}

export interface SanitizedProvider {
  id: string;
  name: string;
  source: ProviderConfig["source"];
  api: ProviderApi;
  baseUrl: string;
  authMode: ProviderConfig["authMode"];
  hasCredential: boolean;
  defaultModel?: string;
  modelCount: number;
  models: string[];
  priority: number;
}

/**
 * Pi-aligned provider registry discovery.
 * Resolves providers strictly from OnlyLoops's own `~/.onlyloops/{models,auth}.json`
 * and standard provider environment variables — using pure, unprefixed provider IDs
 * (`openai`, `anthropic`, `google`, or custom IDs from `models.json`).
 */
export function discoverLocalProviders(options: DiscoveryOptions = {}): ProviderConfig[] {
  const home = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const onlyloops = discoverOnlyloopsProviders({
    onlyloopsHome: options.onlyloopsHome,
    homeDir: home,
    env,
    resolveCommands: options.resolveCommands,
  });

  const onlyloopsCanonicalIds = new Set(
    onlyloops.providers.map((p) => canonicalizeProviderId(p.id).toLowerCase()),
  );
  const envProviders = discoverEnvProviders(env).filter(
    (p) => !onlyloopsCanonicalIds.has(canonicalizeProviderId(p.id).toLowerCase()),
  );

  const found: ProviderConfig[] = [
    ...(options.customProviders ?? []),
    ...onlyloops.providers,
    ...envProviders,
  ];

  const byId = new Map<string, ProviderConfig>();
  for (const p of found) {
    const prev = byId.get(p.id);
    if (!prev || p.priority > prev.priority) byId.set(p.id, p);
  }
  return [...byId.values()].sort((a, b) => b.priority - a.priority);
}

function hasAuthHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  return Object.entries(headers).some(([k, v]) => /auth|api-?key|token/i.test(k) && v.trim().length > 0);
}

export function sanitizeProviders(providers: ProviderConfig[]): SanitizedProvider[] {
  return providers.map((p) => ({
    id: p.id,
    name: p.name,
    source: p.source,
    api: p.api,
    baseUrl: p.baseUrl,
    authMode: p.authMode,
    hasCredential: Boolean(
      isNativeAgentPlan(p) ||
      p.oauth?.codexLoginFile || (p.apiKey && p.apiKey.length > 0) ||
        (p.apiKeyConfig && p.apiKeyConfig.length > 0) ||
        hasAuthHeader(p.headers) ||
        hasAuthHeader(p.headerConfigs),
    ),
    defaultModel: p.defaultModel,
    modelCount: p.models.length,
    models: p.models.map((m) => m.id),
    priority: p.priority,
  }));
}

export function collectKnownSecrets(providers: ProviderConfig[]): string[] {
  const secrets = new Set<string>();
  for (const p of providers) {
    if (p.apiKey && p.apiKey.length >= 8) secrets.add(p.apiKey);
    if (p.oauth?.refreshToken && p.oauth.refreshToken.length >= 8) secrets.add(p.oauth.refreshToken);
    if (p.headers) {
      for (const [k, v] of Object.entries(p.headers)) {
        if (/auth|key|token|secret/i.test(k) && v.length >= 8) secrets.add(v);
      }
    }
  }
  for (const cached of collectCachedConfigSecrets()) secrets.add(cached);
  return [...secrets];
}

function withPreferredDefaultModel(
  models: ProviderConfig["models"],
  preferred?: string,
): { models: ProviderConfig["models"]; defaultModel?: string } {
  const trimmed = preferred?.trim();
  if (!trimmed) return { models, defaultModel: models[0]?.id };
  const existing = models.find((m) => m.id === trimmed);
  if (existing) {
    return { models: [existing, ...models.filter((m) => m.id !== trimmed)], defaultModel: trimmed };
  }
  return { models: [{ id: trimmed }, ...models], defaultModel: trimmed };
}

function discoverEnvProviders(env: NodeJS.ProcessEnv): ProviderConfig[] {
  const results: ProviderConfig[] = [];

  if (env.OPENAI_API_KEY?.trim()) {
    const builtin = findBuiltinProvider("openai")!;
    const { models, defaultModel } = withPreferredDefaultModel(builtin.models, env.ONLYLOOPS_MODEL);
    results.push({
      id: "openai",
      name: "OpenAI",
      source: "env",
      api: env.OPENAI_API_MODE === "chat" ? "openai-chat" : "openai-responses",
      baseUrl: (env.OPENAI_BASE_URL || builtin.baseUrl).replace(/\/+$/, ""),
      apiKey: env.OPENAI_API_KEY.trim(),
      authMode: "api_key",
      models,
      defaultModel: defaultModel ?? builtin.defaultModel,
      priority: 60,
    });
  }

  const anthropicKey = env.ANTHROPIC_API_KEY?.trim();
  const anthropicBearer = !anthropicKey ? (env.ANTHROPIC_OAUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN)?.trim() : undefined;
  if (anthropicKey || anthropicBearer) {
    const builtin = findBuiltinProvider("anthropic")!;
    const { models, defaultModel } = withPreferredDefaultModel(builtin.models, env.ANTHROPIC_MODEL);
    results.push({
      id: "anthropic",
      name: "Anthropic",
      source: "env",
      api: "anthropic-messages",
      baseUrl: (env.ANTHROPIC_BASE_URL || builtin.baseUrl).replace(/\/+$/, ""),
      apiKey: (anthropicKey || anthropicBearer)!,
      authMode: anthropicKey ? "api_key" : "oauth",
      models,
      defaultModel: defaultModel ?? builtin.defaultModel,
      priority: 60,
    });
  }

  const geminiKey = (env.GEMINI_API_KEY || env.GOOGLE_API_KEY)?.trim();
  if (geminiKey) {
    const builtin = findBuiltinProvider("google")!;
    const { models, defaultModel } = withPreferredDefaultModel(builtin.models, env.GEMINI_MODEL);
    results.push({
      id: "google",
      name: "Google Gemini",
      source: "env",
      api: "google-gemini",
      baseUrl: (env.GEMINI_BASE_URL || builtin.baseUrl).replace(/\/+$/, ""),
      apiKey: geminiKey,
      authMode: "api_key",
      models,
      defaultModel: defaultModel ?? builtin.defaultModel,
      priority: 60,
    });
  }

  if (env.OPENROUTER_API_KEY?.trim()) {
    const builtin = findBuiltinProvider("openrouter")!;
    results.push({
      id: "openrouter",
      name: builtin.name,
      source: "env",
      api: builtin.api,
      baseUrl: builtin.baseUrl,
      apiKey: env.OPENROUTER_API_KEY.trim(),
      authMode: "api_key",
      models: builtin.models,
      defaultModel: builtin.defaultModel || builtin.models[0]?.id,
      headers: builtin.defaultHeaders,
      priority: 55,
    });
  }

  const handledIds = new Set(["openai", "anthropic", "google", "openrouter"]);
  for (const def of BUILTIN_PROVIDERS) {
    if (handledIds.has(def.id)) continue;
    for (const varName of def.envVars) {
      const key = env[varName]?.trim();
      if (!key) continue;
      results.push({
        id: def.id,
        name: def.name,
        source: "env",
        api: def.api,
        baseUrl: def.baseUrl,
        apiKey: key,
        authMode: "api_key",
        models: def.models,
        defaultModel: def.defaultModel || def.models[0]?.id,
        headers: def.defaultHeaders,
        priority: 55,
      });
      break;
    }
  }

  return results;
}
