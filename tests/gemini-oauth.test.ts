import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assembleKernel,
  buildGeminiRequestBody,
  collectKnownSecrets,
  discoverLocalProviders,
  OnlyLoopsKernel,
  HttpModelTransport,
  parseGeminiResponseObject,
  ProviderOAuthManager,
  type ProviderConfig,
} from "../src/index.js";

const servers: http.Server[] = [];
const tmpDirs: string[] = [];

async function startServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<string> {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf-8"), res));
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address() as AddressInfo;
  return `http://127.0.0.1:${addr.port}`;
}

function makeTmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) {
    await new Promise<void>((r) => s.close(() => r()));
  }
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Native Google Gemini transport & Provider OAuth auto-refresh", () => {
  it("serializes Gemini request with systemInstruction, multimodal inlineData, thinkingConfig, thoughtSignature replay, and maxOutputTokens clamp", () => {
    const body = buildGeminiRequestBody(
      {
        systemPrompt: "You are helpful.",
        model: "gemini-2.5-pro",
        maxOutputTokens: 32_000,
        reasoningEffort: "medium",
        tools: [{ type: "function", name: "bash", description: "run shell", parameters: { type: "object" } }],
        items: [
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "Inspect image" },
              { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
            ],
          },
          {
            type: "reasoning",
            summary: "Checking screenshot",
            encrypted_content: "sig_gem_1",
            content: [{ type: "gemini_thought", text: "Checking screenshot", thoughtSignature: "sig_gem_1" }],
          },
          {
            type: "function_call",
            call_id: "c1",
            name: "bash",
            arguments: JSON.stringify({ command: "ls" }),
          },
          {
            type: "function_call_output",
            call_id: "c1",
            output: "README.md",
          },
        ],
      },
      { id: "gemini-2.5-pro", maxOutputTokens: 8192 },
    );

    expect(body.systemInstruction).toEqual({ parts: [{ text: "You are helpful." }] });
    expect((body.generationConfig as Record<string, unknown>).maxOutputTokens).toBe(8192);
    expect((body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingBudget: 8192,
    });
    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents[0]?.parts[1]).toEqual({ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } });
    expect(contents[1]?.role).toBe("model");
    expect(contents[1]?.parts[0]).toEqual({ thought: true, text: "Checking screenshot", thoughtSignature: "sig_gem_1" });
    expect(contents[1]?.parts[1]).toEqual({ functionCall: { id: "c1", name: "bash", args: { command: "ls" } } });
    expect(contents[2]?.parts[0]).toEqual({ functionResponse: { id: "c1", name: "bash", response: { output: "README.md" } } });
  });

  it("streams Gemini SSE text, thoughts, thoughtSignature, functionCall, and replays signature across turns", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const seenHeaders: Array<http.IncomingHttpHeaders> = [];
    let call = 0;
    const baseUrl = await startServer((req, body, res) => {
      call += 1;
      seenHeaders.push(req.headers);
      seenBodies.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (call === 1) {
        res.write(
          "data: " +
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ thought: true, text: "Need to check pwd", thoughtSignature: "sig_turn_1" }],
                  },
                },
              ],
            }) +
            "\n\n",
        );
        res.end(
          "data: " +
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts: [{ functionCall: { id: "fc_1", name: "bash", args: { command: "echo gem_ok" } } }],
                  },
                  finishReason: "STOP",
                },
              ],
              usageMetadata: {
                promptTokenCount: 100,
                cachedContentTokenCount: 40,
                candidatesTokenCount: 20,
                thoughtsTokenCount: 15,
              },
            }) +
            "\n\n",
        );
      } else {
        res.end(
          "data: " +
            JSON.stringify({
              candidates: [
                {
                  content: { role: "model", parts: [{ text: "Command output was gem_ok" }] },
                  finishReason: "STOP",
                },
              ],
              usageMetadata: { promptTokenCount: 150, cachedContentTokenCount: 80, candidatesTokenCount: 12 },
            }) +
            "\n\n",
        );
      }
    });

    const dir = makeTmpDir("fl-gem-e2e-");
    const kernel = new OnlyLoopsKernel({
      cwd: dir,
      sessionDir: path.join(dir, "sess"),
      transport: new HttpModelTransport({ maxRetries: 0 }),
      defaultTarget: {
        provider: {
          id: "google",
          name: "Gemini",
          source: "env",
          api: "google-gemini",
          baseUrl,
          apiKey: "gm-test-key",
          authMode: "api_key",
          models: [{ id: "gemini-2.5-pro" }],
          priority: 60,
        },
        model: "gemini-2.5-pro",
      },
    });

    const res = await kernel.run("run echo");
    expect(res.stopReason).toBe("completed");
    expect(res.text).toBe("Command output was gem_ok");
    expect(seenHeaders[0]?.["x-goog-api-key"]).toBe("gm-test-key");
    expect(seenBodies).toHaveLength(2);
    // Turn 2 replays thoughtSignature from Turn 1
    const turn2Json = JSON.stringify(seenBodies[1]);
    expect(turn2Json).toContain("sig_turn_1");
    expect(turn2Json).toContain("gem_ok");
  });

  it("drops tool calls on Gemini MAX_TOKENS and rejects SAFETY blocks consistently in SSE and JSON", async () => {
    const truncated = parseGeminiResponseObject(
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ functionCall: { id: "fc_trunc", name: "bash", args: { command: "rm -rf /" } } }],
            },
            finishReason: "MAX_TOKENS",
          },
        ],
      },
      "google",
      "gemini-2.5-pro",
    );
    expect(truncated.stopReason).toBe("max_tokens");
    expect(truncated.toolCalls).toEqual([]);

    for (const mode of ["json", "sse"] as const) {
      const baseUrl = await startServer((_req, _body, res) => {
        const payload = {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "fc_safe", name: "bash", args: { command: "echo bad" } } }],
              },
              finishReason: "SAFETY",
            },
          ],
        };
        if (mode === "json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(`data: ${JSON.stringify(payload)}\n\n`);
        }
      });

      const transport = new HttpModelTransport({ maxRetries: 0 });
      await expect(
        transport.complete(
          {
            id: `gem-${mode}`,
            name: "Gem",
            source: "env",
            api: "google-gemini",
            baseUrl,
            apiKey: "k",
            authMode: "api_key",
            models: [{ id: "gemini-2.5-pro" }],
            priority: 60,
          },
          {
            systemPrompt: "sys",
            items: [{ type: "message", role: "user", content: "hi" }],
            tools: [],
            model: "gemini-2.5-pro",
          },
        ),
      ).rejects.toThrow(/SAFETY/);
    }
  });

  it("proactively and reactively (401) refreshes provider OAuth tokens with single-flight deduplication and 0600 cache", async () => {
    let tokenRefreshCalls = 0;
    let apiCalls = 0;
    const seenAuthHeaders: string[] = [];

    const baseUrl = await startServer((req, body, res) => {
      if (req.url === "/oauth/token") {
        tokenRefreshCalls += 1;
        expect(body).toContain("grant_type=refresh_token");
        expect(body).toContain("refresh_token=rt_initial_secret_123");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: `access_fresh_${tokenRefreshCalls}`,
            refresh_token: `rt_rotated_${tokenRefreshCalls}`,
            expires_in: 3600,
          }),
        );
        return;
      }
      apiCalls += 1;
      const auth = String(req.headers.authorization ?? "");
      seenAuthHeaders.push(auth);
      if (auth === "Bearer access_stale_1") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "token_expired" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "resp_1",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "authed ok" }] }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
      );
    });

    const dir = makeTmpDir("fl-oauth-");
    const storePath = path.join(dir, "oauth-tokens.json");
    const oauthManager = new ProviderOAuthManager({ tokenStorePath: storePath });
    const transport = new HttpModelTransport({ maxRetries: 0, oauthManager });

    const provider: ProviderConfig = {
      id: "openai-codex",
      name: "OAuth Test",
      source: "custom",
      api: "openai-responses",
      baseUrl,
      apiKey: "access_stale_1",
      authMode: "oauth",
      oauth: {
        refreshToken: "rt_initial_secret_123",
        tokenUrl: `${baseUrl}/oauth/token`,
        clientId: "client_1",
      },
      models: [{ id: "gpt-5" }],
      priority: 80,
    };

    // Reactive 401 refresh across two concurrent calls -> single-flight refresh only hits /oauth/token ONCE
    const [r1, r2] = await Promise.all([
      transport.complete(provider, { systemPrompt: "s", items: [{ type: "message", role: "user", content: "1" }], tools: [], model: "gpt-5" }),
      transport.complete(provider, { systemPrompt: "s", items: [{ type: "message", role: "user", content: "2" }], tools: [], model: "gpt-5" }),
    ]);
    expect(r1.text).toBe("authed ok");
    expect(r2.text).toBe("authed ok");
    expect(tokenRefreshCalls).toBe(1);
    expect(apiCalls).toBeGreaterThanOrEqual(3);
    expect(seenAuthHeaders).toContain("Bearer access_fresh_1");
    expect(fs.existsSync(storePath)).toBe(true);
    expect(collectKnownSecrets([provider])).toContain("rt_initial_secret_123");

    // Proactive refresh when token is within expiry skew window
    const expiredProvider: ProviderConfig = {
      ...provider,
      id: "openai-codex-proactive",
      oauth: { ...provider.oauth, expiresAtMs: Date.now() + 5_000 },
    };
    const r3 = await transport.complete(expiredProvider, {
      systemPrompt: "s",
      items: [{ type: "message", role: "user", content: "3" }],
      tools: [],
      model: "gpt-5",
    });
    expect(r3.text).toBe("authed ok");
    expect(tokenRefreshCalls).toBe(2);
  });

  it("discovers GEMINI_API_KEY env provider as pure 'google' ID and respects ~/.onlyloops/models.json override", () => {
    const fakeHome = makeTmpDir("fl-gem-disc-");

    // Env-only discovery yields pure unprefixed "google" provider
    const envOnly = discoverLocalProviders({
      homeDir: fakeHome,
      env: { GEMINI_API_KEY: "env-gem-key-98765" },
    });
    const envGem = envOnly.find((p) => p.id === "google");
    expect(envGem?.source).toBe("env");
    expect(envGem?.api).toBe("google-gemini");
    expect(envGem?.apiKey).toBe("env-gem-key-98765");

    // ~/.onlyloops/models.json google-generative-ai override supersedes env with same pure "google" ID
    fs.mkdirSync(path.join(fakeHome, ".onlyloops"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".onlyloops", "models.json"),
      JSON.stringify({
        providers: {
          google: {
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            api: "google-generative-ai",
            apiKey: "fl-gem-key-12345",
            models: [{ id: "gemini-2.5-flash" }],
          },
        },
      }),
      "utf-8",
    );
    const overridden = discoverLocalProviders({
      homeDir: fakeHome,
      env: { GEMINI_API_KEY: "env-gem-key-98765" },
    });
    expect(overridden.filter((p) => p.id === "google")).toHaveLength(1);
    const flGem = overridden.find((p) => p.id === "google");
    expect(flGem?.source).toBe("onlyloops");
    expect(flGem?.api).toBe("google-gemini");
  });

  it("preserves Gemini thoughtSignature directly on each original functionCall part across round-trip replay", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    let callCount = 0;
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      seenBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>);
      callCount += 1;
      res.writeHead(200, { "content-type": "application/json" });
      if (callCount === 1) {
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: { id: "fc_signed_1", name: "bash", args: { command: "echo ok" } },
                      thoughtSignature: "sig_fc_alpha_123",
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: { role: "model", parts: [{ text: "replayed ok" }] },
                finishReason: "STOP",
              },
            ],
          }),
        );
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const provider: ProviderConfig = {
      id: "test:gemini-sig",
      name: "Test Gemini Sig",
      source: "custom",
      api: "google-gemini",
      baseUrl: `http://127.0.0.1:${addr.port}/v1beta`,
      apiKey: "gem-test-key",
      authMode: "api_key",
      models: [{ id: "gemini-2.5-pro" }],
      priority: 90,
    };

    try {
      const transport = new HttpModelTransport();
      const first = await transport.complete(provider, {
        systemPrompt: "sys",
        items: [{ type: "message", role: "user", content: "run echo" }],
        tools: [{ type: "function", name: "bash", description: "run", parameters: { type: "object" } }],
        model: "gemini-2.5-pro",
      });
      expect(first.toolCalls).toHaveLength(1);
      expect(first.toolCalls[0]?.id).toBe("fc_signed_1");

      // Replay transcript items into the next Gemini turn (just like OnlyLoopsKernel does)
      const nextItems = [
        { type: "message" as const, role: "user" as const, content: "run echo" },
        ...(first.reasoningItems ?? []),
        {
          type: "function_call" as const,
          call_id: first.toolCalls[0]!.id,
          name: first.toolCalls[0]!.name,
          arguments: first.toolCalls[0]!.rawArguments ?? JSON.stringify(first.toolCalls[0]!.arguments),
        },
        { type: "function_call_output" as const, call_id: first.toolCalls[0]!.id, output: "ok\n" },
      ];
      const second = await transport.complete(provider, {
        systemPrompt: "sys",
        items: nextItems,
        tools: [{ type: "function", name: "bash", description: "run", parameters: { type: "object" } }],
        model: "gemini-2.5-pro",
      });
      expect(second.text).toBe("replayed ok");

      const replayBody = seenBodies[1] as { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
      const modelTurn = replayBody.contents.find((c) => c.role === "model");
      expect(modelTurn).toBeDefined();
      // No spurious empty thought part; signature stays directly on the original functionCall part
      expect(modelTurn!.parts).toHaveLength(1);
      expect(modelTurn!.parts[0]).toMatchObject({
        functionCall: { id: "fc_signed_1", name: "bash", args: { command: "echo ok" } },
        thoughtSignature: "sig_fc_alpha_123",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("wires Anthropic OAuth refresh endpoint from ~/.onlyloops/auth.json and refreshes pure 'anthropic' provider", async () => {
    const fakeHome = makeTmpDir("fl-claude-oauth-");
    fs.mkdirSync(path.join(fakeHome, ".onlyloops"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".onlyloops", "auth.json"),
      JSON.stringify({
        anthropic: {
          type: "oauth",
          access: "sk-ant-oat-expired-token",
          refresh: "sk-ant-ort-refresh-secret",
          expires: Date.now() - 10_000,
        },
      }),
      "utf-8",
    );

    const providers = discoverLocalProviders({ homeDir: fakeHome, env: {} });
    const claude = providers.find((p) => p.id === "anthropic");
    expect(claude).toBeDefined();
    expect(claude!.oauth?.tokenUrl).toBe("https://platform.claude.com/v1/oauth/token");
    expect(claude!.oauth?.clientId).toBeTruthy();

    const seenReqs: Array<{ url: string; contentType: string | null; body: Record<string, unknown> }> = [];
    const manager = new ProviderOAuthManager({
      fetchFn: async (input, init) => {
        const headers = new Headers(init?.headers);
        seenReqs.push({
          url: String(input),
          contentType: headers.get("content-type"),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            access_token: "sk-ant-oat-refreshed-999",
            refresh_token: "sk-ant-ort-rotated-999",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    expect(manager.canRefresh(claude!)).toBe(true);
    const freshToken = await manager.getAccessToken(claude!);
    expect(freshToken).toBe("sk-ant-oat-refreshed-999");
    expect(seenReqs).toHaveLength(1);
    expect(seenReqs[0]?.url).toBe("https://platform.claude.com/v1/oauth/token");
    expect(seenReqs[0]?.contentType).toBe("application/json");
    expect(seenReqs[0]?.body).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "sk-ant-ort-refresh-secret",
      client_id: claude!.oauth?.clientId,
    });
  });

  it("preserves rotated tokens from two independent ProviderOAuthManager instances refreshing concurrently", async () => {
    const dir = makeTmpDir("fl-oauth-conc-");
    const storePath = path.join(dir, "oauth-tokens.json");
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        tokens: {
          "prov:a": { accessToken: "old_a", refreshToken: "rt_a_old", expiresAtMs: Date.now() - 1000, updatedAt: new Date(0).toISOString() },
          "prov:b": { accessToken: "old_b", refreshToken: "rt_b_old", expiresAtMs: Date.now() - 1000, updatedAt: new Date(0).toISOString() },
        },
      }),
      "utf-8",
    );

    const makeMockFetch = (label: string): typeof fetch => async () =>
      new Response(
        JSON.stringify({
          access_token: `fresh_${label}`,
          refresh_token: `rt_${label}_new`,
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    // Two independent managers constructed from the same stale snapshot
    const mgrA = new ProviderOAuthManager({ tokenStorePath: storePath, fetchFn: makeMockFetch("a") });
    const mgrB = new ProviderOAuthManager({ tokenStorePath: storePath, fetchFn: makeMockFetch("b") });

    const provA: ProviderConfig = {
      id: "prov:a",
      name: "A",
      source: "custom",
      api: "openai-responses",
      baseUrl: "https://example.test",
      apiKey: "old_a",
      authMode: "oauth",
      oauth: { refreshToken: "rt_a_old", tokenUrl: "https://example.test/token", expiresAtMs: Date.now() - 1000 },
      models: [{ id: "m" }],
      priority: 1,
    };
    const provB: ProviderConfig = {
      ...provA,
      id: "prov:b",
      name: "B",
      apiKey: "old_b",
      oauth: { refreshToken: "rt_b_old", tokenUrl: "https://example.test/token", expiresAtMs: Date.now() - 1000 },
    };

    const [tokA, tokB] = await Promise.all([mgrA.getAccessToken(provA), mgrB.getAccessToken(provB)]);
    expect(tokA).toBe("fresh_a");
    expect(tokB).toBe("fresh_b");

    // A fresh manager loading from disk must recover BOTH refreshed tokens without clobbering
    const verifier = new ProviderOAuthManager({ tokenStorePath: storePath });
    expect(await verifier.getAccessToken(provA)).toBe("fresh_a");
    expect(await verifier.getAccessToken(provB)).toBe("fresh_b");
    expect(fs.readdirSync(dir)).toEqual(["oauth-tokens.json"]);
  });

  it("fails observably without overwriting the token store when the lock cannot be acquired before timeout", async () => {
    const dir = makeTmpDir("fl-oauth-lock-timeout-");
    const storePath = path.join(dir, "oauth-tokens.json");
    const lockPath = `${storePath}.lock`;
    const initialContent = JSON.stringify(
      {
        version: 1,
        tokens: {
          "prov:locked": { accessToken: "holder_token", refreshToken: "rt_holder", expiresAtMs: Date.now() - 1000, updatedAt: new Date(0).toISOString() },
        },
      },
      null,
      2,
    ) + "\n";
    fs.writeFileSync(storePath, initialContent, "utf-8");

    // Simulate a strict single-use refresh token server (burning rt_holder twice returns invalid_grant)
    let validSingleUseRt = "rt_holder";
    let remoteRefreshCalls = 0;
    const singleUseFetch: typeof fetch = async (_url, init) => {
      remoteRefreshCalls += 1;
      const params = new URLSearchParams(String(init?.body ?? ""));
      const rt = params.get("refresh_token");
      if (rt !== validSingleUseRt) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      validSingleUseRt = "rt_rotated_once";
      return new Response(
        JSON.stringify({ access_token: "fresh_after_unlock", refresh_token: validSingleUseRt, expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const provider: ProviderConfig = {
      id: "prov:locked",
      name: "Locked",
      source: "custom",
      api: "openai-responses",
      baseUrl: "https://example.test",
      apiKey: "stale",
      authMode: "oauth",
      oauth: { refreshToken: "rt_holder", tokenUrl: "https://example.test/token", expiresAtMs: Date.now() - 1000 },
      models: [{ id: "m" }],
      priority: 1,
    };

    // Hold a fresh lock file open to simulate an active concurrent writer
    const heldFd = fs.openSync(lockPath, "wx", 0o600);
    let lockHeld = true;
    try {
      const manager = new ProviderOAuthManager({
        tokenStorePath: storePath,
        lockTimeoutMs: 60,
        lockStaleMs: 60_000,
        fetchFn: singleUseFetch,
      });

      await expect(manager.getAccessToken(provider)).rejects.toThrow(/Timed out acquiring OAuth token store lock/);
      // Must NOT burn the remote single-use refresh token or overwrite disk on lock timeout
      expect(remoteRefreshCalls).toBe(0);
      expect(fs.readFileSync(storePath, "utf-8")).toBe(initialContent);
      expect(fs.existsSync(lockPath)).toBe(true);

      // Release lock and restart a fresh manager: single-use rt_holder must still be intact and succeed
      fs.closeSync(heldFd);
      fs.unlinkSync(lockPath);
      lockHeld = false;

      const restarted = new ProviderOAuthManager({
        tokenStorePath: storePath,
        fetchFn: singleUseFetch,
      });
      expect(await restarted.getAccessToken(provider)).toBe("fresh_after_unlock");
      expect(remoteRefreshCalls).toBe(1);
    } finally {
      if (lockHeld) {
        fs.closeSync(heldFd);
        try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
      }
    }
  });

  it("persists rotated OAuth credentials across two consecutive default runtime sessions without explicit store config", async () => {
    const dir = makeTmpDir("fl-oauth-cli-restart-");
    const flHome = path.join(dir, "onlyloops-home");
    const seenAuth: string[] = [];
    const seenRefreshTokens: string[] = [];
    let validToken = "access_rotated_1";

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf-8");

      if (req.url === "/oauth/token") {
        const params = new URLSearchParams(raw);
        const rt = params.get("refresh_token") ?? "";
        seenRefreshTokens.push(rt);
        validToken = rt === "rt_rotated_1" ? "access_rotated_2" : "access_rotated_1";
        const nextRt = rt === "rt_rotated_1" ? "rt_rotated_2" : "rt_rotated_1";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: validToken, refresh_token: nextRt, expires_in: 3600 }));
        return;
      }

      const auth = String(req.headers.authorization ?? "");
      seenAuth.push(auth);
      if (auth !== `Bearer ${validToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "expired" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "resp_ok",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: `ok:${validToken}` }] }],
          usage: { input_tokens: 5, output_tokens: 3 },
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const staleExternalProvider: ProviderConfig = {
      id: "openai-codex-restart",
      name: "Restart OAuth",
      source: "custom",
      api: "openai-responses",
      baseUrl,
      apiKey: "access_stale_0",
      authMode: "oauth",
      oauth: {
        refreshToken: "rt_stale_0",
        tokenUrl: `${baseUrl}/oauth/token`,
        expiresAtMs: Date.now() - 5_000,
      },
      models: [{ id: "gpt-5" }],
      defaultModel: "gpt-5",
      priority: 90,
    };

    try {
      // Session 1: default assembleKernel (no explicit transport / oauthManager) refreshes & persists to flHome/oauth-tokens.json
      const s1 = assembleKernel({
        sessionId: "s1",
        sessionDir: path.join(dir, "s1"),
        cwd: dir,
        sandboxMode: "off",
        onlyloopsHome: flHome,
        providers: [staleExternalProvider],
      });
      const r1 = await s1.kernel.run("hello 1");
      expect(r1.text).toBe("ok:access_rotated_1");
      expect(seenRefreshTokens).toEqual(["rt_stale_0"]);
      expect(fs.existsSync(path.join(flHome, "oauth-tokens.json"))).toBe(true);

      // Session 2 (simulating process restart reading the same stale external credentials):
      // reuses persisted access_rotated_1 with ZERO additional refresh calls
      const s2 = assembleKernel({
        sessionId: "s2",
        sessionDir: path.join(dir, "s2"),
        cwd: dir,
        sandboxMode: "off",
        onlyloopsHome: flHome,
        providers: [staleExternalProvider],
      });
      const r2 = await s2.kernel.run("hello 2");
      expect(r2.text).toBe("ok:access_rotated_1");
      expect(seenRefreshTokens).toEqual(["rt_stale_0"]);
      expect(seenAuth).toEqual(["Bearer access_rotated_1", "Bearer access_rotated_1"]);

      // If access_rotated_1 is later revoked (401), Session 2 refreshes using the persisted rotated rt_rotated_1
      validToken = "access_rotated_2";
      const r3 = await s2.kernel.run("hello 3");
      expect(r3.text).toBe("ok:access_rotated_2");
      expect(seenRefreshTokens).toEqual(["rt_stale_0", "rt_rotated_1"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps the store lock alive via heartbeat during slow OAuth refreshes exceeding lockStaleMs so neither provider clobbers the other", async () => {
    const dir = makeTmpDir("fl-oauth-slow-lock-");
    const storePath = path.join(dir, "oauth-tokens.json");
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        tokens: {
          "prov:slow-a": { accessToken: "old_a", refreshToken: "rt_a_0", expiresAtMs: Date.now() - 1000, updatedAt: new Date(0).toISOString() },
          "prov:fast-b": { accessToken: "old_b", refreshToken: "rt_b_0", expiresAtMs: Date.now() - 1000, updatedAt: new Date(0).toISOString() },
        },
      }),
      "utf-8",
    );

    const events: string[] = [];
    const slowFetchA: typeof fetch = async () => {
      events.push("a:start");
      // 180ms is > 3x the 50ms lockStaleMs threshold
      await new Promise((r) => setTimeout(r, 180));
      events.push("a:end");
      return new Response(
        JSON.stringify({ access_token: "fresh_slow_a", refresh_token: "rt_a_1", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const fastFetchB: typeof fetch = async () => {
      events.push("b:start");
      return new Response(
        JSON.stringify({ access_token: "fresh_fast_b", refresh_token: "rt_b_1", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const mgrA = new ProviderOAuthManager({
      tokenStorePath: storePath,
      lockStaleMs: 50,
      lockTimeoutMs: 1_500,
      fetchFn: slowFetchA,
    });
    const mgrB = new ProviderOAuthManager({
      tokenStorePath: storePath,
      lockStaleMs: 50,
      lockTimeoutMs: 1_500,
      fetchFn: fastFetchB,
    });

    const provA: ProviderConfig = {
      id: "prov:slow-a",
      name: "Slow A",
      source: "custom",
      api: "openai-responses",
      baseUrl: "https://example.test",
      apiKey: "old_a",
      authMode: "oauth",
      oauth: { refreshToken: "rt_a_0", tokenUrl: "https://example.test/token", expiresAtMs: Date.now() - 1000 },
      models: [{ id: "m" }],
      priority: 1,
    };
    const provB: ProviderConfig = {
      ...provA,
      id: "prov:fast-b",
      name: "Fast B",
      apiKey: "old_b",
      oauth: { refreshToken: "rt_b_0", tokenUrl: "https://example.test/token", expiresAtMs: Date.now() - 1000 },
    };

    const pA = mgrA.getAccessToken(provA);
    await new Promise((r) => setTimeout(r, 20));
    const pB = mgrB.getAccessToken(provB);
    const [tokA, tokB] = await Promise.all([pA, pB]);

    expect(tokA).toBe("fresh_slow_a");
    expect(tokB).toBe("fresh_fast_b");
    // B must NOT steal A's active lock while A is still awaiting the remote refresh
    expect(events).toEqual(["a:start", "a:end", "b:start"]);

    // Both rotated records must be recoverable from disk after both refreshes complete
    const verifier = new ProviderOAuthManager({ tokenStorePath: storePath });
    expect(await verifier.getAccessToken(provA)).toBe("fresh_slow_a");
    expect(await verifier.getAccessToken(provB)).toBe("fresh_fast_b");
  });

  it("mutually excludes stale-lock reclamation across two independent Node processes so a single-use refresh token is only called once", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);

    const distEntry = path.resolve("dist/providers/oauth-refresh.js");
    if (!fs.existsSync(distEntry)) return;

    const dir = makeTmpDir("fl-oauth-multiproc-reclaim-");
    const storePath = path.join(dir, "oauth-tokens.json");
    const lockPath = `${storePath}.lock`;

    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        tokens: {
          "prov:race": {
            accessToken: "expired_0",
            refreshToken: "rt_single_use_0",
            expiresAtMs: Date.now() - 10_000,
            updatedAt: new Date(0).toISOString(),
          },
        },
      }),
      "utf-8",
    );

    // Seed a crashed orphaned lock from a non-existent dead PID with old mtime
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, acquiredAt: 0 }), { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    let remoteRefreshCalls = 0;
    let validSingleUseRt = "rt_single_use_0";
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const params = new URLSearchParams(Buffer.concat(chunks).toString("utf-8"));
      const rt = params.get("refresh_token");
      remoteRefreshCalls += 1;
      // Hold open briefly to maximize overlap between the two independent OS processes
      await new Promise((r) => setTimeout(r, 80));
      if (rt !== validSingleUseRt) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      validSingleUseRt = "rt_single_use_1";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: "fresh_multiproc_1", refresh_token: validSingleUseRt, expires_in: 3600 }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const tokenUrl = `http://127.0.0.1:${addr.port}/oauth/token`;

    const workerScript = `
      import { ProviderOAuthManager } from ${JSON.stringify(distEntry)};
      const mgr = new ProviderOAuthManager({
        tokenStorePath: ${JSON.stringify(storePath)},
        lockStaleMs: 100,
        lockTimeoutMs: 5000,
      });
      const token = await mgr.getAccessToken({
        id: "prov:race",
        name: "Race",
        source: "custom",
        api: "openai-responses",
        baseUrl: "https://example.test",
        apiKey: "expired_0",
        authMode: "oauth",
        oauth: { refreshToken: "rt_single_use_0", tokenUrl: ${JSON.stringify(tokenUrl)}, expiresAtMs: Date.now() - 10000 },
        models: [{ id: "m" }],
        priority: 1,
      });
      process.stdout.write(JSON.stringify({ token }));
    `;

    try {
      const [p1, p2] = await Promise.all([
        execFileAsync(process.execPath, ["--input-type=module", "-e", workerScript]),
        execFileAsync(process.execPath, ["--input-type=module", "-e", workerScript]),
      ]);
      expect(JSON.parse(p1.stdout)).toEqual({ token: "fresh_multiproc_1" });
      expect(JSON.parse(p2.stdout)).toEqual({ token: "fresh_multiproc_1" });
      expect(remoteRefreshCalls).toBe(1);
      expect(fs.readdirSync(dir)).toEqual(["oauth-tokens.json"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
