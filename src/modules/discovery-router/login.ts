import crypto from "node:crypto";
import { AuthStorage, type AuthCredential, type AuthStorageOptions, type OAuthCredential } from "./auth-storage.js";
import {
  CLAUDE_OAUTH_CLIENT_ID,
  CLAUDE_OAUTH_TOKEN_URL,
  OPENAI_CODEX_OAUTH_CLIENT_ID,
  OPENAI_CODEX_OAUTH_TOKEN_URL,
  canonicalizeProviderId,
  findBuiltinProvider,
} from "./models-config.js";
import { clearConfigValueCacheForScope, isCommandConfigValue } from "./resolve-config-value.js";
import {
  decodeJwtAccountId,
  defaultSleep,
  extractCopilotBaseUrlFromToken,
  generatePkcePair,
  openUrlInBrowser,
  parseAuthorizationInput,
  startLoopbackCallbackServer,
  waitForCallbackOrManual,
} from "./oauth-callback.js";

export {
  extractCopilotBaseUrlFromToken,
  generatePkcePair,
  openUrlInBrowser,
  parseAuthorizationInput,
};

export type LoginMethod = "api_key" | "oauth" | "device";

export interface LoginInteraction {
  info(message: string): void;
  prompt(question: string, opts?: { secret?: boolean; signal?: AbortSignal }): Promise<string>;
  openBrowser?(url: string): void;
}

export interface LoginOptions extends AuthStorageOptions {
  method?: LoginMethod;
  /** Non-interactive API key literal, `$ENV`, or `!command`. */
  apiKey?: string;
  /** Optional GitHub Enterprise domain for `github-copilot`. */
  enterpriseDomain?: string;
  /** Optional provider-scoped env pairs for `api_key` credentials. */
  providerEnv?: Record<string, string>;
  /** Bind host for OAuth loopback callback server (default: 127.0.0.1). */
  callbackHost?: string;
  /** Override callback port (0 = ephemeral; helpful for deterministic tests). */
  callbackPort?: number;
  /** Skip attempting to open system browser. */
  noBrowser?: boolean;
  /** Timeout for OAuth callback / device polling in ms (default: 300_000). */
  timeoutMs?: number;
  /** Injectable fetch for deterministic testing. */
  fetchFn?: typeof fetch;
  /** Injectable sleep for deterministic device-code testing. */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

export interface LoginResult {
  providerId: string;
  method: LoginMethod;
  authPath: string;
  credentialType: AuthCredential["type"];
  isCommand?: boolean;
  expiresAtMs?: number;
}

const ANTHROPIC_AUTHORIZE_URL = "https://claude.ai/oauth/authorize";
const ANTHROPIC_SCOPES =
  "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
const ANTHROPIC_CALLBACK_PORT = 53692;

const OPENAI_AUTH_BASE = "https://auth.openai.com";
const OPENAI_AUTHORIZE_URL = `${OPENAI_AUTH_BASE}/oauth/authorize`;
const OPENAI_CODEX_CALLBACK_PORT = 1455;
const OPENAI_CODEX_SCOPE = "openid profile email offline_access";
const OPENAI_DEVICE_USERCODE_URL = `${OPENAI_AUTH_BASE}/api/accounts/deviceauth/usercode`;
const OPENAI_DEVICE_TOKEN_URL = `${OPENAI_AUTH_BASE}/api/accounts/deviceauth/token`;
const OPENAI_DEVICE_VERIFICATION_URL = `${OPENAI_AUTH_BASE}/codex/device`;
const OPENAI_DEVICE_REDIRECT_URI = `${OPENAI_AUTH_BASE}/deviceauth/callback`;

const OPENROUTER_AUTHORIZE_URL = "https://openrouter.ai/auth";
const OPENROUTER_TOKEN_URL = "https://openrouter.ai/api/v1/auth/keys";

const GITHUB_COPILOT_CLIENT_ID = "Iv1.b507a08c87ecfe98";
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

async function loginAnthropicOAuth(
  interaction: LoginInteraction,
  options: LoginOptions,
): Promise<OAuthCredential> {
  const fetchFn = options.fetchFn ?? fetch;
  const host = options.callbackHost ?? process.env.ONLYLOOPS_OAUTH_CALLBACK_HOST ?? process.env.PI_OAUTH_CALLBACK_HOST ?? "127.0.0.1";
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  const pkce = generatePkcePair();
  const state = crypto.randomBytes(16).toString("hex");

  const server = await startLoopbackCallbackServer({
    host,
    preferredPort: options.callbackPort ?? ANTHROPIC_CALLBACK_PORT,
    allowEphemeralFallback: true,
    callbackPath: "/callback",
    timeoutMs,
  });
  const redirectUri = server?.redirectUri ?? "https://platform.claude.com/oauth/code/callback";

  const authUrl = new URL(ANTHROPIC_AUTHORIZE_URL);
  authUrl.searchParams.set("code", "true");
  authUrl.searchParams.set("client_id", CLAUDE_OAUTH_CLIENT_ID);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", ANTHROPIC_SCOPES);
  authUrl.searchParams.set("code_challenge", pkce.challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);

  interaction.info(`Open this URL to sign in with Anthropic:\n  ${authUrl.toString()}`);
  if (!options.noBrowser) (interaction.openBrowser ?? openUrlInBrowser)(authUrl.toString());

  const { code, state: returnedState } = await waitForCallbackOrManual(server, interaction, options.signal);
  if (returnedState && returnedState !== state) {
    throw new Error("OAuth state mismatch; aborting login");
  }

  const res = await fetchFn(CLAUDE_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: CLAUDE_OAUTH_CLIENT_ID,
      code,
      state: returnedState ?? state,
      redirect_uri: redirectUri,
      code_verifier: pkce.verifier,
    }),
    signal: options.signal,
  });
  if (!res.ok) {
    throw new Error(`Anthropic OAuth token exchange failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  const json = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!json.access_token || !json.refresh_token) {
    throw new Error("Anthropic OAuth token exchange response missing access_token or refresh_token");
  }
  const expiresInSec = typeof json.expires_in === "number" && Number.isFinite(json.expires_in) ? json.expires_in : 3600;
  return {
    type: "oauth",
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + expiresInSec * 1000,
    tokenUrl: CLAUDE_OAUTH_TOKEN_URL,
    clientId: CLAUDE_OAUTH_CLIENT_ID,
    tokenEncoding: "json",
  };
}

async function loginOpenAICodexOAuth(
  interaction: LoginInteraction,
  options: LoginOptions,
): Promise<OAuthCredential> {
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;

  if (options.method === "device") {
    const startRes = await fetchFn(OPENAI_DEVICE_USERCODE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ client_id: OPENAI_CODEX_OAUTH_CLIENT_ID }),
      signal: options.signal,
    });
    if (!startRes.ok) {
      throw new Error(`OpenAI device code request failed (HTTP ${startRes.status}): ${(await startRes.text()).slice(0, 300)}`);
    }
    const startJson = (await startRes.json()) as {
      device_auth_id?: string;
      user_code?: string;
      interval?: number | string;
    };
    if (!startJson.device_auth_id || !startJson.user_code) {
      throw new Error("OpenAI device code response missing device_auth_id or user_code");
    }
    const intervalSec = Math.max(1, Number(startJson.interval) || 5);
    interaction.info(
      `Open ${OPENAI_DEVICE_VERIFICATION_URL} and enter code: ${startJson.user_code}`,
    );
    if (!options.noBrowser) (interaction.openBrowser ?? openUrlInBrowser)(OPENAI_DEVICE_VERIFICATION_URL);

    const deadline = Date.now() + timeoutMs;
    let authCode: string | undefined;
    let codeVerifier: string | undefined;
    while (Date.now() < deadline) {
      await sleepFn(intervalSec * 1000, options.signal);
      const pollRes = await fetchFn(OPENAI_DEVICE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          device_auth_id: startJson.device_auth_id,
          user_code: startJson.user_code,
        }),
        signal: options.signal,
      });
      if (pollRes.status === 403 || pollRes.status === 404) continue;
      if (!pollRes.ok) {
        throw new Error(`OpenAI device auth poll failed (HTTP ${pollRes.status}): ${(await pollRes.text()).slice(0, 300)}`);
      }
      const pollJson = (await pollRes.json()) as { authorization_code?: string; code_verifier?: string };
      if (pollJson.authorization_code && pollJson.code_verifier) {
        authCode = pollJson.authorization_code;
        codeVerifier = pollJson.code_verifier;
        break;
      }
    }
    if (!authCode || !codeVerifier) {
      throw new Error("Timed out waiting for OpenAI device authorization");
    }
    return exchangeOpenAICodexToken(fetchFn, authCode, codeVerifier, OPENAI_DEVICE_REDIRECT_URI, options.signal);
  }

  const host = options.callbackHost ?? process.env.ONLYLOOPS_OAUTH_CALLBACK_HOST ?? process.env.PI_OAUTH_CALLBACK_HOST ?? "127.0.0.1";
  const pkce = generatePkcePair();
  const state = crypto.randomBytes(16).toString("hex");
  const server = await startLoopbackCallbackServer({
    host,
    preferredPort: options.callbackPort ?? OPENAI_CODEX_CALLBACK_PORT,
    allowEphemeralFallback: false,
    callbackPath: "/auth/callback",
    timeoutMs,
  });
  const redirectUri = server?.redirectUri ?? `http://localhost:${OPENAI_CODEX_CALLBACK_PORT}/auth/callback`;

  const authUrl = new URL(OPENAI_AUTHORIZE_URL);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", OPENAI_CODEX_OAUTH_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", OPENAI_CODEX_SCOPE);
  authUrl.searchParams.set("code_challenge", pkce.challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("id_token_add_organizations", "true");
  authUrl.searchParams.set("codex_cli_simplified_flow", "true");

  interaction.info(`Open this URL to sign in with OpenAI Codex (ChatGPT):\n  ${authUrl.toString()}`);
  if (!options.noBrowser) (interaction.openBrowser ?? openUrlInBrowser)(authUrl.toString());

  const { code, state: returnedState } = await waitForCallbackOrManual(server, interaction, options.signal);
  if (returnedState && returnedState !== state) {
    throw new Error("OAuth state mismatch; aborting login");
  }
  return exchangeOpenAICodexToken(fetchFn, code, pkce.verifier, redirectUri, options.signal);
}

async function exchangeOpenAICodexToken(
  fetchFn: typeof fetch,
  code: string,
  codeVerifier: string,
  redirectUri: string,
  signal?: AbortSignal,
): Promise<OAuthCredential> {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: OPENAI_CODEX_OAUTH_CLIENT_ID,
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
  });
  const res = await fetchFn(OPENAI_CODEX_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: params.toString(),
    signal,
  });
  if (!res.ok) {
    throw new Error(`OpenAI OAuth token exchange failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  const json = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!json.access_token || !json.refresh_token) {
    throw new Error("OpenAI OAuth token exchange response missing access_token or refresh_token");
  }
  const expiresInSec = typeof json.expires_in === "number" && Number.isFinite(json.expires_in) ? json.expires_in : 3600;
  const accountId = decodeJwtAccountId(json.access_token);
  return {
    type: "oauth",
    access: json.access_token,
    refresh: json.refresh_token,
    expires: Date.now() + expiresInSec * 1000,
    tokenUrl: OPENAI_CODEX_OAUTH_TOKEN_URL,
    clientId: OPENAI_CODEX_OAUTH_CLIENT_ID,
    tokenEncoding: "form",
    ...(accountId ? { accountId } : {}),
  };
}

async function loginOpenRouterOAuth(
  interaction: LoginInteraction,
  options: LoginOptions,
): Promise<AuthCredential> {
  const fetchFn = options.fetchFn ?? fetch;
  const host = options.callbackHost ?? process.env.ONLYLOOPS_OAUTH_CALLBACK_HOST ?? process.env.PI_OAUTH_CALLBACK_HOST ?? "127.0.0.1";
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  const pkce = generatePkcePair();

  const server = await startLoopbackCallbackServer({
    host,
    preferredPort: options.callbackPort ?? 0,
    allowEphemeralFallback: true,
    callbackPath: "/callback",
    timeoutMs,
  });
  const callbackUrl = server?.redirectUri ?? "http://localhost:3000/callback";

  const authUrl = new URL(OPENROUTER_AUTHORIZE_URL);
  authUrl.searchParams.set("callback_url", callbackUrl);
  authUrl.searchParams.set("code_challenge", pkce.challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  interaction.info(`Open this URL to sign in with OpenRouter:\n  ${authUrl.toString()}`);
  if (!options.noBrowser) (interaction.openBrowser ?? openUrlInBrowser)(authUrl.toString());

  const { code } = await waitForCallbackOrManual(server, interaction, options.signal);
  const res = await fetchFn(OPENROUTER_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ code, code_verifier: pkce.verifier, code_challenge_method: "S256" }),
    signal: options.signal,
  });
  if (!res.ok) {
    throw new Error(`OpenRouter OAuth key exchange failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  const json = (await res.json()) as { key?: string };
  if (!json.key || typeof json.key !== "string") {
    throw new Error("OpenRouter OAuth key exchange response missing key");
  }
  return { type: "api_key", key: json.key.trim() };
}

export async function exchangeGitHubCopilotToken(
  githubAccessToken: string,
  enterpriseDomain?: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ token: string; expiresAtMs: number; baseUrl: string }> {
  const domain = enterpriseDomain?.trim() || "github.com";
  const url = `https://api.${domain}/copilot_internal/v2/token`;
  const res = await fetchFn(url, {
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${githubAccessToken}`,
      "user-agent": "GitHubCopilotChat/0.35.0",
      "editor-version": "vscode/1.107.0",
      "editor-plugin-version": "copilot-chat/0.35.0",
    },
    signal,
  });
  if (!res.ok) {
    throw new Error(`GitHub Copilot token exchange failed (HTTP ${res.status}): ${(await res.text()).slice(0, 300)}`);
  }
  const json = (await res.json()) as { token?: string; expires_at?: number };
  if (!json.token) throw new Error("GitHub Copilot token response missing token");
  const expiresAtMs =
    typeof json.expires_at === "number" && Number.isFinite(json.expires_at)
      ? json.expires_at * 1000
      : Date.now() + 25 * 60 * 1000;
  return {
    token: json.token,
    expiresAtMs,
    baseUrl: extractCopilotBaseUrlFromToken(json.token, enterpriseDomain),
  };
}

async function loginGitHubCopilotDevice(
  interaction: LoginInteraction,
  options: LoginOptions,
): Promise<OAuthCredential> {
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  const domain = options.enterpriseDomain?.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "") || "github.com";

  const codeRes = await fetchFn(`https://${domain}/login/device/code`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ client_id: GITHUB_COPILOT_CLIENT_ID, scope: "read:user" }),
    signal: options.signal,
  });
  if (!codeRes.ok) {
    throw new Error(`GitHub device code request failed (HTTP ${codeRes.status}): ${(await codeRes.text()).slice(0, 300)}`);
  }
  const codeJson = (await codeRes.json()) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    interval?: number;
    expires_in?: number;
  };
  if (!codeJson.device_code || !codeJson.user_code || !codeJson.verification_uri) {
    throw new Error("GitHub device code response missing required fields");
  }

  interaction.info(`Open ${codeJson.verification_uri} and enter code: ${codeJson.user_code}`);
  if (!options.noBrowser) (interaction.openBrowser ?? openUrlInBrowser)(codeJson.verification_uri);

  let intervalSec = Math.max(1, codeJson.interval ?? 5);
  const expiresMs = (codeJson.expires_in ?? 900) * 1000;
  const deadline = Date.now() + Math.min(timeoutMs, expiresMs);
  let githubAccessToken: string | undefined;

  while (Date.now() < deadline) {
    await sleepFn(intervalSec * 1000, options.signal);
    const pollRes = await fetchFn(`https://${domain}/login/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_id: GITHUB_COPILOT_CLIENT_ID,
        device_code: codeJson.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
      signal: options.signal,
    });
    if (!pollRes.ok) {
      throw new Error(`GitHub device token poll failed (HTTP ${pollRes.status})`);
    }
    const pollJson = (await pollRes.json()) as {
      access_token?: string;
      error?: string;
      error_description?: string;
      interval?: number;
    };
    if (pollJson.access_token) {
      githubAccessToken = pollJson.access_token;
      break;
    }
    if (pollJson.error === "authorization_pending") continue;
    if (pollJson.error === "slow_down") {
      intervalSec = Math.max(intervalSec + 5, pollJson.interval ?? intervalSec + 5);
      continue;
    }
    if (pollJson.error) {
      throw new Error(`GitHub Copilot login failed: ${pollJson.error_description ?? pollJson.error}`);
    }
  }
  if (!githubAccessToken) {
    throw new Error("Timed out waiting for GitHub Copilot device authorization");
  }

  const copilot = await exchangeGitHubCopilotToken(
    githubAccessToken,
    domain === "github.com" ? undefined : domain,
    fetchFn,
    options.signal,
  );
  return {
    type: "oauth",
    access: copilot.token,
    refresh: githubAccessToken,
    expires: copilot.expiresAtMs,
    baseUrl: copilot.baseUrl,
    ...(domain !== "github.com" ? { enterpriseDomain: domain } : {}),
  };
}

/**
 * Run a Pi-aligned login flow for a built-in or custom provider and save the credential in `<onlyloopsHome>/auth.json`.
 */
export async function loginProvider(
  rawProviderId: string,
  interaction: LoginInteraction,
  options: LoginOptions = {},
): Promise<LoginResult> {
  const providerId = canonicalizeProviderId(rawProviderId);
  if (!providerId) throw new Error("Provider ID is required");

  const builtin = findBuiltinProvider(providerId);
  const store = new AuthStorage(options);

  let method: LoginMethod | undefined = options.method;
  if (!method && options.apiKey !== undefined) {
    method = "api_key";
  }
  if (!method) {
    if (providerId === "openai-codex") method = "oauth";
    else if (providerId === "github-copilot") method = "device";
    else method = "api_key";
  }

  let credential: AuthCredential;
  if (method === "api_key") {
    const rawKey =
      options.apiKey !== undefined
        ? options.apiKey.trim()
        : (
            await interaction.prompt(
              `Enter API key for ${builtin ? `${builtin.name} (${providerId})` : providerId} (literal, $ENV_VAR, or !command): `,
              { secret: true, signal: options.signal },
            )
          ).trim();
    if (!rawKey) throw new Error("API key must not be empty");
    if (isCommandConfigValue(rawKey)) {
      clearConfigValueCacheForScope(providerId);
    }
    credential = {
      type: "api_key",
      key: rawKey,
      ...(options.providerEnv && Object.keys(options.providerEnv).length > 0 ? { env: options.providerEnv } : {}),
    };
  } else if (providerId === "anthropic") {
    credential = await loginAnthropicOAuth(interaction, options);
  } else if (providerId === "openai-codex") {
    credential = await loginOpenAICodexOAuth(interaction, { ...options, method });
  } else if (providerId === "openrouter") {
    credential = await loginOpenRouterOAuth(interaction, options);
  } else if (providerId === "github-copilot") {
    credential = await loginGitHubCopilotDevice(interaction, options);
  } else {
    throw new Error(
      `OAuth login is not built-in for "${providerId}". Use API key login (literal, $ENV_VAR, or !command).`,
    );
  }

  await store.set(providerId, credential);
  return {
    providerId,
    method,
    authPath: store.authPath,
    credentialType: credential.type,
    isCommand: credential.type === "api_key" && credential.key ? isCommandConfigValue(credential.key) : undefined,
    expiresAtMs: credential.type === "oauth" ? credential.expires : undefined,
  };
}

export async function logoutProvider(
  rawProviderId: string,
  options: AuthStorageOptions = {},
): Promise<{ providerId: string; removed: boolean; authPath: string }> {
  const providerId = canonicalizeProviderId(rawProviderId);
  const store = new AuthStorage(options);
  // Also remove raw key if caller used an alias that existed verbatim in auth.json
  let removed = await store.remove(providerId);
  if (!removed && rawProviderId.trim() && rawProviderId.trim() !== providerId) {
    removed = await store.remove(rawProviderId.trim());
  }
  return { providerId, removed, authPath: store.authPath };
}
