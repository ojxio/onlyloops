import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import { version } from "../../version.js";
import type {
  McpCallToolResult,
  McpContentBlock,
  McpHttpServerConfig,
  McpOAuthTokenEntry,
  McpReadResourceResult,
  McpResourceInfo,
  McpServerConfig,
  McpStdioServerConfig,
  McpToolInfo,
} from "./types.js";

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_TIMEOUT_MS = 30_000;

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface RawMcpTransport {
  request(method: string, params: Record<string, unknown> | undefined, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
  notify(method: string, params: Record<string, unknown> | undefined, timeoutMs: number): Promise<void>;
  setProtocolVersion?(protocolVersion: string): void;
  isDisconnected?(): boolean;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function formatRpcError(server: string, method: string, error: { code?: number; message?: string }): Error {
  const code = error.code !== undefined ? ` (${error.code})` : "";
  return new Error(`MCP server "${server}" ${method} failed${code}: ${error.message || "unknown error"}`);
}

function formatFetchError(server: string, method: string, err: unknown): Error {
  const base = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error && "cause" in err ? (err as { cause?: unknown }).cause : undefined;
  const causeMsg = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : undefined;
  const detail = causeMsg && causeMsg !== base ? `${base} (${causeMsg})` : base;
  return new Error(`MCP server "${server}" request failed on ${method}: ${detail}`);
}

function createTimeoutSignal(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref();
  const onAbort = () => controller.abort(external?.reason ?? new Error("Aborted"));
  if (external) {
    if (external.aborted) onAbort();
    else external.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

class StdioMcpTransport implements RawMcpTransport {
  private readonly config: McpStdioServerConfig;
  private child?: ChildProcessWithoutNullStreams;
  private rl?: readline.Interface;
  private nextId = 1;
  private stderrTail = "";
  private closed = false;
  private readonly pending = new Map<
    number,
    {
      method: string;
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      cleanup: () => void;
    }
  >();

  constructor(config: McpStdioServerConfig) {
    this.config = config;
  }

  isDisconnected(): boolean {
    return !this.child || this.child.killed || this.child.exitCode !== null;
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.closed) throw new Error(`MCP server "${this.config.name}" is closed`);
    if (this.child && !this.child.killed && this.child.exitCode === null) return this.child;

    const child = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd,
      env: { ...process.env, ...this.config.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.stderrTail = "";

    child.stdin.on("error", () => {
      /* EPIPE/write failures are handled via stdin.write callback and child close */
    });

    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(trimmed) as JsonRpcResponse;
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      entry.cleanup();
      if (msg.error) {
        entry.reject(formatRpcError(this.config.name, entry.method, msg.error));
      } else {
        entry.resolve(msg.result);
      }
    });

    const failAll = (reason: string) => {
      const detail = this.stderrTail.trim();
      const err = new Error(detail ? `${reason}: ${detail}` : reason);
      for (const [id, entry] of this.pending) {
        this.pending.delete(id);
        entry.cleanup();
        entry.reject(err);
      }
    };

    child.once("error", (err) => {
      failAll(`MCP server "${this.config.name}" process error (${err.message})`);
    });
    child.once("close", (code, signal) => {
      if (this.child === child) this.child = undefined;
      failAll(`MCP server "${this.config.name}" exited (${code ?? signal ?? "unknown"})`);
    });

    return child;
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<unknown> {
    const child = this.ensureProcess();
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });

    return new Promise<unknown>((resolve, reject) => {
      const { signal, cleanup } = createTimeoutSignal(timeoutMs, externalSignal);
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(new Error(`MCP server "${this.config.name}" ${method} aborted: ${String(signal.reason ?? "cancelled")}`));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        method,
        resolve,
        reject,
        cleanup: () => {
          signal.removeEventListener("abort", onAbort);
          cleanup();
        },
      });

      child.stdin.write(`${payload}\n`, (err) => {
        if (!err) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        reject(new Error(`MCP server "${this.config.name}" stdin write failed: ${err.message}`));
      });
    });
  }

  async notify(method: string, params: Record<string, unknown> | undefined): Promise<void> {
    const child = this.ensureProcess();
    const payload = JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
    await new Promise<void>((resolve, reject) => {
      child.stdin.write(`${payload}\n`, (err) => (err ? reject(err) : resolve()));
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    this.child = undefined;
    this.rl?.close();
    this.rl = undefined;
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanup();
      entry.reject(new Error(`MCP server "${this.config.name}" closed`));
    }
    if (!child || child.exitCode !== null) return;
    try {
      child.stdin.end();
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      const killer = setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolve();
      }, 300);
      killer.unref();
      child.once("close", () => {
        clearTimeout(killer);
        resolve();
      });
    });
  }
}

function parseSseResponses(body: string): JsonRpcResponse[] {
  const responses: JsonRpcResponse[] = [];
  const blocks = body.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const data = dataLines.join("\n").trim();
    if (!data || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data) as JsonRpcResponse | JsonRpcResponse[];
      if (Array.isArray(parsed)) responses.push(...parsed);
      else responses.push(parsed);
    } catch {
      /* ignore malformed SSE data */
    }
  }
  return responses;
}

class HttpMcpTransport implements RawMcpTransport {
  private readonly config: McpHttpServerConfig;
  private oauth?: McpOAuthTokenEntry;
  private sessionId?: string;
  private sessionExpired = false;
  private protocolVersion?: string;
  private refreshing?: Promise<boolean>;
  private nextId = 1;

  constructor(config: McpHttpServerConfig) {
    this.config = config;
    this.oauth = config.oauth ? { ...config.oauth } : undefined;
  }

  setProtocolVersion(protocolVersion: string): void {
    this.protocolVersion = protocolVersion;
  }

  isDisconnected(): boolean {
    return this.sessionExpired;
  }

  private isTokenExpiring(): boolean {
    if (!this.oauth?.expiry) return false;
    const expiryMs = Date.parse(this.oauth.expiry);
    if (!Number.isFinite(expiryMs)) return false;
    return expiryMs - Date.now() < 60_000;
  }

  private async attemptTokenRefresh(useBasicHeader: boolean, signal: AbortSignal): Promise<Response> {
    const oauth = this.oauth!;
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: oauth.refreshToken!,
    });
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    };
    if (useBasicHeader && oauth.clientId && oauth.clientSecret) {
      const basic = Buffer.from(`${oauth.clientId}:${oauth.clientSecret}`).toString("base64");
      headers.authorization = `Basic ${basic}`;
    } else {
      if (oauth.clientId) body.set("client_id", oauth.clientId);
      if (oauth.clientSecret) body.set("client_secret", oauth.clientSecret);
    }
    return fetch(oauth.tokenUrl!, { method: "POST", headers, body: body.toString(), signal });
  }

  private async executeOAuthRefresh(): Promise<boolean> {
    if (!this.oauth?.refreshToken || !this.oauth.tokenUrl) return false;
    const { signal, cleanup } = createTimeoutSignal(Math.min(this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS, 15_000));
    try {
      // authStyle 2 matches OAuth2 basic-header auth; 1 uses form params; 0/undefined auto-detects.
      const preferBasic = this.oauth.authStyle === 2;
      let res = await this.attemptTokenRefresh(preferBasic, signal);
      if (!res.ok && (this.oauth.authStyle === 0 || this.oauth.authStyle === undefined) && this.oauth.clientId && this.oauth.clientSecret) {
        await res.text().catch(() => "");
        res = await this.attemptTokenRefresh(!preferBasic, signal);
      }
      if (!res.ok) return false;
      const json = (await res.json()) as Record<string, unknown>;
      if (typeof json.access_token !== "string" || !json.access_token) return false;
      this.oauth.accessToken = json.access_token;
      if (typeof json.token_type === "string" && json.token_type) this.oauth.tokenType = json.token_type;
      if (typeof json.refresh_token === "string" && json.refresh_token) this.oauth.refreshToken = json.refresh_token;
      if (typeof json.expires_in === "number" && Number.isFinite(json.expires_in)) {
        this.oauth.expiry = new Date(Date.now() + json.expires_in * 1000).toISOString();
      }
      return true;
    } finally {
      cleanup();
    }
  }

  private async refreshOAuthToken(signal: AbortSignal): Promise<boolean> {
    if (!this.oauth?.refreshToken || !this.oauth.tokenUrl) return false;
    if (!this.refreshing) {
      this.refreshing = this.executeOAuthRefresh().finally(() => {
        this.refreshing = undefined;
      });
    }
    const inflight = this.refreshing;
    if (signal.aborted) return false;
    return new Promise<boolean>((resolve) => {
      const onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
      inflight.then(
        (ok) => {
          signal.removeEventListener("abort", onAbort);
          resolve(ok);
        },
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve(false);
        },
      );
    });
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    for (const [k, v] of Object.entries(this.config.headers ?? {})) {
      headers[k] = v;
    }
    const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
    if (!hasAuth && this.oauth?.accessToken) {
      const rawScheme = this.oauth.tokenType || "Bearer";
      const scheme = rawScheme.toLowerCase() === "bearer" ? "Bearer" : rawScheme;
      headers.authorization = `${scheme} ${this.oauth.accessToken}`;
    }
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (this.protocolVersion) headers["mcp-protocol-version"] = this.protocolVersion;
    return headers;
  }

  private async postJsonRpc(
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Response> {
    if (this.oauth && (!this.oauth.accessToken || this.isTokenExpiring())) {
      await this.refreshOAuthToken(signal).catch(() => false);
    }

    const method = typeof payload.method === "string" ? payload.method : "request";
    const sendPost = async (): Promise<Response> => {
      try {
        return await fetch(this.config.url, {
          method: "POST",
          headers: this.buildHeaders(),
          body: JSON.stringify(payload),
          signal,
        });
      } catch (err) {
        throw formatFetchError(this.config.name, method, err);
      }
    };

    const tokenUsed = this.oauth?.accessToken;
    let res = await sendPost();

    if (res.status === 401 && this.oauth?.refreshToken && this.oauth.tokenUrl) {
      await res.text().catch(() => "");
      const alreadyRotated = Boolean(this.oauth.accessToken && this.oauth.accessToken !== tokenUsed);
      const refreshed = alreadyRotated || (await this.refreshOAuthToken(signal).catch(() => false));
      if (refreshed) {
        res = await sendPost();
      }
    }

    if (res.status === 404 && this.sessionId) {
      this.sessionId = undefined;
      this.sessionExpired = true;
    } else {
      const sid = res.headers.get("mcp-session-id");
      if (sid) {
        this.sessionId = sid;
        this.sessionExpired = false;
      }
    }
    return res;
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId++;
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    const { signal, cleanup } = createTimeoutSignal(timeoutMs, externalSignal);
    try {
      const res = await this.postJsonRpc(payload, signal);
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();

      if (!res.ok) {
        const snippet = (await res.text().catch(() => "")).trim().slice(0, 300);
        throw new Error(`MCP server "${this.config.name}" HTTP ${res.status} on ${method}${snippet ? `: ${snippet}` : ""}`);
      }

      let messages: JsonRpcResponse[] = [];
      if (contentType.includes("text/event-stream") && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (value) buffer += decoder.decode(value, { stream: !done });
            const sep = /\r?\n\r?\n/;
            let matchSep = sep.exec(buffer);
            while (matchSep) {
              const block = buffer.slice(0, matchSep.index);
              buffer = buffer.slice(matchSep.index + matchSep[0].length);
              const parsed = parseSseResponses(block);
              messages.push(...parsed);
              if (parsed.some((m) => m.id === id)) {
                await reader.cancel().catch(() => undefined);
                buffer = "";
                break;
              }
              matchSep = sep.exec(buffer);
            }
            if (messages.some((m) => m.id === id) || done) break;
          }
          if (buffer.trim()) messages.push(...parseSseResponses(buffer));
        } finally {
          reader.releaseLock();
        }
      } else {
        const rawBody = await res.text();
        if (contentType.includes("text/event-stream")) {
          messages = parseSseResponses(rawBody);
        } else {
          const parsed = JSON.parse(rawBody) as JsonRpcResponse | JsonRpcResponse[];
          messages = Array.isArray(parsed) ? parsed : [parsed];
        }
      }

      const match = messages.find((m) => m.id === id) ?? messages.find((m) => m.result !== undefined || m.error !== undefined);
      if (!match) {
        throw new Error(`MCP server "${this.config.name}" returned no JSON-RPC response for ${method}`);
      }
      if (match.error) {
        throw formatRpcError(this.config.name, method, match.error);
      }
      return match.result;
    } finally {
      cleanup();
    }
  }

  async notify(method: string, params: Record<string, unknown> | undefined, timeoutMs: number): Promise<void> {
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const { signal, cleanup } = createTimeoutSignal(timeoutMs);
    try {
      const res = await this.postJsonRpc(payload, signal);
      if (!res.ok && res.status !== 202 && res.status !== 204) {
        const snippet = (await res.text().catch(() => "")).trim().slice(0, 200);
        throw new Error(`MCP server "${this.config.name}" HTTP ${res.status} on ${method}${snippet ? `: ${snippet}` : ""}`);
      }
      await res.text().catch(() => "");
    } finally {
      cleanup();
    }
  }
  async close(): Promise<void> {
    if (!this.sessionId) return;
    const headers = this.buildHeaders();
    delete headers["content-type"];
    this.sessionId = undefined;
    const { signal, cleanup } = createTimeoutSignal(3_000);
    try {
      await fetch(this.config.url, { method: "DELETE", headers, signal }).catch(() => undefined);
    } finally {
      cleanup();
    }
  }
}

export class McpClient {
  readonly config: McpServerConfig;
  private readonly transport: RawMcpTransport;
  private connected = false;
  private connectPromise?: Promise<void>;
  serverInfo?: { name: string; version?: string };
  protocolVersion?: string;
  private cachedToolCount?: number;

  constructor(config: McpServerConfig) {
    this.config = config;
    this.transport = config.transport === "stdio" ? new StdioMcpTransport(config) : new HttpMcpTransport(config);
  }

  isConnected(): boolean {
    return this.connected && !(this.transport.isDisconnected?.() ?? false);
  }

  getCachedToolCount(): number | undefined {
    return this.cachedToolCount;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.connected && !(this.transport.isDisconnected?.() ?? false)) return;
    if (this.connected && this.transport.isDisconnected?.()) {
      this.connected = false;
      this.connectPromise = undefined;
    }
    if (this.connectPromise) return this.connectPromise;

    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.connectPromise = (async () => {
      const result = await this.transport.request(
        "initialize",
        {
          protocolVersion: DEFAULT_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "onlyloops", version },
        },
        timeoutMs,
        signal,
      );
      if (isRecord(result)) {
        if (typeof result.protocolVersion === "string" && result.protocolVersion) {
          this.protocolVersion = result.protocolVersion;
          this.transport.setProtocolVersion?.(result.protocolVersion);
        }
        if (isRecord(result.serverInfo) && typeof result.serverInfo.name === "string") {
          this.serverInfo = {
            name: result.serverInfo.name,
            ...(typeof result.serverInfo.version === "string" ? { version: result.serverInfo.version } : {}),
          };
        }
      }
      await this.transport.notify("notifications/initialized", undefined, timeoutMs).catch(() => undefined);
      this.connected = true;
    })();

    try {
      await this.connectPromise;
    } catch (err) {
      this.connectPromise = undefined;
      throw err;
    }
  }

  async listTools(signal?: AbortSignal): Promise<McpToolInfo[]> {
    await this.connect(signal);
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 20; page++) {
      const res = await this.transport.request(
        "tools/list",
        cursor ? { cursor } : {},
        timeoutMs,
        signal,
      );
      if (!isRecord(res)) break;
      const list = Array.isArray(res.tools) ? res.tools : [];
      for (const item of list) {
        if (!isRecord(item) || typeof item.name !== "string") continue;
        tools.push({
          server: this.config.name,
          name: item.name,
          ...(typeof item.title === "string" ? { title: item.title } : {}),
          ...(typeof item.description === "string" ? { description: item.description } : {}),
          ...(isRecord(item.inputSchema) ? { inputSchema: item.inputSchema } : {}),
        });
      }
      cursor = typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined;
      if (!cursor) break;
    }

    this.cachedToolCount = tools.length;
    return tools;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> = {},
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<McpCallToolResult> {
    await this.connect(opts?.signal);
    const timeoutMs = opts?.timeoutMs ?? this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const res = await this.transport.request(
      "tools/call",
      { name: toolName, arguments: args },
      timeoutMs,
      opts?.signal,
    );
    const rec = isRecord(res) ? res : {};
    const content: McpContentBlock[] = Array.isArray(rec.content)
      ? rec.content.filter((c): c is McpContentBlock => isRecord(c) && typeof c.type === "string")
      : [];
    return {
      server: this.config.name,
      tool: toolName,
      isError: rec.isError === true,
      content,
      ...(rec.structuredContent !== undefined ? { structuredContent: rec.structuredContent } : {}),
    };
  }

  async listResources(signal?: AbortSignal): Promise<McpResourceInfo[]> {
    await this.connect(signal);
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const resources: McpResourceInfo[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 20; page++) {
      const res = await this.transport.request(
        "resources/list",
        cursor ? { cursor } : {},
        timeoutMs,
        signal,
      );
      if (!isRecord(res)) break;
      const list = Array.isArray(res.resources) ? res.resources : [];
      for (const item of list) {
        if (!isRecord(item) || typeof item.uri !== "string") continue;
        resources.push({
          server: this.config.name,
          uri: item.uri,
          ...(typeof item.name === "string" ? { name: item.name } : {}),
          ...(typeof item.description === "string" ? { description: item.description } : {}),
          ...(typeof item.mimeType === "string" ? { mimeType: item.mimeType } : {}),
        });
      }
      cursor = typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : undefined;
      if (!cursor) break;
    }

    return resources;
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<McpReadResourceResult> {
    await this.connect(signal);
    const timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const res = await this.transport.request("resources/read", { uri }, timeoutMs, signal);
    const rec = isRecord(res) ? res : {};
    const rawContents = Array.isArray(rec.contents) ? rec.contents : [];
    const contents = rawContents
      .filter((c): c is Record<string, unknown> => isRecord(c) && typeof c.uri === "string")
      .map((c) => ({
        uri: String(c.uri),
        ...(typeof c.mimeType === "string" ? { mimeType: c.mimeType } : {}),
        ...(typeof c.text === "string" ? { text: c.text } : {}),
        ...(typeof c.blob === "string" ? { blob: c.blob } : {}),
      }));
    return { server: this.config.name, uri, contents };
  }

  async close(): Promise<void> {
    this.connected = false;
    this.connectPromise = undefined;
    await this.transport.close();
  }
}
