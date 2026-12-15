import crypto from "node:crypto";
import http from "node:http";
import { McpClient } from "./client.js";
import type {
  McpCallToolResult,
  McpReadResourceResult,
  McpResourceInfo,
  McpServerConfig,
  McpServerSummary,
  McpToolInfo,
} from "./types.js";

function sanitizeTarget(config: McpServerConfig): string {
  if (config.transport === "http") {
    try {
      const u = new URL(config.url);
      return `${u.protocol}//${u.host}${u.pathname}`;
    } catch {
      return config.url;
    }
  }
  return config.command;
}

export class McpBridgeManager {
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly clients = new Map<string, McpClient>();

  constructor(servers: McpServerConfig[] = []) {
    for (const s of servers) this.configs.set(s.name, s);
  }

  hasServers(): boolean {
    return this.configs.size > 0;
  }

  getServerNames(): string[] {
    return [...this.configs.keys()];
  }

  getConfigs(): McpServerConfig[] {
    return [...this.configs.values()];
  }

  listServers(): McpServerSummary[] {
    const out: McpServerSummary[] = [];
    for (const [name, config] of this.configs) {
      const client = this.clients.get(name);
      out.push({
        name,
        transport: config.transport,
        target: sanitizeTarget(config),
        connected: client?.isConnected() ?? false,
        ...(client?.serverInfo ? { serverInfo: client.serverInfo } : {}),
        ...(client?.getCachedToolCount() !== undefined ? { toolCount: client.getCachedToolCount() } : {}),
      });
    }
    return out;
  }

  private getClient(serverName: string): McpClient {
    const config = this.configs.get(serverName);
    if (!config) {
      const available = this.getServerNames();
      const hint = available.length > 0 ? ` Available: ${available.join(", ")}` : " No MCP servers configured.";
      throw new Error(`Unknown MCP server "${serverName}".${hint}`);
    }
    let client = this.clients.get(serverName);
    if (!client) {
      client = new McpClient(config);
      this.clients.set(serverName, client);
    }
    return client;
  }

  async listTools(serverName?: string, signal?: AbortSignal): Promise<McpToolInfo[]> {
    if (serverName) {
      return this.getClient(serverName).listTools(signal);
    }
    const all: McpToolInfo[] = [];
    for (const name of this.configs.keys()) {
      const tools = await this.getClient(name).listTools(signal);
      all.push(...tools);
    }
    return all;
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown> = {},
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<McpCallToolResult> {
    return this.getClient(serverName).callTool(toolName, args, opts);
  }

  async listResources(serverName: string, signal?: AbortSignal): Promise<McpResourceInfo[]> {
    return this.getClient(serverName).listResources(signal);
  }

  async readResource(serverName: string, uri: string, signal?: AbortSignal): Promise<McpReadResourceResult> {
    return this.getClient(serverName).readResource(uri, signal);
  }

  async close(): Promise<void> {
    const list = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(list.map((c) => c.close()));
  }
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Missing required "${field}"`);
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`Invalid "${field}"`);
  return value.trim();
}

function optionalObject(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid "${field}": expected a JSON object`);
  }
  return value as Record<string, unknown>;
}

export async function handleMcpRpc(
  manager: McpBridgeManager,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  switch (method) {
    case "mcp.servers":
      return manager.listServers();
    case "mcp.tools": {
      const tools = await manager.listTools(optionalString(params.server, "server"), signal);
      const toolFilter = optionalString(params.tool, "tool");
      return toolFilter ? tools.filter((t) => t.name === toolFilter) : tools;
    }
    case "mcp.call": {
      const server = requiredString(params.server, "server");
      const tool = requiredString(params.tool, "tool");
      const args = optionalObject(params.arguments ?? params.args, "arguments");
      const timeoutMs =
        typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
          ? Math.round(params.timeoutMs)
          : undefined;
      return manager.callTool(server, tool, args, { timeoutMs, signal });
    }
    case "mcp.resources":
      return manager.listResources(requiredString(params.server, "server"), signal);
    case "mcp.read":
      return manager.readResource(requiredString(params.server, "server"), requiredString(params.uri, "uri"), signal);
    default:
      throw new Error(`Unknown MCP RPC method: ${method}`);
  }
}

export interface McpLoopbackHandle {
  url: string;
  token: string;
  close(): Promise<void>;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error("RPC body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("Invalid JSON-RPC payload"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/**
 * Lightweight authenticated loopback JSON-RPC bridge so sandboxed bash commands
 * (`onlyloops mcp ...`) can reuse live host MCP connections without exposing
 * MCP credentials or OAuth tokens inside the sandbox environment.
 */
export async function startMcpLoopbackServer(manager: McpBridgeManager): Promise<McpLoopbackHandle> {
  const token = crypto.randomBytes(16).toString("hex");
  const server = http.createServer((req, res) => {
    void (async () => {
      if ((req.method ?? "GET") !== "POST" || req.url !== "/rpc") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      const auth = req.headers.authorization;
      const expectedBuf = Buffer.from(`Bearer ${token}`);
      const authBuf = auth ? Buffer.from(auth) : undefined;
      if (!authBuf || authBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(authBuf, expectedBuf)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      let id: unknown = null;
      const controller = new AbortController();
      const abort = () => controller.abort();
      res.once("close", abort);
      try {
        const body = await readJsonBody(req);
        id = body.id ?? null;
        const rpcMethod = typeof body.method === "string" ? body.method : "";
        const params =
          body.params !== null && typeof body.params === "object" && !Array.isArray(body.params)
            ? (body.params as Record<string, unknown>)
            : {};
        const result = await handleMcpRpc(manager, rpcMethod, params, controller.signal);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      } catch (err) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: err instanceof Error ? err.message : String(err) },
          }),
        );
      } finally {
        res.off("close", abort);
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    token,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
