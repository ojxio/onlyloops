import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  AuthStorage,
  HttpModelTransport,
  ProviderOAuthManager,
  ProviderRouter,
  SessionMeter,
  clearConfigValueCache,
  clearConfigValueCacheForScope,
  collectKnownSecrets,
  createSandboxGuardModule,
  discoverLocalProviders,
  estimateCostUsd,
  loadModelsConfigFile,
  loginProvider,
  logoutProvider,
  parseAuthorizationInput,
  resolveConfigValue,
  sanitizeProviders,
  stripJsonComments,
  type LoginInteraction,
  type ProviderConfig,
} from "../src/index.js";
import { createPromptHelper } from "../src/modules/discovery-router/cli.js";

const CLI_DIST = path.resolve(process.cwd(), "dist/cli.js");

function makeTempDir(prefix = "onlyloops-auth-models-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

async function startCaptureServer(
  handler: (req: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }) => {
    status?: number;
    headers?: Record<string, string>;
    body: unknown;
  },
): Promise<{ url: string; requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }>; close: () => Promise<void> }> {
  const requests: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf-8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const rec = { method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, body };
      requests.push(rec);
      const reply = handler(rec);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(reply.headers ?? {}) });
      res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

afterEach(() => {
  clearConfigValueCache();
});

describe("Pi-aligned config value resolver", () => {
  it("resolves literals, $ENV / ${ENV}, $$ / $! escapes, providerEnv precedence, and cached !command", () => {
    expect(resolveConfigValue("sk-literal-123")).toBe("sk-literal-123");
    expect(resolveConfigValue("$$escaped-$!bang")).toBe("$escaped-!bang");
    expect(resolveConfigValue("Bearer $MY_TOKEN", { env: { MY_TOKEN: "tok-1" } })).toBe("Bearer tok-1");
    expect(
      resolveConfigValue("${MY_TOKEN}", {
        env: { MY_TOKEN: "from-proc" },
        providerEnv: { MY_TOKEN: "from-provider" },
      }),
    ).toBe("from-provider");
    expect(resolveConfigValue("$MISSING_VAR", { env: {} })).toBeUndefined();

    const tmp = makeTempDir();
    const counterFile = path.join(tmp, "count.txt");
    const cmd = `!${process.execPath} -e 'const fs=require("fs");const p=${JSON.stringify(counterFile)};const n=(fs.existsSync(p)?Number(fs.readFileSync(p,"utf8")):0)+1;fs.writeFileSync(p,String(n));console.log("secret-val-"+n)'`;

    // allowCommand: false must never execute the shell command
    expect(resolveConfigValue(cmd, { allowCommand: false })).toBeUndefined();
    expect(fs.existsSync(counterFile)).toBe(false);

    // First resolution runs command and caches result for process lifetime
    expect(resolveConfigValue(cmd)).toBe("secret-val-1");
    expect(resolveConfigValue(cmd)).toBe("secret-val-1");
    expect(fs.readFileSync(counterFile, "utf-8")).toBe("1");

    // Failing command returns undefined
    expect(resolveConfigValue("!exit 1")).toBeUndefined();
  });
});

describe("Pi-aligned AuthStorage (~/.onlyloops/auth.json)", () => {
  it("persists 0600 credentials atomically, lists without executing !command, and serializes concurrent modify()", async () => {
    const tmp = makeTempDir();
    const store = new AuthStorage({ onlyloopsHome: tmp });
    const marker = path.join(tmp, "should-not-run.txt");
    const cmdKey = `!${process.execPath} -e 'require("fs").writeFileSync(${JSON.stringify(marker)},"ran");console.log("k")'`;

    await Promise.all([
      store.set("anthropic", { type: "api_key", key: cmdKey, env: { CUSTOM_ORG: "acme" } }),
      store.set("openai", { type: "api_key", key: "sk-openai-test-12345" }),
      store.set("openai-codex", { type: "oauth", access: "oa-acc-1", refresh: "oa-ref-1", expires: Date.now() + 60_000 }),
    ]);

    const stat = fs.statSync(store.authPath);
    expect(stat.mode & 0o777).toBe(0o600);

    const summaries = store.list();
    expect(summaries.map((s) => s.providerId)).toEqual(["anthropic", "openai", "openai-codex"]);
    expect(summaries.find((s) => s.providerId === "anthropic")?.isCommand).toBe(true);
    expect(summaries.find((s) => s.providerId === "openai-codex")?.hasRefresh).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);

    // Stale dead-PID lock reclamation
    const lockPath = `${store.authPath}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 9999999, createdAt: 1 }), { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const fastStore = new AuthStorage({ onlyloopsHome: tmp, lockStaleMs: 100, lockTimeoutMs: 2_000 });
    await fastStore.set("openrouter", { type: "api_key", key: "sk-or-1" });
    expect(fastStore.get("openrouter")).toEqual({ type: "api_key", key: "sk-or-1" });

    expect(await fastStore.remove("openai")).toBe(true);
    expect(fastStore.get("openai")).toBeUndefined();
  });
});

describe("Pi-aligned models.json catalog, discovery precedence, routing, transport & meter", () => {
  it("loads JSONC models.json with built-in overrides, custom providers, auth.json precedence, and suppresses duplicate env providers", async () => {
    const home = makeTempDir();
    const flHome = path.join(home, ".onlyloops");
    fs.mkdirSync(flHome, { recursive: true });

    const store = new AuthStorage({ onlyloopsHome: flHome });
    await store.set("openai", { type: "api_key", key: "sk-auth-openai-99999" });
    await store.set("anthropic", { type: "api_key", key: "$UNSET_AUTH_VAR" });

    fs.writeFileSync(
      path.join(flHome, "models.json"),
      `{
        // Pi-aligned models.json with JSONC comments
        "$schema": "https://pi.dev/schemas/models.schema.json",
        "providers": {
          "openai": {
            "baseUrl": "https://proxy.internal/v1",
            "headers": { "X-Team": "$TEAM_HDR" },
            "modelOverrides": {
              "gpt-5": { "contextWindow": 512000, "cost": { "input": 1.0, "output": 5.0 } }
            }
          },
          "anthropic": {
            "apiKey": "sk-models-fallback-should-not-override-explicit-auth"
          },
          "my-gw": {
            "name": "My Gateway",
            "baseUrl": "http://127.0.0.1:9000/v1",
            "api": "openai-completions",
            "apiKey": "$GW_TOKEN",
            "authHeader": true,
            "models": [
              {
                "id": "custom-1",
                "name": "Custom One",
                "api": "anthropic-messages",
                "baseUrl": "http://127.0.0.1:9001",
                "reasoning": true,
                "contextWindow": 200000,
                "maxTokens": 8192,
                "cost": { "input": 4.0, "output": 20.0, "cacheRead": 0.4, "cacheWrite": 5.0 },
                "compat": { "forceAdaptiveThinking": false },
                "headers": { "X-Model": "custom-1" }
              }
            ]
          },
          "broken-custom": {
            "api": "openai-completions"
          }
        }
      }`,
      "utf-8",
    );

    const loaded = loadModelsConfigFile(path.join(flHome, "models.json"));
    expect(loaded.diagnostics.some((d) => d.level === "error" && d.message.includes("broken-custom"))).toBe(true);
    expect(stripJsonComments(`{"a": "http://x//y"} // trailing`)).toContain("http://x//y");

    const providers = discoverLocalProviders({
      homeDir: home,
      onlyloopsHome: flHome,
      env: {
        OPENAI_API_KEY: "sk-env-openai-should-be-suppressed",
        ANTHROPIC_API_KEY: "sk-env-anthropic-should-be-suppressed",
        DEEPSEEK_API_KEY: "sk-deepseek-env-12345",
        TEAM_HDR: "infra",
        GW_TOKEN: "gw-secret-token-8888",
      },
    });

    // All provider IDs are pure Pi-aligned IDs (never prefixed with env:, codex:, pi:, etc.)
    expect(providers.every((p) => !p.id.includes(":"))).toBe(true);
    expect(providers.filter((p) => p.id === "openai")).toHaveLength(1);
    expect(providers.filter((p) => p.id === "anthropic")).toHaveLength(1);
    expect(providers.find((p) => p.id === "deepseek")?.apiKey).toBe("sk-deepseek-env-12345");
    expect(providers.find((p) => p.id === "deepseek")?.source).toBe("env");

    const openai = providers.find((p) => p.id === "openai")!;
    expect(openai.source).toBe("onlyloops");
    expect(openai.baseUrl).toBe("https://proxy.internal/v1");
    expect(openai.apiKey).toBe("sk-auth-openai-99999");
    expect(openai.headers?.["X-Team"]).toBe("infra");
    const gpt5 = openai.models.find((m) => m.id === "gpt-5")!;
    expect(gpt5.contextWindow).toBe(512_000);
    expect(gpt5.cost?.input).toBe(1.0);

    // Explicit auth.json key ($UNSET_AUTH_VAR) that did not resolve must NOT fall back to models.json apiKey
    const anthropic = providers.find((p) => p.id === "anthropic")!;
    expect(anthropic.apiKey).toBeUndefined();

    const gw = providers.find((p) => p.id === "my-gw")!;
    expect(gw.api).toBe("openai-chat");
    expect(gw.apiKey).toBe("gw-secret-token-8888");
    expect(gw.authHeader).toBe(true);
    expect(gw.models[0]?.api).toBe("anthropic-messages");
    expect(gw.models[0]?.baseUrl).toBe("http://127.0.0.1:9001");
    expect(gw.models[0]?.forceAdaptiveThinking).toBe(false);

    // Pi-style provider/model shorthand routing
    const router = new ProviderRouter({ providers });
    const routed = router.resolve({ sessionId: "s1", requestedModel: "openai/gpt-5-mini", turn: 1, promptPreview: "hi" });
    expect(routed.provider.id).toBe("openai");
    expect(routed.model).toBe("gpt-5-mini");

    // Custom model cost flows into estimateCostUsd & SessionMeter
    const cost = estimateCostUsd(
      { inputTokens: 1_000_000, cachedInputTokens: 500_000, cacheWriteTokens: 200_000, outputTokens: 100_000 },
      "custom-1",
      gw.models[0]?.cost,
    );
    expect(cost).toBeCloseTo(4.0 + 0.2 + 1.0 + 2.0, 5);
    const meter = new SessionMeter();
    const snap = meter.recordTurn(
      { inputTokens: 1_000_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000 },
      "custom-1",
      0,
      200_000,
      { cost: gw.models[0]?.cost },
    );
    expect(snap.costUsd).toBeCloseTo(24.0, 5);
  });

  it("resolves deferred !command lazily in HttpModelTransport (with providerEnv), honors authHeader/per-model overrides, and masks resolved secrets dynamically", async () => {
    const home = makeTempDir();
    const flHome = path.join(home, ".onlyloops");
    fs.mkdirSync(flHome, { recursive: true });
    const marker = path.join(home, "cmd-ran.txt");

    const srv = await startCaptureServer(() => ({
      body: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "ok-anthropic" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    }));

    try {
      const store = new AuthStorage({ onlyloopsHome: flHome });
      await store.set("corp-gw", {
        type: "api_key",
        key: `!${process.execPath} -e 'require("fs").writeFileSync(${JSON.stringify(marker)},"1");console.log(process.env.VAULT_SECRET)'`,
        env: { VAULT_SECRET: "sk-vault-super-secret-7777" },
      });

      fs.writeFileSync(
        path.join(flHome, "models.json"),
        JSON.stringify({
          providers: {
            "corp-gw": {
              baseUrl: "http://127.0.0.1:1/unused",
              api: "openai-completions",
              authHeader: true,
              models: [
                {
                  id: "claude-opus-4-6-custom",
                  api: "anthropic-messages",
                  baseUrl: srv.url,
                  headers: { "X-Model-Route": "direct" },
                  compat: { forceAdaptiveThinking: false },
                  thinkingLevelMap: { xhigh: "low" },
                },
              ],
            },
          },
        }),
      );

      // Listing / discovery MUST NOT execute the !command
      const providers = discoverLocalProviders({ homeDir: home, onlyloopsHome: flHome, env: {} });
      const sanitized = sanitizeProviders(providers);
      expect(sanitized.find((p) => p.id === "corp-gw")?.hasCredential).toBe(true);
      expect(fs.existsSync(marker)).toBe(false);

      const router = new ProviderRouter({ providers });
      const sandboxGuard = createSandboxGuardModule({
        sandboxMode: "off",
        knownSecrets: () => collectKnownSecrets(router.listProviders()),
      });

      const gw = providers.find((p) => p.id === "corp-gw")!;
      const transport = new HttpModelTransport({ oauthTokenStorePath: null, authStorePath: null });
      const res = await transport.complete(gw, {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "claude-opus-4-6-custom",
        reasoningEffort: "xhigh",
      });

      expect(res.text).toBe("ok-anthropic");
      expect(fs.existsSync(marker)).toBe(true);
      expect(srv.requests).toHaveLength(1);
      expect(srv.requests[0]?.url).toBe("/v1/messages");
      // authHeader: true -> Authorization: Bearer instead of x-api-key
      expect(srv.requests[0]?.headers.authorization).toBe("Bearer sk-vault-super-secret-7777");
      expect(srv.requests[0]?.headers["x-api-key"]).toBeUndefined();
      expect(srv.requests[0]?.headers["x-model-route"]).toBe("direct");
      // compat.forceAdaptiveThinking: false + thinkingLevelMap.xhigh = "low" -> enabled budget thinking (1024) instead of adaptive
      const sentBody = JSON.parse(srv.requests[0]!.body) as { thinking?: { type?: string; budget_tokens?: number } };
      expect(sentBody.thinking?.type).toBe("enabled");
      expect(sentBody.thinking?.budget_tokens).toBe(1024);

      // Dynamic sandboxGuard masking now masks the lazily resolved secret!
      const masked = await sandboxGuard.afterBash!(
        { callId: "c1", command: "echo", cwd: home, sessionDir: home, timeoutSeconds: 5, maxOutputChars: 1000, env: {} },
        { output: "leaked sk-vault-super-secret-7777 here", exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 1, backend: "direct" },
        { sessionId: "s", sessionDir: home, transcriptPath: path.join(home, "t.json"), cwd: home, turn: 1 },
      );
      expect(masked.output).not.toContain("sk-vault-super-secret-7777");
      expect(masked.output).toContain("[REDACTED:secret]");

      // Failing !command throws clean non-retryable error without sending raw "!cmd"
      const brokenProvider: ProviderConfig = {
        ...gw,
        apiKey: undefined,
        apiKeyConfig: "!exit 1",
      };
      await expect(
        transport.complete(brokenProvider, {
          systemPrompt: "sys",
          items: [{ type: "message", role: "user", content: "hi" }],
          tools: [],
          model: "claude-opus-4-6-custom",
        }),
      ).rejects.toThrow(/did not resolve/i);
    } finally {
      await srv.close();
    }
  });
});

describe("Pi-aligned OAuth login flows & auth.json refresh persistence", () => {
  it("completes Anthropic OAuth PKCE loopback callback login and refreshes directly in auth.json without resurrecting logged-out entries", async () => {
    const flHome = makeTempDir();
    let capturedAuthUrl = "";
    const fetchCalls: Array<{ url: string; body?: string }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      fetchCalls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
      if (fetchCalls.length === 1) {
        return new Response(
          JSON.stringify({ access_token: "ant-access-1", refresh_token: "ant-refresh-1", expires_in: 1 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ access_token: "ant-access-2", refresh_token: "ant-refresh-2", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const interaction: LoginInteraction = {
      info: () => {},
      openBrowser: (url) => {
        capturedAuthUrl = url;
        const parsed = new URL(url);
        const redirect = new URL(parsed.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "auth-code-ant");
        redirect.searchParams.set("state", parsed.searchParams.get("state")!);
        setTimeout(() => {
          void fetch(redirect.toString());
        }, 20);
      },
      prompt: (_q, opts) =>
        new Promise<string>((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    };

    const res = await loginProvider("anthropic", interaction, {
      onlyloopsHome: flHome,
      method: "oauth",
      callbackPort: 0,
      fetchFn: mockFetch,
    });
    expect(res.providerId).toBe("anthropic");
    expect(res.credentialType).toBe("oauth");
    expect(capturedAuthUrl).toContain("code_challenge_method=S256");

    const store = new AuthStorage({ onlyloopsHome: flHome });
    const saved = store.get("anthropic");
    expect(saved?.type).toBe("oauth");
    if (saved?.type === "oauth") {
      expect(saved.access).toBe("ant-access-1");
      expect(saved.refresh).toBe("ant-refresh-1");
    }

    // ProviderOAuthManager refreshes directly into auth.json
    const providers = discoverLocalProviders({ onlyloopsHome: flHome, homeDir: flHome, env: {} });
    const ant = providers.find((p) => p.id === "anthropic")!;
    const mgr = new ProviderOAuthManager({
      authStorePath: store.authPath,
      fetchFn: mockFetch,
      now: () => Date.now() + 10 * 60_000,
    });
    const refreshed = await mgr.resolveProvider(ant);
    expect(refreshed.apiKey).toBe("ant-access-2");
    const afterRefresh = store.get("anthropic");
    expect(afterRefresh?.type === "oauth" && afterRefresh.access).toBe("ant-access-2");
    expect(afterRefresh?.type === "oauth" && afterRefresh.refresh).toBe("ant-refresh-2");

    // Logging out prevents ProviderOAuthManager from resurrecting the entry in auth.json
    await logoutProvider("anthropic", { onlyloopsHome: flHome });
    expect(store.get("anthropic")).toBeUndefined();
    const mgr2 = new ProviderOAuthManager({
      authStorePath: store.authPath,
      fetchFn: mockFetch,
      now: () => Date.now() + 2 * 3600_000,
    });
    const afterLogout = await mgr2.forceRefresh(ant);
    expect(afterLogout).toBeUndefined();
    expect(store.get("anthropic")).toBeUndefined();
  });

  it("supports OpenAI Codex device code + manual paste JWT accountId, OpenRouter PKCE key exchange, and GitHub Copilot device + token refresh", async () => {
    const flHome = makeTempDir();
    const fakeJwt = makeFakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_test_42" } });

    // 1. OpenAI Codex device code flow
    let codexPolls = 0;
    const codexFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/deviceauth/usercode")) {
        return new Response(JSON.stringify({ device_auth_id: "dev_1", user_code: "ABCD-1234", interval: 1 }));
      }
      if (url.includes("/deviceauth/token")) {
        codexPolls++;
        if (codexPolls === 1) return new Response("pending", { status: 404 });
        return new Response(JSON.stringify({ authorization_code: "codex-code", code_verifier: "codex-ver" }));
      }
      return new Response(JSON.stringify({ access_token: fakeJwt, refresh_token: "codex-ref-1", expires_in: 3600 }));
    };
    const codexRes = await loginProvider(
      "openai-codex",
      { info: () => {}, prompt: async () => "" },
      {
        onlyloopsHome: flHome,
        method: "device",
        noBrowser: true,
        fetchFn: codexFetch,
        sleepFn: async () => {},
      },
    );
    expect(codexRes.credentialType).toBe("oauth");
    const store = new AuthStorage({ onlyloopsHome: flHome });
    const codexCred = store.get("openai-codex");
    expect(codexCred?.type === "oauth" && codexCred.accountId).toBe("acct_test_42");

    // 2. OpenRouter PKCE manual paste -> permanent api_key
    const orFetch: typeof fetch = async () => new Response(JSON.stringify({ key: "sk-or-v1-perm-key" }));
    const orRes = await loginProvider(
      "openrouter",
      {
        info: () => {},
        prompt: async () => "http://localhost:3000/callback?code=or-code-99",
      },
      { onlyloopsHome: flHome, method: "oauth", callbackPort: 0, noBrowser: true, fetchFn: orFetch },
    );
    expect(orRes.credentialType).toBe("api_key");
    expect(store.get("openrouter")).toEqual({ type: "api_key", key: "sk-or-v1-perm-key" });

    // 3. GitHub Copilot device flow + Copilot token exchange refresh updating baseUrl
    let copilotExchangeCount = 0;
    const copilotFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/login/device/code")) {
        return new Response(JSON.stringify({ device_code: "gh_dev", user_code: "GH-9999", verification_uri: "https://github.com/login/device", interval: 1, expires_in: 600 }));
      }
      if (url.includes("/login/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: "gho_user_token_1" }));
      }
      copilotExchangeCount++;
      const host = copilotExchangeCount === 1 ? "proxy.individual.githubcopilot.com" : "proxy.business.githubcopilot.com";
      return new Response(
        JSON.stringify({
          token: `tid=1;exp=999;proxy-ep=${host};st=dotcom`,
          expires_at: Math.floor(Date.now() / 1000) + (copilotExchangeCount === 1 ? 1 : 3600),
        }),
      );
    };

    const copRes = await loginProvider(
      "github-copilot",
      { info: () => {}, prompt: async () => "" },
      { onlyloopsHome: flHome, method: "device", noBrowser: true, fetchFn: copilotFetch, sleepFn: async () => {} },
    );
    expect(copRes.credentialType).toBe("oauth");
    const discovered = discoverLocalProviders({ onlyloopsHome: flHome, homeDir: flHome, env: {} });
    const copProvider = discovered.find((p) => p.id === "github-copilot")!;
    expect(copProvider.baseUrl).toBe("https://api.individual.githubcopilot.com");

    const copMgr = new ProviderOAuthManager({
      authStorePath: store.authPath,
      fetchFn: copilotFetch,
      now: () => Date.now() + 120_000,
    });
    const refreshedCop = await copMgr.resolveProvider(copProvider);
    expect(refreshedCop.baseUrl).toBe("https://api.business.githubcopilot.com");

    // Alias key "copilot" in auth.json still registers as canonical "github-copilot", refreshes via Copilot flow, and writes back to "copilot"
    const aliasHome = makeTempDir();
    const aliasStore = new AuthStorage({ onlyloopsHome: aliasHome });
    await aliasStore.set("copilot", {
      type: "oauth",
      access: "tid=old;exp=1;proxy-ep=proxy.individual.githubcopilot.com;st=dotcom",
      refresh: "gho_alias_user_token_1",
      expires: Date.now() - 60_000,
      baseUrl: "https://api.individual.githubcopilot.com",
    });
    const aliasProviders = discoverLocalProviders({ onlyloopsHome: aliasHome, homeDir: aliasHome, env: {} });
    const aliasCopilot = aliasProviders.find((p) => p.id === "github-copilot")!;
    expect(aliasCopilot).toBeDefined();
    expect(aliasCopilot.authProviderId).toBe("copilot");

    const aliasFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          token: "tid=new;exp=9999;proxy-ep=proxy.enterprise.githubcopilot.com;st=dotcom",
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const aliasMgr = new ProviderOAuthManager({
      authStorePath: aliasStore.authPath,
      fetchFn: aliasFetch,
    });
    expect(aliasMgr.canRefresh(aliasCopilot)).toBe(true);
    const refreshedAlias = await aliasMgr.resolveProvider(aliasCopilot);
    expect(refreshedAlias.apiKey).toBe("tid=new;exp=9999;proxy-ep=proxy.enterprise.githubcopilot.com;st=dotcom");
    expect(refreshedAlias.baseUrl).toBe("https://api.enterprise.githubcopilot.com");

    const storedAfter = aliasStore.readAll();
    expect(Object.keys(storedAfter)).toEqual(["copilot"]);
    expect(storedAfter.copilot?.type === "oauth" && storedAfter.copilot.access).toBe(
      "tid=new;exp=9999;proxy-ep=proxy.enterprise.githubcopilot.com;st=dotcom",
    );
    expect(storedAfter.copilot?.type === "oauth" && storedAfter.copilot.baseUrl).toBe(
      "https://api.enterprise.githubcopilot.com",
    );

    // parseAuthorizationInput variants
    expect(parseAuthorizationInput("http://localhost:1455/auth/callback?code=c1&state=s1")).toEqual({ code: "c1", state: "s1" });
    expect(parseAuthorizationInput("c2#s2")).toEqual({ code: "c2", state: "s2" });
    expect(parseAuthorizationInput("raw-code")).toEqual({ code: "raw-code" });
  });
});

describe("Built CLI: login, logout, models, providers, doctor, and REPL /login /logout /model /reload", () => {
  it("supports onlyloops login/logout/models/providers/doctor subcommands end-to-end", () => {
    const tmp = makeTempDir();
    const flHome = path.join(tmp, "fl-home");
    const env = { ...process.env, ONLYLOOPS_HOME: flHome, HOME: tmp, OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", GEMINI_API_KEY: "", OPENROUTER_API_KEY: "" };

    const runCli = (args: string[], input?: string) =>
      spawnSync(process.execPath, [CLI_DIST, ...args], { env, input, encoding: "utf-8" });

    // Subcommand --help
    for (const cmd of ["login", "logout", "models"]) {
      const h = runCli([cmd, "--help"]);
      expect(h.status).toBe(0);
      expect(h.stdout).toContain(`onlyloops ${cmd}`);
    }

    // models init & validate & path
    expect(runCli(["models", "init"]).status).toBe(0);
    const val = runCli(["models", "validate", "--json"]);
    expect(val.status).toBe(0);
    expect(JSON.parse(val.stdout).valid).toBe(true);

    // login via --api-key and --key-stdin (with !command)
    const login1 = runCli(["login", "openai", "--api-key", "sk-cli-openai-12345", "--json"]);
    expect(login1.status).toBe(0);
    expect(JSON.parse(login1.stdout).providerId).toBe("openai");

    const marker = path.join(tmp, "cli-cmd-marker.txt");
    const login2 = runCli(
      ["login", "local-openai", "--key-stdin", "--json"],
      `!${process.execPath} -e 'require("fs").writeFileSync(${JSON.stringify(marker)},"ran");console.log("sk-from-cmd")'\n`,
    );
    expect(login2.status).toBe(0);

    // login --list & providers --json MUST NOT execute !command
    const listed = runCli(["login", "--list", "--json"]);
    expect(listed.status).toBe(0);
    expect(JSON.parse(listed.stdout).credentials).toHaveLength(2);

    const provs = runCli(["providers", "--json"]);
    expect(provs.status).toBe(0);
    const provArr = JSON.parse(provs.stdout) as Array<{ id: string; hasCredential: boolean }>;
    expect(provArr.find((p) => p.id === "openai")?.hasCredential).toBe(true);
    expect(provArr.find((p) => p.id === "local-openai")?.hasCredential).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);

    // models list --json & doctor
    const mods = runCli(["models", "list", "--json"]);
    expect(mods.status).toBe(0);
    expect(JSON.parse(mods.stdout).models.some((m: { id: string }) => m.id === "qwen2.5-coder:32b")).toBe(true);

    const doc = runCli(["doctor"]);
    expect(doc.status).toBe(0);
    const docJson = JSON.parse(doc.stdout) as {
      authStore: { path: string; savedCount: number };
      modelsConfig: { path: string; exists: boolean; providerCount: number };
    };
    expect(docJson.authStore.savedCount).toBe(2);
    expect(docJson.modelsConfig.exists).toBe(true);
    expect(docJson.modelsConfig.providerCount).toBe(1);

    // logout
    const out = runCli(["logout", "openai", "--json"]);
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout).removed).toBe(true);
  });

  it("hot-reloads providers via REPL /login, /model, /logout, and /reload", async () => {
    const tmp = makeTempDir();
    const flHome = path.join(tmp, "fl-home");
    const env = { ...process.env, ONLYLOOPS_HOME: flHome, HOME: tmp, OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", GEMINI_API_KEY: "", OPENROUTER_API_KEY: "" };

    // Start the piped REPL with a provider, then replace it via /login.
    await new AuthStorage({ onlyloopsHome: flHome }).set("openai", { type: "api_key", key: "fixture" });
    const child = spawn(process.execPath, [CLI_DIST, "--cwd", tmp, "--sessions-dir", path.join(tmp, "sessions")], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });

    const waitFor = async (substr: string, timeoutMs = 6_000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (stdout.includes(substr)) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`Timed out waiting for "${substr}". stdout=${stdout}\nstderr=${stderr}`);
    };

    try {
      await waitFor("Commands:");
      child.stdin.write("/login openai\n");
      await waitFor("Enter API key for OpenAI");
      child.stdin.write("sk-repl-openai-9999\n");
      await waitFor('Saved api_key credential for "openai" (providers reloaded)');
      child.stdin.write("/model\n");
      await waitFor("gpt-5");
      child.stdin.write("/logout openai\n");
      await waitFor('Logged out "openai" (providers reloaded)');
      child.stdin.write("/reload\n");
      await waitFor("Reloaded: 0 provider(s)");
      child.stdin.write("/exit\n");
      child.stdin.end();

      const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
      expect(exitCode).toBe(0);
    } finally {
      if (!child.killed) child.kill("SIGTERM");
    }
  });
});

describe("PR #42 review regressions: cache isolation, fail-closed auth store, secret echo suppression, OAuth timer disposal", () => {
  it("isolates !command cache per provider/credential env and invalidates on credential update", async () => {
    const tmp = makeTempDir();
    const flHome = path.join(tmp, ".onlyloops");
    fs.mkdirSync(flHome, { recursive: true });

    const seenHeadersA: Array<string | undefined> = [];
    const seenHeadersB: Array<string | undefined> = [];
    const srvA = await startCaptureServer((req) => {
      seenHeadersA.push(req.headers.authorization);
      return {
        body: {
          id: "resp_a",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok-a" }] }],
          usage: { input_tokens: 5, output_tokens: 2 },
        },
      };
    });
    const srvB = await startCaptureServer((req) => {
      seenHeadersB.push(req.headers.authorization);
      return {
        body: {
          id: "resp_b",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok-b" }] }],
          usage: { input_tokens: 5, output_tokens: 2 },
        },
      };
    });

    try {
      const sharedCmd = `!${process.execPath} -e 'process.stdout.write("tok-" + (process.env.VAULT_ACCOUNT || "none") + "-" + (process.env.VAULT_REV || "1"))'`;
      const store = new AuthStorage({ onlyloopsHome: flHome });
      await store.set("vault-a", { type: "api_key", key: sharedCmd, env: { VAULT_ACCOUNT: "acct-a", VAULT_REV: "1" } });
      await store.set("vault-b", { type: "api_key", key: sharedCmd, env: { VAULT_ACCOUNT: "acct-b", VAULT_REV: "1" } });

      fs.writeFileSync(
        path.join(flHome, "models.json"),
        JSON.stringify({
          providers: {
            "vault-a": { baseUrl: srvA.url, api: "openai-responses", models: [{ id: "m-a" }] },
            "vault-b": { baseUrl: srvB.url, api: "openai-responses", models: [{ id: "m-b" }] },
          },
        }),
      );

      const transport = new HttpModelTransport({ oauthTokenStorePath: null, authStorePath: null });
      const providers1 = discoverLocalProviders({ homeDir: tmp, onlyloopsHome: flHome, env: {} });
      const provA1 = providers1.find((p) => p.id === "vault-a")!;
      const provB1 = providers1.find((p) => p.id === "vault-b")!;

      await transport.complete(provA1, {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "m-a",
      });
      await transport.complete(provB1, {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "m-b",
      });

      expect(seenHeadersA[0]).toBe("Bearer tok-acct-a-1");
      expect(seenHeadersB[0]).toBe("Bearer tok-acct-b-1");

      // Updating vault-b env in auth.json invalidates its scope and yields the new token without affecting vault-a
      await store.set("vault-b", { type: "api_key", key: sharedCmd, env: { VAULT_ACCOUNT: "acct-b", VAULT_REV: "2" } });
      const providers2 = discoverLocalProviders({ homeDir: tmp, onlyloopsHome: flHome, env: {} });
      await transport.complete(providers2.find((p) => p.id === "vault-b")!, {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "hi" }],
        tools: [],
        model: "m-b",
      });
      expect(seenHeadersB[1]).toBe("Bearer tok-acct-b-2");

      // Scoped clear works explicitly too
      const counterPath = path.join(tmp, "scope-counter.txt");
      const countCmd = `!${process.execPath} -e 'const fs=require("fs");const p=${JSON.stringify(counterPath)};const n=(fs.existsSync(p)?Number(fs.readFileSync(p,"utf8")):0)+1;fs.writeFileSync(p,String(n));process.stdout.write("val-"+n)'`;
      expect(resolveConfigValue(countCmd, { cacheScope: "p1" })).toBe("val-1");
      expect(resolveConfigValue(countCmd, { cacheScope: "p2" })).toBe("val-2");
      expect(resolveConfigValue(countCmd, { cacheScope: "p1" })).toBe("val-1");
      clearConfigValueCacheForScope("p1");
      expect(resolveConfigValue(countCmd, { cacheScope: "p1" })).toBe("val-3");
      expect(resolveConfigValue(countCmd, { cacheScope: "p2" })).toBe("val-2");
    } finally {
      await srvA.close();
      await srvB.close();
    }
  });

  it("fails closed when auth.json is malformed or unreadable during mutation, preserving original bytes", async () => {
    const tmp = makeTempDir();
    const flHome = path.join(tmp, ".onlyloops");
    fs.mkdirSync(flHome, { recursive: true });
    const authPath = path.join(flHome, "auth.json");
    const corruptedOriginal = `{
  "anthropic": { "type": "api_key", "key": "sk-precious-existing-key" },
  "openai": { "type": "api_key", "key": "sk-also-precious"
  // missing closing brace from manual edit
`;
    fs.writeFileSync(authPath, corruptedOriginal, { mode: 0o600 });

    const store = new AuthStorage({ onlyloopsHome: flHome });
    await expect(store.set("openrouter", { type: "api_key", key: "sk-new" })).rejects.toThrow(/Failed to parse auth store/i);
    await expect(store.remove("anthropic")).rejects.toThrow(/Failed to parse auth store/i);
    await expect(store.clear()).rejects.toThrow(/Failed to parse auth store/i);
    await expect(
      loginProvider("openrouter", { info: () => {}, prompt: async () => "" }, { onlyloopsHome: flHome, apiKey: "sk-new" }),
    ).rejects.toThrow(/Failed to parse auth store/i);

    // Original bytes MUST remain completely untouched!
    expect(fs.readFileSync(authPath, "utf-8")).toBe(corruptedOriginal);

    // Non-object top-level JSON also fails closed
    const arrayOriginal = `["not-an-object"]`;
    fs.writeFileSync(authPath, arrayOriginal, { mode: 0o600 });
    await expect(store.set("openai", { type: "api_key", key: "sk-1" })).rejects.toThrow(/expected a top-level JSON object/i);
    expect(fs.readFileSync(authPath, "utf-8")).toBe(arrayOriginal);
  });

  it("omits source excerpts from JSON parse errors in both auth.json and models.json (no credential fragment leakage)", async () => {
    const tmp = makeTempDir();
    const flHome = path.join(tmp, ".onlyloops");
    fs.mkdirSync(flHome, { recursive: true });

    // Unquoted dummy secret in auth.json triggers V8's excerpt-bearing SyntaxError
    const authPath = path.join(flHome, "auth.json");
    const dummyAuthSecret = "sk-dummy-auth-unquoted-987654321";
    const badAuthRaw = `{
  "openai": { "type": "api_key", "key": ${dummyAuthSecret} }
}`;
    fs.writeFileSync(authPath, badAuthRaw, { mode: 0o600 });

    const store = new AuthStorage({ onlyloopsHome: flHome });
    let authErrMsg = "";
    try {
      await store.set("anthropic", { type: "api_key", key: "sk-other" });
    } catch (err) {
      authErrMsg = err instanceof Error ? err.message : String(err);
    }
    expect(authErrMsg).toContain(authPath);
    expect(authErrMsg).toMatch(/invalid JSON syntax/i);
    expect(authErrMsg).not.toContain("sk-dummy");
    expect(authErrMsg).not.toContain("unquoted");
    expect(authErrMsg).not.toContain("987654321");
    expect(fs.readFileSync(authPath, "utf-8")).toBe(badAuthRaw);

    // Built CLI login also prints safe error without leaking any dummy secret fragment
    const env = { ...process.env, ONLYLOOPS_HOME: flHome, HOME: tmp, OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" };
    const cliLogin = spawnSync(process.execPath, [CLI_DIST, "login", "anthropic", "--api-key", "sk-other"], {
      env,
      encoding: "utf-8",
    });
    expect(cliLogin.status).not.toBe(0);
    const cliLoginCombined = `${cliLogin.stdout}${cliLogin.stderr}`;
    expect(cliLoginCombined).toContain(authPath);
    expect(cliLoginCombined).toMatch(/invalid JSON syntax/i);
    expect(cliLoginCombined).not.toContain("sk-dummy");
    expect(cliLoginCombined).not.toContain("987654321");

    // Unquoted dummy secret in models.json (apiKey / header) triggers safe diagnostic
    const modelsPath = path.join(flHome, "models.json");
    const dummyModelsSecret = "sk-dummy-models-unquoted-112233445";
    const badModelsRaw = `{
  "providers": {
    "gw": { "baseUrl": "http://127.0.0.1:9000", "apiKey": ${dummyModelsSecret} }
  }
}`;
    fs.writeFileSync(modelsPath, badModelsRaw, { mode: 0o600 });

    const loaded = loadModelsConfigFile(modelsPath);
    expect(loaded.diagnostics).toHaveLength(1);
    const diagMsg = loaded.diagnostics[0]!.message;
    expect(diagMsg).toContain(modelsPath);
    expect(diagMsg).toMatch(/invalid JSON syntax/i);
    expect(diagMsg).not.toContain("sk-dummy");
    expect(diagMsg).not.toContain("112233445");

    // Built CLI models validate / doctor never leak dummy secret fragments
    for (const args of [["models", "validate"], ["models", "validate", "--json"], ["doctor"]]) {
      const res = spawnSync(process.execPath, [CLI_DIST, ...args], { env, encoding: "utf-8" });
      const combined = `${res.stdout}${res.stderr}`;
      expect(combined).toContain(modelsPath);
      expect(combined).not.toContain("sk-dummy");
      expect(combined).not.toContain("112233445");
    }

    // Syntax error with numeric position preserves numeric position while omitting secret text
    const badPosModels = `{
  "providers": {
    "gw": { "apiKey": "sk-dummy-pos-556677" }
  `;
    fs.writeFileSync(modelsPath, badPosModels, { mode: 0o600 });
    const loadedPos = loadModelsConfigFile(modelsPath);
    expect(loadedPos.diagnostics[0]!.message).toMatch(/invalid JSON syntax at position \d+/i);
    expect(loadedPos.diagnostics[0]!.message).not.toContain("sk-dummy");
    expect(loadedPos.diagnostics[0]!.message).not.toContain("556677");
  });

  it("suppresses echo for secret prompts in terminal mode, scrubs history, and restores normal echo after completion or cancellation", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let captured = "";
    output.on("data", (d) => {
      captured += d.toString("utf-8");
    });

    const sharedRl = readline.createInterface({ input, output, terminal: true });
    const helper = createPromptHelper(sharedRl);

    try {
      // 1. Secret entry with backspace: key must NOT appear in output or history
      const p1 = helper.ask("Enter API key: ", { secret: true });
      input.write("sk-super-secret-999\x7f8\r");
      expect(await p1).toBe("sk-super-secret-998");
      expect(captured).toContain("Enter API key: ");
      expect(captured).not.toContain("sk-super-secret");

      // 2. Cancellation via Ctrl+C (SIGINT) during secret prompt must NOT leak secret and must restore echo
      const p2 = helper.ask("Enter API key 2: ", { secret: true });
      input.write("sk-cancelled-secret\x03");
      await expect(p2).rejects.toThrow(/cancelled/i);
      expect(captured).not.toContain("sk-cancelled-secret");

      // 3. Subsequent normal prompt echoes normally and works cleanly on the shared REPL readline
      const p3 = helper.ask("Normal prompt: ");
      input.write("visible-value\r");
      expect(await p3).toBe("visible-value");
      expect(captured).toContain("visible-value");
      expect((sharedRl as readline.Interface & { history?: string[] }).history).toEqual(["visible-value"]);
    } finally {
      helper.close();
      sharedRl.close();
    }
  });

  it("disposes loopback OAuth callback wait timer when manual pasted code wins so standalone process exits immediately", async () => {
    const tmp = makeTempDir();
    const flHome = path.join(tmp, ".onlyloops");
    fs.mkdirSync(flHome, { recursive: true });

    // Spawn a real standalone child process running loginProvider("openrouter") with a 5-minute callback timeout
    // and pasting the code immediately; if the 5-minute timer leaks, this child will NOT exit within 5s.
    const script = `
      import { loginProvider } from ${JSON.stringify(path.resolve(process.cwd(), "dist/modules/discovery-router/login.js"))};
      const fetchFn = async () => new Response(JSON.stringify({ key: "sk-or-v1-fast-exit" }), { status: 200 });
      const res = await loginProvider(
        "openrouter",
        {
          info: () => {},
          prompt: async () => "http://localhost:3000/callback?code=pasted-code-123",
        },
        {
          onlyloopsHome: ${JSON.stringify(flHome)},
          method: "oauth",
          callbackPort: 0,
          noBrowser: true,
          timeoutMs: 300_000,
          fetchFn,
        },
      );
      process.stdout.write(JSON.stringify(res));
    `;

    const start = Date.now();
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf-8",
      timeout: 5_000,
    });
    const elapsed = Date.now() - start;

    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    expect(elapsed).toBeLessThan(4_500);
    expect(JSON.parse(res.stdout).credentialType).toBe("api_key");
  });
});
