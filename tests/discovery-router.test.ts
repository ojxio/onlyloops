import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  collectKnownSecrets,
  discoverLocalProviders,
  ProviderRouter,
  sanitizeProviders,
} from "../src/modules/discovery-router/index.js";

function makeFakeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-home-"));

  // OnlyLoops's own Pi-aligned ~/.onlyloops/{models,auth}.json
  fs.mkdirSync(path.join(home, ".onlyloops"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".onlyloops", "models.json"),
    JSON.stringify({
      providers: {
        "examplegw-codex": {
          name: "Example Codex",
          baseUrl: "http://127.0.0.1:3425/v1",
          api: "openai-responses",
          models: ["demo/gpt-5", "demo/gpt-5-mini"],
        },
        examplegw: {
          name: "Example Claude",
          baseUrl: "http://127.0.0.1:42529",
          api: "anthropic-messages",
          models: [{ id: "claude-opus-4-6", contextWindow: 200000 }],
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(home, ".onlyloops", "auth.json"),
    JSON.stringify({
      "examplegw-codex": { type: "api_key", key: "sk-examplegw-codex-secret-123456" },
      examplegw: { type: "api_key", key: "sk-examplegw-claude-secret-987654" },
    }),
  );

  // Foreign CLI configs (~/.pi, ~/.codex, ~/.freehand, ~/.claude) MUST be ignored
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "models.json"),
    JSON.stringify({
      providers: {
        "foreign-pi": { baseUrl: "http://127.0.0.1:1111/v1", api: "openai-responses", apiKey: "sk-foreign-pi-111111", models: ["m1"] },
      },
    }),
  );
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".codex", "config.toml"),
    `model = "demo/gpt-5.2-mini"\nmodel_provider = "gw1"\n\n[model_providers.gw1]\nbase_url = "http://127.0.0.1:9999/v1"\nenv_key = "CUSTOM_GW_KEY"\nwire_api = "responses"\n`,
  );
  fs.writeFileSync(
    path.join(home, ".codex", "auth.json"),
    JSON.stringify({ tokens: { access_token: "oauth-chatgpt-token-abcdef123456" } }),
  );
  fs.mkdirSync(path.join(home, ".freehand"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".freehand", "auth.json"),
    JSON.stringify({ anthropic_api_key: "sk-ant-freehand-secret-777777" }),
  );
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".claude", ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-foreign-888888", refreshToken: "sk-ant-ort01-foreign-888888" } }),
  );

  return home;
}

describe("discovery-router module", () => {
  it("discovers only ~/.onlyloops/{models,auth}.json and env vars with pure unprefixed Pi IDs, ignoring foreign CLI configs", () => {
    const home = makeFakeHome();
    const providers = discoverLocalProviders({
      homeDir: home,
      env: { CUSTOM_GW_KEY: "sk-codex-gw-secret-555555", OPENAI_API_KEY: "sk-env-openai-secret-999999" },
    });

    const ids = providers.map((p) => p.id);
    expect(ids).toEqual(["examplegw-codex", "examplegw", "openai"]);
    // Never emits colon-prefixed IDs or scrapes ~/.pi, ~/.codex, ~/.freehand, ~/.claude
    expect(ids.every((id) => !id.includes(":"))).toBe(true);
    expect(ids).not.toContain("foreign-pi");
    expect(ids).not.toContain("pi:foreign-pi");
    expect(ids).not.toContain("codex:gw1");
    expect(ids).not.toContain("codex:chatgpt-oauth");
    expect(ids).not.toContain("freehand:anthropic");
    expect(ids).not.toContain("claude:oauth");
    expect(ids).not.toContain("env:openai");

    const sanitized = sanitizeProviders(providers);
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain("sk-examplegw-codex-secret");
    expect(serialized).not.toContain("sk-examplegw-claude-secret");
    expect(serialized).not.toContain("sk-env-openai-secret");

    const secrets = collectKnownSecrets(providers);
    expect(secrets).toContain("sk-examplegw-codex-secret-123456");
    expect(secrets).toContain("sk-examplegw-claude-secret-987654");
    expect(secrets).toContain("sk-env-openai-secret-999999");
    expect(secrets).not.toContain("sk-codex-gw-secret-555555");
    expect(secrets).not.toContain("oauth-chatgpt-token-abcdef123456");
  });

  it("maintains sticky cache affinity and fails over with cooldown on 429/errors", () => {
    const home = makeFakeHome();
    const providers = discoverLocalProviders({ homeDir: home, env: {} });
    const router = new ProviderRouter({ providers, cooldownMs: 30_000 });

    const t1 = router.resolve({ sessionId: "s1", requestedModel: "auto", turn: 1, promptPreview: "hi" });
    const t2 = router.resolve({ sessionId: "s1", requestedModel: "auto", turn: 2, promptPreview: "hi" });
    expect(t1.provider.id).toBe("examplegw-codex");
    expect(t2.provider.id).toBe(t1.provider.id);

    // Mark primary as cooling down -> auto fails over to secondary (examplegw)
    router.markCooldown(t1.provider.id);
    const t3 = router.resolve({
      sessionId: "s1",
      requestedModel: "auto",
      turn: 3,
      promptPreview: "hi",
      failedProviderIds: new Set([t1.provider.id]),
    });
    expect(t3.provider.id).toBe("examplegw");
    expect(t3.model).toBe("claude-opus-4-6");
  });

  it("supports plugin-registered VirtualModels", () => {
    const home = makeFakeHome();
    const providers = discoverLocalProviders({ homeDir: home, env: {} });
    const router = new ProviderRouter({
      providers,
      virtualModels: [
        {
          id: "claude-first",
          name: "Claude First",
          route: ({ availableProviders }) => {
            const p = availableProviders.find((x) => x.api === "anthropic-messages");
            return p ? { provider: p, model: p.defaultModel ?? "claude-opus-4-6" } : undefined;
          },
        },
      ],
    });

    const target = router.resolve({
      sessionId: "s2",
      requestedModel: "claude-first",
      turn: 1,
      promptPreview: "refactor",
    });
    expect(target.provider.api).toBe("anthropic-messages");
  });

  it("routes by pure --provider ID, canonical aliases, provider/model shorthand, and API family", () => {
    const home = makeFakeHome();
    const providers = discoverLocalProviders({
      homeDir: home,
      env: { GEMINI_API_KEY: "sk-gemini-env-123456" },
    });
    const router = new ProviderRouter({ providers });

    // Pure --provider ID with slash-containing model ID
    const pinned = router.resolve({
      sessionId: "s-pin",
      requestedProviderId: "examplegw-codex",
      requestedModel: "demo/gpt-5",
      turn: 1,
      promptPreview: "check",
    });
    expect(pinned.provider.id).toBe("examplegw-codex");
    expect(pinned.model).toBe("demo/gpt-5");

    // Colon-prefixed foreign IDs are rejected
    expect(() =>
      router.resolve({
        sessionId: "s-bad",
        requestedProviderId: "codex:examplegw-codex",
        requestedModel: "demo/gpt-5",
        turn: 1,
        promptPreview: "check",
      }),
    ).toThrow(/not found/);

    // Canonical alias (gemini -> google) works for both --provider and provider/model shorthand
    const gemPinned = router.resolve({
      sessionId: "s-gem-1",
      requestedProviderId: "gemini",
      requestedModel: "gemini-2.5-pro",
      turn: 1,
      promptPreview: "hi",
    });
    expect(gemPinned.provider.id).toBe("google");

    const gemShort = router.resolve({
      sessionId: "s-gem-2",
      requestedModel: "google/gemini-2.5-flash",
      turn: 1,
      promptPreview: "hi",
    });
    expect(gemShort.provider.id).toBe("google");
    expect(gemShort.model).toBe("gemini-2.5-flash");

    // Unlisted claude-* model routes to Anthropic provider by API family
    const claudeTarget = router.resolve({
      sessionId: "s-claude",
      requestedModel: "claude-sonnet-4-6",
      turn: 1,
      promptPreview: "check",
    });
    expect(claudeTarget.provider.api).toBe("anthropic-messages");
    expect(claudeTarget.model).toBe("claude-sonnet-4-6");
  });

  it("falls back by priority instead of heuristic prefix matching for unlisted models", () => {
    const router = new ProviderRouter({
      providers: [
        {
          id: "openai-gw",
          name: "OpenAI GW",
          source: "onlyloops",
          api: "openai-responses",
          baseUrl: "http://127.0.0.1:3425/v1",
          apiKey: "sk-openai-gw",
          authMode: "api_key",
          models: [{ id: "codex/gpt-5.1-mini" }],
          defaultModel: "codex/gpt-5.1-mini",
          priority: 95,
        },
        {
          id: "anthropic-gw",
          name: "Anthropic GW",
          source: "onlyloops",
          api: "anthropic-messages",
          baseUrl: "http://127.0.0.1:42529",
          apiKey: "sk-anthropic-gw",
          authMode: "api_key",
          models: [{ id: "demo/claude-opus-4-6" }],
          defaultModel: "demo/claude-opus-4-6",
          priority: 90,
        },
        {
          id: "secondary-openai",
          name: "Secondary OpenAI GW",
          source: "onlyloops",
          api: "openai-responses",
          baseUrl: "http://127.0.0.1:9999/v1",
          apiKey: "sk-secondary-openai",
          authMode: "api_key",
          models: [{ id: "demo/gpt-5.2-mini" }],
          defaultModel: "demo/gpt-5.2-mini",
          priority: 88,
        },
      ],
    });

    const geminiTarget = router.resolve({
      sessionId: "s-gemini",
      requestedModel: "demo/gemini-2.5-pro",
      turn: 1,
      promptPreview: "hi",
    });
    expect(geminiTarget.provider.id).toBe("openai-gw");

    const unknownFamilyTarget = router.resolve({
      sessionId: "s-other",
      requestedModel: "demo/glm-5.3",
      turn: 1,
      promptPreview: "hi",
    });
    expect(unknownFamilyTarget.provider.id).toBe("openai-gw");

    const claudeGroupTarget = router.resolve({
      sessionId: "s-claude-group",
      requestedModel: "demo/claude-sonnet-4-6",
      turn: 1,
      promptPreview: "hi",
    });
    expect(claudeGroupTarget.provider.id).toBe("anthropic-gw");
  });

  it("registers models.json built-in alias 'gemini' under canonical 'google', retains auth storage key, and resolves both google and gemini", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-alias-"));
    const flHome = path.join(home, ".onlyloops");
    fs.mkdirSync(flHome, { recursive: true });
    fs.writeFileSync(
      path.join(flHome, "models.json"),
      JSON.stringify({
        providers: {
          gemini: {
            baseUrl: "https://gemini-proxy.internal/v1beta",
            models: [{ id: "gemini-2.5-pro" }],
          },
        },
      }),
    );

    // Case 1: models.json uses alias "gemini" + GEMINI_API_KEY env var
    const envCase = discoverLocalProviders({
      homeDir: home,
      onlyloopsHome: flHome,
      env: { GEMINI_API_KEY: "sk-env-gemini-123456" },
    });
    expect(envCase.map((p) => p.id)).toEqual(["google"]);
    expect(envCase[0]?.baseUrl).toBe("https://gemini-proxy.internal/v1beta");
    expect(envCase[0]?.apiKey).toBe("sk-env-gemini-123456");
    expect(envCase[0]?.authProviderId).toBe("google");

    const router = new ProviderRouter({ providers: envCase });
    expect(
      router.resolve({ sessionId: "s1", requestedProviderId: "google", requestedModel: "gemini-2.5-pro", turn: 1, promptPreview: "hi" }).provider.id,
    ).toBe("google");
    expect(
      router.resolve({ sessionId: "s2", requestedProviderId: "gemini", requestedModel: "gemini-2.5-pro", turn: 1, promptPreview: "hi" }).provider.id,
    ).toBe("google");
    expect(
      router.resolve({ sessionId: "s3", requestedModel: "google/gemini-2.5-pro", turn: 1, promptPreview: "hi" }),
    ).toMatchObject({ provider: { id: "google" }, model: "gemini-2.5-pro" });
    expect(
      router.resolve({ sessionId: "s4", requestedModel: "gemini/gemini-2.5-pro", turn: 1, promptPreview: "hi" }),
    ).toMatchObject({ provider: { id: "google" }, model: "gemini-2.5-pro" });

    // Case 2: auth.json stores credential under alias key "gemini" -> provider ID is canonical "google", authProviderId retains "gemini"
    fs.writeFileSync(
      path.join(flHome, "auth.json"),
      JSON.stringify({
        gemini: { type: "oauth", access: "gem-acc-1", refresh: "gem-ref-1", expires: Date.now() + 60_000 },
      }),
    );
    const aliasAuthCase = discoverLocalProviders({ homeDir: home, onlyloopsHome: flHome, env: {} });
    expect(aliasAuthCase.map((p) => p.id)).toEqual(["google"]);
    expect(aliasAuthCase[0]?.apiKey).toBe("gem-acc-1");
    expect(aliasAuthCase[0]?.authProviderId).toBe("gemini");
  });

  it("rejects removed legacy source prefixes in provider/model shorthand before generic fallback while preserving literal model IDs", () => {
    const router = new ProviderRouter({
      providers: [
        {
          id: "openai",
          name: "OpenAI",
          source: "env",
          api: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "sk-openai-123456",
          authMode: "api_key",
          models: [{ id: "gpt-5" }],
          defaultModel: "gpt-5",
          priority: 60,
        },
        {
          id: "custom-gw",
          name: "Custom Gateway",
          source: "onlyloops",
          api: "openai-responses",
          baseUrl: "http://127.0.0.1:9000/v1",
          apiKey: "sk-gw-123456",
          authMode: "api_key",
          models: [{ id: "env:openai/literal-catalog-model" }],
          defaultModel: "env:openai/literal-catalog-model",
          priority: 100,
        },
      ],
    });

    // Legacy prefixes in -m provider/model shorthand MUST throw rather than falling back to generic routing
    for (const legacyModel of [
      "env:openai/gpt-5",
      "codex:example-gateway/demo/gpt-5",
      "pi:examplegw-codex/gpt-5",
      "freehand:anthropic/claude-sonnet-4-5",
      "claude:oauth/claude-sonnet-4-5",
    ]) {
      expect(() =>
        router.resolve({ sessionId: "s-legacy", requestedModel: legacyModel, turn: 1, promptPreview: "hi" }),
      ).toThrow(/legacy source prefixes were removed/i);
    }

    // Legacy prefixes in --provider also fail with a clear error
    expect(() =>
      router.resolve({
        sessionId: "s-legacy-flag",
        requestedProviderId: "env:openai",
        requestedModel: "gpt-5",
        turn: 1,
        promptPreview: "hi",
      }),
    ).toThrow(/legacy source prefixes were removed/i);

    // Registered literal model ID that happens to look like a prefixed string is still preserved
    const literalTarget = router.resolve({
      sessionId: "s-literal",
      requestedModel: "env:openai/literal-catalog-model",
      turn: 1,
      promptPreview: "hi",
    });
    expect(literalTarget.provider.id).toBe("custom-gw");
    expect(literalTarget.model).toBe("env:openai/literal-catalog-model");
  });
});
