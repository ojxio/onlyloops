import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  AcpServer,
  OnlyLoopsDaemon,
  OnlyLoopsKernel,
  McpBridgeManager,
  collectMcpSecrets,
  createMcpBridgeModule,
  loadMcpServers,
  loadOAuthTokenStore,
  formatMcpCallResult,
  formatMcpReadResource,
  mcpCommand,
  normalizeAcpMcpServers,
  parseMcpConfigObject,
  startMcpLoopbackServer,
  type ModelTransport,
} from "../src/index.js";

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await Promise.resolve(fn()).catch(() => undefined);
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createMockStdioServerScript(dir: string): string {
  const scriptPath = path.join(dir, "mock-mcp-stdio.mjs");
  const script = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let initialized = false;
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  if (msg.method === "initialize") {
    initialized = true;
    send({ protocolVersion: "2025-03-26", serverInfo: { name: "mock-stdio", version: "1.0.0" }, capabilities: { tools: {}, resources: {} } });
    return;
  }
  if (!initialized) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Not initialized" } }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    if (!msg.params?.cursor) {
      send({
        tools: [{ name: "echo", description: "Echoes a message back to the caller", inputSchema: { type: "object", properties: { msg: { type: "string" } } } }],
        nextCursor: "page-2",
      });
    } else {
      send({
        tools: [
          { name: "fail_tool", description: "Always returns an error result", inputSchema: { type: "object" } },
          { name: "crash_once", description: "Exits process immediately", inputSchema: { type: "object" } },
        ],
      });
    }
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (name === "echo") {
      send({ content: [{ type: "text", text: "echo:" + String(args.msg ?? "") + "|env:" + String(process.env.MOCK_CUSTOM ?? "") }] });
      return;
    }
    if (name === "fail_tool") {
      send({ isError: true, content: [{ type: "text", text: "tool failed intentionally" }] });
      return;
    }
    if (name === "crash_once") {
      process.exit(1);
    }
    if (name === "media") {
      send({
        content: [
          { type: "text", text: "rendered frame" },
          { type: "image", mimeType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") },
          { type: "audio", mimeType: "audio/mpeg", data: Buffer.from("ID3audio").toString("base64") },
        ],
      });
      return;
    }
  }
  if (msg.method === "resources/list") {
    send({ resources: [{ uri: "memo://greeting", name: "greeting", mimeType: "text/plain" }] });
    return;
  }
  if (msg.method === "resources/read") {
    send({ contents: [{ uri: msg.params?.uri, mimeType: "text/plain", text: "hello resource" }] });
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
});
`;
  fs.writeFileSync(scriptPath, script, "utf-8");
  return scriptPath;
}

describe("mcp-bridge config and secrets", () => {
  it("parses mcpServers/servers formats, merges user+project+extra, skips disabled/sse, and enriches OAuth", () => {
    const home = makeTempDir("fl-mcp-home-");
    const cwd = makeTempDir("fl-mcp-cwd-");
    fs.mkdirSync(path.join(home, ".onlyloops"), { recursive: true });
    fs.mkdirSync(path.join(cwd, ".onlyloops"), { recursive: true });

    const oauthPath = path.join(home, "oauth.json");
    fs.writeFileSync(
      oauthPath,
      JSON.stringify({
        "https://mcp.example.com/mcp": {
          client_id: "cid_12345678",
          client_secret: "csec_supersecret",
          token_url: "https://auth.example.com/token",
          auth_style: 2,
          token: {
            access_token: "tok_access_12345678",
            refresh_token: "tok_refresh_12345678",
            token_type: "bearer",
            expiry: "2099-01-01T00:00:00Z",
          },
        },
      }),
      "utf-8",
    );

    fs.writeFileSync(
      path.join(home, ".onlyloops", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          remote: { serverUrl: "https://mcp.example.com/mcp", timeoutSeconds: 15 },
          disabledOne: { url: "https://disabled.example.com", disabled: true },
          legacySse: { url: "https://sse.example.com/sse", type: "sse" },
          local: { command: "node", args: ["v1.js"], env: { API_TOKEN: "secret_stdio_token_1" } },
        },
      }),
      "utf-8",
    );

    // Project config overrides `local`
    fs.writeFileSync(
      path.join(cwd, ".onlyloops", "mcp.json"),
      JSON.stringify({
        servers: {
          local: { command: "node", args: ["v2.js"], env: { API_TOKEN: "secret_stdio_token_2", PLAIN: "ok" } },
        },
      }),
      "utf-8",
    );

    const store = loadOAuthTokenStore(oauthPath);
    expect(store.get("https://mcp.example.com/mcp")?.authStyle).toBe(2);

    const servers = loadMcpServers({
      homeDir: home,
      cwd,
      oauthTokensPath: oauthPath,
      extraServers: [
        {
          name: "explicitAuth",
          transport: "http",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer manual_header_token_999" },
        },
      ],
    });

    expect(servers.map((s) => s.name).sort()).toEqual(["explicitAuth", "local", "remote"]);

    const remote = servers.find((s) => s.name === "remote");
    expect(remote?.transport).toBe("http");
    if (remote?.transport === "http") {
      expect(remote.timeoutMs).toBe(15_000);
      expect(remote.oauth?.accessToken).toBe("tok_access_12345678");
    }

    const explicitAuth = servers.find((s) => s.name === "explicitAuth");
    if (explicitAuth?.transport === "http") {
      expect(explicitAuth.oauth).toBeUndefined();
    }

    const local = servers.find((s) => s.name === "local");
    expect(local?.transport).toBe("stdio");
    if (local?.transport === "stdio") {
      expect(local.args).toEqual(["v2.js"]);
    }

    const secrets = collectMcpSecrets(servers);
    expect(secrets).toContain("tok_access_12345678");
    expect(secrets).toContain("tok_refresh_12345678");
    expect(secrets).toContain("csec_supersecret");
    expect(secrets).toContain("manual_header_token_999");
    expect(secrets).toContain("secret_stdio_token_2");
    expect(secrets).not.toContain("ok");
  });

  it("normalizes ACP mcpServers arrays and nested mcp.servers objects", () => {
    const acp = normalizeAcpMcpServers([
      {
        name: "docs",
        type: "http",
        url: "https://docs.example.com/mcp",
        headers: [{ name: "X-Api-Key", value: "k_12345678" }],
      },
      {
        name: "runner",
        command: "node",
        args: ["server.js"],
        env: [{ name: "MY_SECRET", value: "s_12345678" }],
      },
      { name: "skipSse", type: "sse", url: "https://legacy.example.com/sse" },
    ]);
    expect(acp).toHaveLength(2);
    expect(acp[0]).toMatchObject({ name: "docs", transport: "http", headers: { "X-Api-Key": "k_12345678" } });
    expect(acp[1]).toMatchObject({ name: "runner", transport: "stdio", env: { MY_SECRET: "s_12345678" } });

    const nested = parseMcpConfigObject({ mcp: { servers: { a: { url: "https://a.example/mcp" } } } });
    expect(nested).toHaveLength(1);
    expect(nested[0]?.name).toBe("a");
  });
});

describe("mcp-bridge stdio transport and manager", () => {
  it("lists paginated tools, calls tools, reads resources, and recovers after child crash", async () => {
    const dir = makeTempDir("fl-mcp-stdio-");
    const scriptPath = createMockStdioServerScript(dir);
    const manager = new McpBridgeManager([
      {
        name: "local",
        transport: "stdio",
        command: process.execPath,
        args: [scriptPath],
        env: { MOCK_CUSTOM: "from-env" },
        timeoutMs: 5_000,
      },
    ]);
    cleanups.push(() => manager.close());

    const tools = await manager.listTools("local");
    expect(tools.map((t) => t.name)).toEqual(["echo", "fail_tool", "crash_once"]);

    const summary = manager.listServers()[0];
    expect(summary?.connected).toBe(true);
    expect(summary?.serverInfo).toEqual({ name: "mock-stdio", version: "1.0.0" });
    expect(summary?.toolCount).toBe(3);

    const okRes = await manager.callTool("local", "echo", { msg: "hi" });
    expect(okRes.isError).toBe(false);
    expect(okRes.content[0]?.text).toBe("echo:hi|env:from-env");

    const errRes = await manager.callTool("local", "fail_tool", {});
    expect(errRes.isError).toBe(true);
    expect(errRes.content[0]?.text).toContain("tool failed");

    const resources = await manager.listResources("local");
    expect(resources).toEqual([{ server: "local", uri: "memo://greeting", name: "greeting", mimeType: "text/plain" }]);

    const readRes = await manager.readResource("local", "memo://greeting");
    expect(readRes.contents[0]?.text).toBe("hello resource");

    // Crash the child process and confirm the client detects disconnect and re-initializes on next call
    await expect(manager.callTool("local", "crash_once", {})).rejects.toThrow(/exited/);
    expect(manager.listServers()[0]?.connected).toBe(false);

    const recovered = await manager.callTool("local", "echo", { msg: "after-crash" });
    expect(recovered.content[0]?.text).toBe("echo:after-crash|env:from-env");
    expect(manager.listServers()[0]?.connected).toBe(true);
  });

  it("handles child stdin EPIPE without emitting uncaught stream errors", async () => {
    const manager = new McpBridgeManager([
      {
        name: "instantExit",
        transport: "stdio",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        timeoutMs: 3_000,
      },
    ]);
    cleanups.push(() => manager.close());

    await expect(manager.callTool("instantExit", "noop", { pad: "x".repeat(65_536) })).rejects.toThrow(
      /exited|stdin write failed/i,
    );
  });
});

describe("mcp-bridge Streamable HTTP transport (SSE, OAuth refresh, session expiry)", () => {
  it("supports SSE responses, Mcp-Session-Id lifecycle, 401 OAuth refresh, and 404 session re-init", async () => {
    let accessToken = "fresh_access_token_after_refresh";
    let validSessionId = "sess-1";
    let initCount = 0;
    let deletedSessionId: string | undefined;
    let sawBasicAuthRefresh = false;
    let forceExpireNextCall = false;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf-8");

        if (req.url === "/oauth/token" && req.method === "POST") {
          const expectedBasic = "Basic " + Buffer.from("cid_test:csec_test").toString("base64");
          if (req.headers.authorization === expectedBasic && raw.includes("refresh_token=ref_tok_1")) {
            sawBasicAuthRefresh = true;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ access_token: accessToken, token_type: "bearer", expires_in: 3600 }));
            return;
          }
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }

        if (req.url === "/mcp" && req.method === "DELETE") {
          deletedSessionId = String(req.headers["mcp-session-id"] ?? "");
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.url === "/mcp" && req.method === "POST") {
          if (req.headers.authorization !== `Bearer ${accessToken}`) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "unauthorized" }));
            return;
          }
          const body = JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (body.method === "initialize") {
            initCount += 1;
            validSessionId = `sess-${initCount}`;
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "mcp-session-id": validSessionId,
            });
            res.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { protocolVersion: "2025-03-26", serverInfo: { name: "mock-http", version: "2.0" } },
              })}\n\n`,
            );
            res.end();
            return;
          }
          if (body.method === "notifications/initialized") {
            res.writeHead(202);
            res.end();
            return;
          }
          if (forceExpireNextCall) {
            forceExpireNextCall = false;
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "session expired" }));
            return;
          }
          if (req.headers["mcp-session-id"] !== validSessionId) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "wrong session id" }));
            return;
          }
          if (body.method === "tools/list") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { tools: [{ name: "whoami", description: "Current account", inputSchema: { type: "object" } }] },
              }),
            );
            return;
          }
          if (body.method === "tools/call") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" })}\n\n`);
            res.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { content: [{ type: "text", text: `session=${validSessionId}` }] },
              })}\n\n`,
            );
            res.end();
            return;
          }
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const manager = new McpBridgeManager([
      {
        name: "figmaMock",
        transport: "http",
        url: `http://127.0.0.1:${port}/mcp`,
        oauth: {
          clientId: "cid_test",
          clientSecret: "csec_test",
          tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
          accessToken: "stale_access_token",
          tokenType: "bearer",
          refreshToken: "ref_tok_1",
          authStyle: 2,
        },
      },
    ]);
    cleanups.push(() => manager.close());

    const tools = await manager.listTools("figmaMock");
    expect(sawBasicAuthRefresh).toBe(true);
    expect(tools.map((t) => t.name)).toEqual(["whoami"]);

    const call1 = await manager.callTool("figmaMock", "whoami", {});
    expect(call1.content[0]?.text).toBe("session=sess-1");

    // Simulate server expiring the MCP session with HTTP 404
    forceExpireNextCall = true;
    await expect(manager.callTool("figmaMock", "whoami", {})).rejects.toThrow(/HTTP 404/);
    expect(manager.listServers()[0]?.connected).toBe(false);

    // Next call re-initializes cleanly into sess-2
    const call2 = await manager.callTool("figmaMock", "whoami", {});
    expect(call2.content[0]?.text).toBe("session=sess-2");
    expect(initCount).toBe(2);

    await manager.close();
    expect(deletedSessionId).toBe("sess-2");
  });

  it("coalesces concurrent OAuth refreshes against rotating refresh tokens", async () => {
    let validAccessToken = "initial_access_token";
    let validRefreshToken = "rot_refresh_1";
    let refreshCount = 0;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf-8");
        if (req.url === "/oauth/token" && req.method === "POST") {
          refreshCount += 1;
          // Enforce single-use rotating refresh token
          if (!raw.includes(`refresh_token=${validRefreshToken}`)) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          validRefreshToken = `rot_refresh_${refreshCount + 1}`;
          validAccessToken = `rotated_access_${refreshCount}`;
          setTimeout(() => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: validAccessToken,
                refresh_token: validRefreshToken,
                token_type: "bearer",
                expires_in: 3600,
              }),
            );
          }, 40);
          return;
        }

        if (req.url === "/mcp" && req.method === "POST") {
          if (req.headers.authorization !== `Bearer ${validAccessToken}`) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "token_expired" }));
            return;
          }
          const body = JSON.parse(raw) as { id?: number; method?: string; params?: { arguments?: { id?: string } } };
          if (body.method === "initialize") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }));
            return;
          }
          if (body.method === "notifications/initialized") {
            res.writeHead(202);
            res.end();
            return;
          }
          if (body.method === "tools/call") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { content: [{ type: "text", text: `ok:${String(body.params?.arguments?.id ?? "")}` }] },
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;

    const manager = new McpBridgeManager([
      {
        name: "rotAuth",
        transport: "http",
        url: `http://127.0.0.1:${port}/mcp`,
        oauth: {
          clientId: "cid",
          clientSecret: "csec",
          tokenUrl: `http://127.0.0.1:${port}/oauth/token`,
          accessToken: validAccessToken,
          tokenType: "bearer",
          refreshToken: validRefreshToken,
          authStyle: 2,
        },
      },
    ]);
    cleanups.push(() => manager.close());

    // Initial connect succeeds with initial_access_token
    const r0 = await manager.callTool("rotAuth", "ping", { id: "0" });
    expect(r0.content[0]?.text).toBe("ok:0");

    // Invalidate token on server side, then fire 3 concurrent tool calls
    validAccessToken = "force_401_rotation";
    const [r1, r2, r3] = await Promise.all([
      manager.callTool("rotAuth", "ping", { id: "1" }),
      manager.callTool("rotAuth", "ping", { id: "2" }),
      manager.callTool("rotAuth", "ping", { id: "3" }),
    ]);

    expect(refreshCount).toBe(1);
    expect(r1.content[0]?.text).toBe("ok:1");
    expect(r2.content[0]?.text).toBe("ok:2");
    expect(r3.content[0]?.text).toBe("ok:3");
  });
});

describe("mcp-bridge loopback, CLI, progressive disclosure, Daemon, and ACP integration", () => {
  it("exposes authenticated loopback RPC, drives mcpCommand, and advertises concise promptFragment", async () => {
    const dir = makeTempDir("fl-mcp-loopback-");
    const scriptPath = createMockStdioServerScript(dir);
    const manager = new McpBridgeManager([
      { name: "local", transport: "stdio", command: process.execPath, args: [scriptPath] },
    ]);
    const loopback = await startMcpLoopbackServer(manager);
    cleanups.push(async () => {
      await loopback.close();
      await manager.close();
    });

    // Reject unauthenticated requests
    const unauth = await fetch(`${loopback.url}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "mcp.servers", params: {} }),
    });
    expect(unauth.status).toBe(401);

    // Reject non-ASCII Authorization header with identical UTF-16 .length (different UTF-8 byte length) cleanly with 401
    const nonAsciiAuth = `Bearer ${"é".repeat(loopback.token.length)}`;
    expect(nonAsciiAuth.length).toBe(`Bearer ${loopback.token}`.length);
    const nonAsciiRes = await fetch(`${loopback.url}/rpc`, {
      method: "POST",
      headers: { authorization: nonAsciiAuth, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "mcp.servers", params: {} }),
    });
    expect(nonAsciiRes.status).toBe(401);

    // Progressive disclosure prompt fragment
    const mod = createMcpBridgeModule(manager, { cliCommand: "onlyloops" });
    const fragment = mod.promptFragment?.({ sessionId: "s1", sessionDir: dir, cwd: dir, turn: 1 });
    expect(fragment).toContain("MCP servers available: local");
    expect(fragment).toContain("onlyloops mcp tools <server>");
    expect(fragment).toContain("onlyloops mcp call <server> <tool>");

    const emptyMod = createMcpBridgeModule(new McpBridgeManager([]));
    expect(emptyMod.promptFragment?.({ sessionId: "s1", sessionDir: dir, cwd: dir, turn: 1 })).toBeUndefined();

    // Test mcpCommand against loopback RPC
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await mcpCommand(["servers"], { url: loopback.url, token: loopback.token });
      expect(logs.pop()).toContain("local\tstdio");

      await mcpCommand(["tools", "local", "echo"], { url: loopback.url, token: loopback.token, schema: true });
      const toolOut = logs.pop() ?? "";
      expect(toolOut).toContain("local/echo");
      expect(toolOut).toContain("schema:");

      const argsFile = path.join(dir, "args.json");
      fs.writeFileSync(argsFile, JSON.stringify({ msg: "via-file" }), "utf-8");
      await mcpCommand(["call", "local", "echo"], { url: loopback.url, token: loopback.token, "args-file": argsFile });
      expect(logs.pop()).toContain("echo:via-file");

      await mcpCommand(["read", "local", "memo://greeting"], { url: loopback.url, token: loopback.token });
      expect(logs.pop()).toBe("hello resource");
    } finally {
      console.log = origLog;
    }
  });

  it("allows daemon session tokens to call mcp.* RPCs while blocking admin RPCs", async () => {
    const dir = makeTempDir("fl-mcp-daemon-");
    const scriptPath = createMockStdioServerScript(dir);
    const manager = new McpBridgeManager([
      { name: "local", transport: "stdio", command: process.execPath, args: [scriptPath] },
    ]);

    const dummyTransport: ModelTransport = {
      async streamTurn() {
        return { text: "ok", toolCalls: [], stopReason: "completed" };
      },
    };

    let capturedSessionToken = "";
    const daemon = new OnlyLoopsDaemon({
      sessionsRoot: path.join(dir, "sessions"),
      mcpBridge: manager,
      factory: {
        createSession({ sessionId, cwd, sessionDir, sessionToken }) {
          capturedSessionToken = sessionToken;
          return new OnlyLoopsKernel({ sessionId, cwd, sessionDir, transport: dummyTransport });
        },
      },
    });
    const info = await daemon.listenTcp(0);
    cleanups.push(() => daemon.close());

    const createRes = await fetch(`${info.url}/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.authToken}`, "content-type": "application/json" },
      body: JSON.stringify({ cwd: dir }),
    });
    expect(createRes.status).toBe(201);
    expect(capturedSessionToken).toBeTruthy();

    // Session token can call mcp.call
    const mcpRes = await fetch(`${info.url}/rpc`, {
      method: "POST",
      headers: { authorization: `Bearer ${capturedSessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "mcp.call",
        params: { server: "local", tool: "echo", arguments: { msg: "daemon-ok" } },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpBody = (await mcpRes.json()) as { result: { content: Array<{ text?: string }> } };
    expect(mcpBody.result.content[0]?.text).toContain("echo:daemon-ok");

    // Session token is still forbidden from admin RPCs
    const adminRes = await fetch(`${info.url}/rpc`, {
      method: "POST",
      headers: { authorization: `Bearer ${capturedSessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "sessions.create", params: { cwd: dir } }),
    });
    expect(adminRes.status).toBe(403);
  });

  it("declares ACP mcpCapabilities and forwards normalized mcpServers in session/new", async () => {
    const dir = makeTempDir("fl-mcp-acp-");
    const output = new PassThrough();
    const lines: string[] = [];
    output.on("data", (chunk: Buffer) => {
      for (const l of chunk.toString("utf-8").split("\n")) {
        if (l.trim()) lines.push(l);
      }
    });

    const dummyTransport: ModelTransport = {
      async streamTurn() {
        return { text: "ok", toolCalls: [], stopReason: "completed" };
      },
    };

    let receivedServers: unknown;
    const server = new AcpServer({
      sessionsRoot: path.join(dir, "sessions"),
      output,
      factory: {
        createSession({ sessionId, cwd, sessionDir, mcpServers }) {
          receivedServers = mcpServers;
          return new OnlyLoopsKernel({ sessionId, cwd, sessionDir, transport: dummyTransport });
        },
      },
    });

    await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const initResp = JSON.parse(lines.shift()!) as { result: { agentCapabilities: { mcpCapabilities: unknown } } };
    expect(initResp.result.agentCapabilities.mcpCapabilities).toEqual({ http: true, sse: false });

    await server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: {
        cwd: dir,
        mcpServers: [
          {
            name: "figma",
            type: "http",
            url: "https://mcp.figma.com/mcp",
            headers: [{ name: "Authorization", value: "Bearer test_tok_123456" }],
          },
        ],
      },
    });
    const newResp = JSON.parse(lines.shift()!) as { result: { sessionId: string } };
    expect(newResp.result.sessionId).toMatch(/^fl_/);
    expect(receivedServers).toEqual([
      {
        name: "figma",
        transport: "http",
        url: "https://mcp.figma.com/mcp",
        headers: { Authorization: "Bearer test_tok_123456" },
        timeoutMs: 30_000,
      },
    ]);
  });
});

describe("mcp-bridge binary media spill-to-disk", () => {
  it("decodes image, audio, embedded resource blob, and resource_link without bloating text output", () => {
    const outDir = makeTempDir("fl-mcp-media-");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const wavBytes = Buffer.from("RIFFfakewav");
    const svgBytes = Buffer.from("<svg/>");

    const text = formatMcpCallResult(
      {
        server: "figma",
        tool: "get_screenshot",
        isError: false,
        content: [
          { type: "text", text: "frame captured" },
          { type: "image", mimeType: "image/png", data: pngBytes.toString("base64") },
          { type: "audio", mimeType: "audio/x-wav; charset=binary", data: wavBytes.toString("base64") },
          {
            type: "resource",
            resource: { uri: "file://icon.svg", mimeType: "image/svg+xml", blob: svgBytes.toString("base64") },
          },
          { type: "resource", resource: { uri: "memo://note", text: "inline note" } },
          { type: "resource_link", uri: "skill://figma/design" },
        ],
      },
      { saveDir: outDir },
    );

    const lines = text.split("\n");
    expect(lines[0]).toBe("frame captured");
    expect(lines[4]).toBe("inline note");
    expect(lines[5]).toBe("[resource skill://figma/design]");

    const imgMatch = /^\[image \(image\/png, 8 bytes\) saved to (.+\.png)\]$/.exec(lines[1] ?? "");
    const wavMatch = /^\[audio \(audio\/x-wav; charset=binary, 11 bytes\) saved to (.+\.wav)\]$/.exec(lines[2] ?? "");
    const svgMatch = /^\[resource \(image\/svg\+xml, 6 bytes\) saved to (.+\.svg)\]$/.exec(lines[3] ?? "");
    expect(imgMatch?.[1]).toBeTruthy();
    expect(wavMatch?.[1]).toBeTruthy();
    expect(svgMatch?.[1]).toBeTruthy();
    expect(fs.readFileSync(imgMatch![1]!)).toEqual(pngBytes);
    expect(fs.readFileSync(wavMatch![1]!)).toEqual(wavBytes);
    expect(fs.readFileSync(svgMatch![1]!)).toEqual(svgBytes);

    // Second call to the same directory must not overwrite the first image
    const second = formatMcpCallResult(
      {
        server: "figma",
        tool: "get_screenshot",
        isError: false,
        content: [{ type: "image", mimeType: "image/png", data: Buffer.from("second").toString("base64") }],
      },
      { saveDir: outDir },
    );
    const secondPath = /saved to (.+\.png)\]$/.exec(second)?.[1];
    expect(secondPath).toBeTruthy();
    expect(secondPath).not.toBe(imgMatch![1]);
    expect(fs.readFileSync(imgMatch![1]!)).toEqual(pngBytes);
  });

  it("sanitizes untrusted mimeType extensions, rejects invalid base64 gracefully, and spills resource blobs", () => {
    const outDir = makeTempDir("fl-mcp-media-safe-");
    const raw = Buffer.from("binary-pdf-data");

    const safeOut = formatMcpCallResult(
      {
        server: "s",
        tool: "t",
        isError: false,
        content: [
          { type: "image", mimeType: "image/../../evil", data: raw.toString("base64") },
          { type: "image", mimeType: "image/png", data: "not-valid-base64!!!" },
        ],
      },
      { saveDir: outDir },
    );
    const [line1, line2] = safeOut.split("\n");
    const saved = /saved to (.+\.bin)\]$/.exec(line1 ?? "")?.[1];
    expect(saved).toBeTruthy();
    expect(path.dirname(saved!)).toBe(path.resolve(outDir));
    expect(fs.readFileSync(saved!)).toEqual(raw);
    expect(line2).toContain("could not be saved: invalid base64 payload");

    const readOut = formatMcpReadResource(
      {
        server: "docs",
        uri: "file://spec.pdf",
        contents: [{ uri: "file://spec.pdf", mimeType: "application/pdf", blob: raw.toString("base64") }],
      },
      { saveDir: outDir },
    );
    const pdfPath = /^\[blob \(application\/pdf, 15 bytes\) saved to (.+\.pdf)\]$/.exec(readOut)?.[1];
    expect(pdfPath).toBeTruthy();
    expect(fs.readFileSync(pdfPath!)).toEqual(raw);
  });

  it("defaults to $ONLYLOOPS_SESSION/mcp-media when set and supports --output-dir in mcpCommand", async () => {
    const sessionDir = makeTempDir("fl-mcp-sess-");
    const explicitOutDir = makeTempDir("fl-mcp-cli-out-");
    const prevSession = process.env.ONLYLOOPS_SESSION;
    process.env.ONLYLOOPS_SESSION = sessionDir;
    try {
      const out = formatMcpCallResult({
        server: "s",
        tool: "t",
        isError: false,
        content: [{ type: "image", mimeType: "image/png", data: Buffer.from("sessimg").toString("base64") }],
      });
      const savedPath = /saved to (.+\.png)\]$/.exec(out)?.[1];
      expect(savedPath).toBeTruthy();
      expect(path.dirname(savedPath!)).toBe(path.join(path.resolve(sessionDir), "mcp-media"));
      expect(fs.readFileSync(savedPath!).toString("utf-8")).toBe("sessimg");
    } finally {
      if (prevSession === undefined) delete process.env.ONLYLOOPS_SESSION;
      else process.env.ONLYLOOPS_SESSION = prevSession;
    }

    // End-to-end via loopback + mcpCommand with --output-dir
    const dir = makeTempDir("fl-mcp-cli-media-");
    const scriptPath = createMockStdioServerScript(dir);
    const manager = new McpBridgeManager([
      { name: "local", transport: "stdio", command: process.execPath, args: [scriptPath] },
    ]);
    const loopback = await startMcpLoopbackServer(manager);
    cleanups.push(async () => {
      await loopback.close();
      await manager.close();
    });

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      await mcpCommand(["call", "local", "media"], {
        url: loopback.url,
        token: loopback.token,
        "output-dir": explicitOutDir,
      });
    } finally {
      console.log = origLog;
    }
    const output = logs.pop() ?? "";
    const lines = output.split("\n");
    expect(lines[0]).toBe("rendered frame");
    const pngPath = /saved to (.+\.png)\]$/.exec(lines[1] ?? "")?.[1];
    const mp3Path = /saved to (.+\.mp3)\]$/.exec(lines[2] ?? "")?.[1];
    expect(pngPath && path.dirname(pngPath)).toBe(path.resolve(explicitOutDir));
    expect(mp3Path && path.dirname(mp3Path)).toBe(path.resolve(explicitOutDir));
    expect(fs.readFileSync(pngPath!)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(fs.readFileSync(mp3Path!).toString("utf-8")).toBe("ID3audio");
  });
});
