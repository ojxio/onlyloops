import { CODEX_URL } from "./codex-login.js";
import type { ModelSpec, ProviderApi } from "../../core/types.js";

export interface BuiltinProviderDefinition {
  id: string;
  aliases?: string[];
  name: string;
  api: ProviderApi;
  baseUrl: string;
  envVars: string[];
  /** Env vars that represent OAuth/Bearer auth instead of x-api-key (e.g. ANTHROPIC_OAUTH_TOKEN). */
  bearerEnvVars?: string[];
  defaultHeaders?: Record<string, string>;
  supportsOAuth?: boolean;
  oauthMethods?: Array<"oauth" | "device">;
  oauthDefaults?: {
    tokenUrl?: string;
    clientId?: string;
    tokenEncoding?: "form" | "json";
  };
  models: ModelSpec[];
  defaultModel: string;
}

export const CLAUDE_OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
export const CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
export const OPENAI_CODEX_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
export const OPENAI_CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

const COPILOT_DEFAULT_HEADERS: Record<string, string> = {
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
};

/**
 * Curated Pi-aligned built-in provider registry.
 * Providers only become active when backed by auth.json, an env var, or an explicit models.json entry.
 */
export const BUILTIN_PROVIDERS: readonly BuiltinProviderDefinition[] = [
  {
    id: "openai",
    name: "OpenAI",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    envVars: ["OPENAI_API_KEY"],
    models: [
      { id: "gpt-5", name: "GPT-5", reasoning: true, input: ["text", "image"], contextWindow: 400_000, maxOutputTokens: 128_000, cost: { input: 1.25, output: 10, cacheRead: 0.125 } },
      { id: "gpt-5.4", name: "GPT-5.4", reasoning: true, input: ["text", "image"], contextWindow: 400_000, maxOutputTokens: 128_000, cost: { input: 2.5, output: 15, cacheRead: 0.25 } },
      { id: "gpt-5-mini", name: "GPT-5 Mini", reasoning: true, input: ["text", "image"], contextWindow: 400_000, maxOutputTokens: 128_000, cost: { input: 0.25, output: 2, cacheRead: 0.025 } },
      { id: "o3", name: "o3", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxOutputTokens: 100_000, cost: { input: 2, output: 8, cacheRead: 0.5 } },
      { id: "o4-mini", name: "o4-mini", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxOutputTokens: 100_000, cost: { input: 1.1, output: 4.4, cacheRead: 0.275 } },
    ],
    defaultModel: "gpt-5",
  },
  {
    id: "openai-codex",
    aliases: ["codex", "chatgpt"],
    name: "OpenAI Codex (ChatGPT Subscription)",
    api: "openai-responses",
    baseUrl: CODEX_URL,
    envVars: [],
    supportsOAuth: true,
    oauthMethods: ["oauth", "device"],
    oauthDefaults: {
      tokenUrl: OPENAI_CODEX_OAUTH_TOKEN_URL,
      clientId: OPENAI_CODEX_OAUTH_CLIENT_ID,
      tokenEncoding: "form",
    },
    models: [
      { id: "gpt-5-codex", name: "GPT-5 Codex", reasoning: true, input: ["text", "image"], contextWindow: 400_000, maxOutputTokens: 128_000 },
      { id: "gpt-5.1-codex", name: "GPT-5.1 Codex", reasoning: true, input: ["text", "image"], contextWindow: 400_000, maxOutputTokens: 128_000 },
      { id: "gpt-5.2-codex", name: "GPT-5.2 Codex", reasoning: true, input: ["text", "image"], contextWindow: 400_000, maxOutputTokens: 128_000 },
      { id: "gpt-5.4", name: "GPT-5.4", reasoning: true, input: ["text", "image"], contextWindow: 400_000, maxOutputTokens: 128_000 },
    ],
    defaultModel: "gpt-5-codex",
  },
  {
    id: "anthropic",
    aliases: ["claude"],
    name: "Anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    envVars: ["ANTHROPIC_API_KEY"],
    bearerEnvVars: ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"],
    supportsOAuth: true,
    oauthMethods: ["oauth"],
    oauthDefaults: {
      tokenUrl: CLAUDE_OAUTH_TOKEN_URL,
      clientId: CLAUDE_OAUTH_CLIENT_ID,
      tokenEncoding: "json",
    },
    models: [
      { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxOutputTokens: 64_000, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
      { id: "claude-opus-4-5", name: "Claude Opus 4.5", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxOutputTokens: 64_000, cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } },
      { id: "claude-opus-4-6", name: "Claude Opus 4.6", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxOutputTokens: 128_000, forceAdaptiveThinking: true, cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } },
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxOutputTokens: 64_000, cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } },
    ],
    defaultModel: "claude-sonnet-4-5",
  },
  {
    id: "google",
    aliases: ["gemini"],
    name: "Google Gemini",
    api: "google-gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    models: [
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", reasoning: true, input: ["text", "image"], contextWindow: 1_000_000, maxOutputTokens: 65_536, cost: { input: 1.25, output: 10, cacheRead: 0.31 } },
      { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", reasoning: true, input: ["text", "image"], contextWindow: 1_000_000, maxOutputTokens: 65_536, cost: { input: 0.3, output: 2.5, cacheRead: 0.075 } },
    ],
    defaultModel: "gemini-2.5-pro",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    api: "openai-chat",
    baseUrl: "https://openrouter.ai/api/v1",
    envVars: ["OPENROUTER_API_KEY"],
    supportsOAuth: true,
    oauthMethods: ["oauth"],
    models: [
      { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5 (OpenRouter)", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxOutputTokens: 64_000 },
      { id: "openai/gpt-5", name: "GPT-5 (OpenRouter)", reasoning: true, input: ["text", "image"], contextWindow: 400_000, maxOutputTokens: 128_000 },
    ],
    defaultModel: "anthropic/claude-sonnet-4.5",
  },
  {
    id: "github-copilot",
    aliases: ["copilot"],
    name: "GitHub Copilot",
    api: "openai-chat",
    baseUrl: "https://api.individual.githubcopilot.com",
    envVars: ["COPILOT_GITHUB_TOKEN"],
    defaultHeaders: COPILOT_DEFAULT_HEADERS,
    supportsOAuth: true,
    oauthMethods: ["device"],
    models: [
      { id: "gpt-4o", name: "GPT-4o (Copilot)", input: ["text", "image"], contextWindow: 128_000, maxOutputTokens: 16_384 },
      { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5 (Copilot)", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxOutputTokens: 64_000 },
    ],
    defaultModel: "claude-sonnet-4.5",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    api: "openai-chat",
    baseUrl: "https://api.deepseek.com/v1",
    envVars: ["DEEPSEEK_API_KEY"],
    models: [
      { id: "deepseek-chat", name: "DeepSeek Chat", contextWindow: 128_000, maxOutputTokens: 8_192, cost: { input: 0.27, output: 1.1, cacheRead: 0.07 } },
      { id: "deepseek-reasoner", name: "DeepSeek Reasoner", reasoning: true, contextWindow: 128_000, maxOutputTokens: 64_000, cost: { input: 0.55, output: 2.19, cacheRead: 0.14 } },
    ],
    defaultModel: "deepseek-chat",
  },
  {
    id: "xai",
    name: "xAI",
    api: "openai-chat",
    baseUrl: "https://api.x.ai/v1",
    envVars: ["XAI_API_KEY"],
    models: [
      { id: "grok-4", name: "Grok 4", reasoning: true, input: ["text", "image"], contextWindow: 256_000, maxOutputTokens: 32_768 },
      { id: "grok-3", name: "Grok 3", contextWindow: 131_072, maxOutputTokens: 16_384 },
    ],
    defaultModel: "grok-4",
  },
  {
    id: "groq",
    name: "Groq",
    api: "openai-chat",
    baseUrl: "https://api.groq.com/openai/v1",
    envVars: ["GROQ_API_KEY"],
    models: [
      { id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B", contextWindow: 128_000, maxOutputTokens: 32_768 },
    ],
    defaultModel: "llama-3.3-70b-versatile",
  },
  {
    id: "mistral",
    name: "Mistral",
    api: "openai-chat",
    baseUrl: "https://api.mistral.ai/v1",
    envVars: ["MISTRAL_API_KEY"],
    models: [
      { id: "mistral-large-latest", name: "Mistral Large", contextWindow: 128_000, maxOutputTokens: 16_384 },
      { id: "codestral-latest", name: "Codestral", contextWindow: 256_000, maxOutputTokens: 16_384 },
    ],
    defaultModel: "mistral-large-latest",
  },
  {
    id: "moonshot",
    name: "Moonshot AI",
    api: "openai-chat",
    baseUrl: "https://api.moonshot.ai/v1",
    envVars: ["MOONSHOT_API_KEY"],
    models: [{ id: "kimi-k2", name: "Kimi K2", contextWindow: 256_000, maxOutputTokens: 32_768 }],
    defaultModel: "kimi-k2",
  },
  {
    id: "kimi-coding",
    name: "Kimi For Coding",
    api: "anthropic-messages",
    baseUrl: "https://api.kimi.com/coding",
    envVars: ["KIMI_API_KEY"],
    models: [{ id: "kimi-for-coding", name: "Kimi For Coding", reasoning: true, contextWindow: 256_000, maxOutputTokens: 32_768 }],
    defaultModel: "kimi-for-coding",
  },
  {
    id: "minimax",
    name: "MiniMax",
    api: "anthropic-messages",
    baseUrl: "https://api.minimax.io/anthropic",
    envVars: ["MINIMAX_API_KEY"],
    models: [{ id: "MiniMax-M2", name: "MiniMax M2", reasoning: true, contextWindow: 200_000, maxOutputTokens: 64_000 }],
    defaultModel: "MiniMax-M2",
  },
  {
    id: "minimax-cn",
    name: "MiniMax (China)",
    api: "anthropic-messages",
    baseUrl: "https://api.minimaxi.com/anthropic",
    envVars: ["MINIMAX_CN_API_KEY"],
    models: [{ id: "MiniMax-M2", name: "MiniMax M2 (CN)", reasoning: true, contextWindow: 200_000, maxOutputTokens: 64_000 }],
    defaultModel: "MiniMax-M2",
  },
  {
    id: "zai",
    name: "Z.AI Coding Plan (Global)",
    api: "openai-chat",
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    envVars: ["ZAI_API_KEY"],
    models: [{ id: "glm-4.7", name: "GLM-4.7", reasoning: true, contextWindow: 128_000, maxOutputTokens: 16_384 }],
    defaultModel: "glm-4.7",
  },
  {
    id: "zai-coding-cn",
    name: "Z.AI Coding Plan (China)",
    api: "openai-chat",
    baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
    envVars: ["ZAI_CODING_CN_API_KEY"],
    models: [{ id: "glm-4.7", name: "GLM-4.7 (CN)", reasoning: true, contextWindow: 128_000, maxOutputTokens: 16_384 }],
    defaultModel: "glm-4.7",
  },
  {
    id: "ollama",
    name: "Ollama (Local)",
    api: "openai-chat",
    baseUrl: "http://localhost:11434/v1",
    envVars: [],
    models: [],
    defaultModel: "",
  },
];

export function findBuiltinProvider(idOrAlias: string): BuiltinProviderDefinition | undefined {
  const key = idOrAlias.trim().toLowerCase();
  if (!key) return undefined;
  return BUILTIN_PROVIDERS.find((p) => p.id === key || p.aliases?.includes(key));
}

export function canonicalizeProviderId(idOrAlias: string): string {
  const builtin = findBuiltinProvider(idOrAlias);
  return builtin ? builtin.id : idOrAlias.trim();
}
