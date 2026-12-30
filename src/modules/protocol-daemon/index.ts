import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { OnlyLoopsKernel } from "../../core/kernel.js";
import type { KernelEvent, MessageContentPart, UserPromptInput } from "../../core/types.js";
import { buildUserPromptInput } from "../multimodal/index.js";
import type { SandboxMode } from "../sandbox-guard/sandbox.js";
import { removeSessionRuntime, updateSessionRuntime, type SessionRuntimeState } from "../../session-runtime.js";

import type { PeerContext, PeerExchangeBroker } from "../peer-exchange/index.js";
import { handleMcpRpc, type McpBridgeManager } from "../mcp-bridge/index.js";
import { SessionMesh, type SessionMeshOptions, type SessionSummary, type SessionSpec } from "../session-mesh/index.js";

export type ManagedSessionSummary = SessionSummary;
export type ManagedSessionStatus = SessionSummary["status"];

export interface DaemonSessionFactory {
  createSession(params: {
    sessionId: string;
    cwd: string;
    sessionDir: string;
    model?: string;
    providerId?: string;
    sandboxMode?: SandboxMode;
    sessionToken?: string;
    sessionEnv?: Record<string, string>;
    runtimeState?: Partial<SessionRuntimeState>;
  }): OnlyLoopsKernel;
}

export interface OnlyLoopsDaemonOptions {
  sessionsRoot: string;
  factory: DaemonSessionFactory;
  authToken?: string;
  defaultSandboxMode?: SandboxMode;
  peerBroker?: PeerExchangeBroker;
  peerContext?(sessionId: string): Omit<PeerContext, "sessionId" | "signal">;
  mcpBridge?: McpBridgeManager;
  meshOptions?: Omit<SessionMeshOptions, "createSession">;
}

interface ManagedSession {
  sessionDir: string;
  sessionToken: string;
  kernel: OnlyLoopsKernel;
  sseClients: Set<http.ServerResponse>;
  recentEvents: KernelEvent[];
  unsubscribe?: () => void;
}

/**
 * Daemon-first control plane (App-Server).
 * Hosts multiple concurrent OnlyLoops sessions behind HTTP JSON-RPC + SSE event streams
 * (bindable to 127.0.0.1 or a Unix domain socket), allowing CLI, Orca/T3 workbenches,
 * Web UI, and IM/chat bridges to observe, steer, or take over the same live session.
 */
export class OnlyLoopsDaemon {
  readonly peers?: PeerExchangeBroker;
  readonly mcp?: McpBridgeManager;
  private readonly peerContext?: OnlyLoopsDaemonOptions["peerContext"];
  readonly mesh: SessionMesh;
  readonly authToken: string;
  private readonly sessionsRoot: string;
  private readonly factory: DaemonSessionFactory;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly sessionTokens = new Map<string, string>();
  private readonly defaultSandboxMode?: SandboxMode;
  private daemonUrl?: string;
  private server?: http.Server;

  constructor(options: OnlyLoopsDaemonOptions) {
    this.sessionsRoot = path.resolve(options.sessionsRoot);
    this.factory = options.factory;
    this.peers = options.peerBroker;
    this.mcp = options.mcpBridge;
    this.peerContext = options.peerContext;
    this.defaultSandboxMode = options.defaultSandboxMode;
    this.mesh = new SessionMesh({ ...options.meshOptions, createSession: spec => this.createRegistration(spec) });
    this.authToken = options.authToken ?? crypto.randomBytes(16).toString("hex");
    fs.mkdirSync(this.sessionsRoot, { recursive: true });
  }

  async listenTcp(port = 0, host = "127.0.0.1"): Promise<{ host: string; port: number; url: string }> {
    const server = this.ensureServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve());
    });
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    this.daemonUrl = `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`;
    this.syncSessionRuntimeUrls();
    return { host, port: actualPort, url: this.daemonUrl };
  }

  async listenUnix(socketPath: string): Promise<{ socketPath: string }> {
    const resolved = path.resolve(socketPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
    const server = this.ensureServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(resolved, () => resolve());
    });
    return { socketPath: resolved };
  }

  async close(): Promise<void> {
    this.sessionTokens.clear();
    this.daemonUrl = undefined;
    this.peers?.close();
    await Promise.allSettled([
      this.mesh.close(),
      ...Array.from(this.sessions.values(), s => s.kernel.close?.()),
      this.mcp?.close(),
    ]);
    for (const s of this.sessions.values()) {
      for (const client of s.sseClients) client.end();
      s.sseClients.clear();
      s.unsubscribe?.();
      removeSessionRuntime(s.sessionDir);
    }
    this.sessions.clear();
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
  }

  listSessions(): ManagedSessionSummary[] {
    return this.mesh.listSessions();
  }

  createManagedSession(params: SessionSpec): ManagedSessionSummary {
    return this.mesh.registerSession(this.createRegistration(params));
  }

  private createRegistration(params: SessionSpec) {
    const cwd = path.resolve(params.cwd);
    const sessionId = `fl_${crypto.randomBytes(6).toString("hex")}`;
    const sessionDir = path.join(this.sessionsRoot, sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });

    const sessionToken = crypto.randomBytes(16).toString("hex");
    const sandboxMode = params.sandboxMode ?? this.defaultSandboxMode;
    const runtimeState: Partial<SessionRuntimeState> = {
      sessionId,
      ...(this.daemonUrl ? { daemon: { url: this.daemonUrl, token: sessionToken } } : {}),
    };
    updateSessionRuntime(sessionDir, runtimeState);
    const kernel = this.factory.createSession({
      sessionToken,
      sessionEnv: {},
      runtimeState,
      sessionId,
      cwd,
      sessionDir,
      model: params.model,
      providerId: params.providerId,
      sandboxMode,
    });

    const managed: ManagedSession = {
      sessionDir,
      sessionToken,
      kernel,
      sseClients: new Set(),
      recentEvents: [],
    };

    const onRegistered = () => {
      managed.unsubscribe = kernel.subscribe((ev) => {
        managed.recentEvents.push(ev);
        if (managed.recentEvents.length > 200) managed.recentEvents.shift();

        const payload = `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
        for (const res of managed.sseClients) {
          res.write(payload);
        }
      });
      this.sessions.set(sessionId, managed);
      this.sessionTokens.set(sessionToken, sessionId);
    };
    return { sessionId, cwd, sessionDir, name: params.name, sandboxMode, kernel, onRegistered };
  }

  private syncSessionRuntimeUrls(): void {
    if (!this.daemonUrl) return;
    for (const [sessionId, managed] of this.sessions) {
      updateSessionRuntime(managed.sessionDir, {
        sessionId,
        daemon: { url: this.daemonUrl, token: managed.sessionToken },
      });
    }
  }

  private ensureServer(): http.Server {
    if (this.server) return this.server;
    this.server = http.createServer((req, res) => {
      void this.routeRequest(req, res);
    });
    return this.server;
  }

  private async routeRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    const authHeader = req.headers.authorization;
    const tokenParam = url.searchParams.get("token");
    const admin = authHeader === `Bearer ${this.authToken}` || tokenParam === this.authToken;
    const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
    const authSessionId = admin ? undefined : this.sessionTokens.get(bearer ?? tokenParam ?? "");
    if (pathname === "/health" && !authSessionId) {
      return sendJson(res, 200, { ok: true, sessions: this.sessions.size });
    }
    if (!admin && !authSessionId) {
      return sendJson(res, 401, { error: "Unauthorized" });
    }

    if (authSessionId && !(method === "POST" && pathname === "/rpc")) {
      return sendJson(res, 403, { error: "Session token requires a mesh RPC" });
    }

    if (method === "GET" && pathname === "/sessions") {
      return sendJson(res, 200, { sessions: this.listSessions() });
    }

    if (method === "POST" && pathname === "/sessions") {
      try {
        return sendJson(res, 201, this.createManagedSession(sessionSpec(await readJsonBody(req))));
      } catch (error) {
        return sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    const match = pathname.match(/^\/sessions\/([^/]+)\/(prompt|steer|abort|events)$/);
    if (match) {
      const [, sessionId, action] = match;
      const managed = this.sessions.get(sessionId!);
      if (!managed) return sendJson(res, 404, { error: `Session not found: ${sessionId}` });

      if (action === "events" && method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        for (const ev of managed.recentEvents) {
          res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        }
        managed.sseClients.add(res);
        req.on("close", () => managed.sseClients.delete(res));
        return;
      }

      if (action === "steer" && method === "POST") {
        try {
          const body = await readJsonBody(req);
          const input = parseDaemonPromptBody(body, "message", managed.kernel.cwd);
          managed.kernel.steer(input);
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (action === "abort" && method === "POST") {
        managed.kernel.abort();
        return sendJson(res, 200, { ok: true });
      }

      if (action === "prompt" && method === "POST") {
        let promptInput: UserPromptInput;
        try {
          const body = await readJsonBody(req);
          promptInput = parseDaemonPromptBody(body, "prompt", managed.kernel.cwd);
          if ((typeof promptInput === "string" && !promptInput.trim()) || (Array.isArray(promptInput) && promptInput.length === 0)) {
            return sendJson(res, 400, { error: "prompt or images is required" });
          }
        } catch (err) {
          return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        try {
          const result = await this.mesh.runTurn(sessionId!, promptInput);
          return sendJson(res, 200, result);
        } catch (err) {
          return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      }
    }

    if (method === "POST" && pathname === "/rpc") {
      const rpc = await readJsonBody(req);
      const id = rpc.id ?? null;
      const rpcMethod = String(rpc.method ?? "");
      const params = (rpc.params as Record<string, unknown> | undefined) ?? {};
      if (rpcMethod === "sessions.list") {
        return sendJson(res, 200, { jsonrpc: "2.0", id, result: { sessions: this.listSessions() } });
      }
      if (authSessionId && !["sessions.peek", "sessions.ask", "sessions.spawn", "peers.list", "peers.ask", "peers.watch", "peers.tell", "mcp.servers", "mcp.tools", "mcp.call", "mcp.resources", "mcp.read"].includes(rpcMethod)) {
        return sendJson(res, 403, { error: "Session token requires a mesh RPC" });
      }
      const actor = (field: string) => {
        if (authSessionId && params[field] !== undefined && params[field] !== authSessionId) {
          throw new Error("Cannot act as another session");
        }
        return authSessionId ?? optionalText(params[field], field);
      };
      try {
        let result: unknown;
        switch (rpcMethod) {
          case "peers.list":
          case "peers.ask":
          case "peers.watch":
          case "peers.tell": {
            const session = actor("sessionId");
            if (!this.peers) throw new Error("Peer exchange is unavailable");
            if (rpcMethod === "peers.list") {
              const ctxChat = session ? this.peerContext?.(session)?.chatId : undefined;
              const reqChat = optionalText(params.chatId, "chatId");
              result = await this.peers.listPeersAsync(ctxChat ?? reqChat);
              break;
            }
            const sessionId = requiredText(session, "sessionId");
            const controller = new AbortController();
            const abort = () => controller.abort();
            res.once("close", abort);
            try {
              const waitFor = params.waitFor;
              if (waitFor !== undefined && waitFor !== "all" && waitFor !== "any") throw new Error("Invalid waitFor");
              const waitMs = optionalNumber(params.waitMs, "waitMs");
              if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 2147483647)) throw new Error("Invalid waitMs");
              const hostCtx = this.peerContext?.(sessionId);
              const reqChat = optionalText(params.chatId, "chatId");
              const chatId = hostCtx?.chatId ?? reqChat;
              const context = { ...hostCtx, ...(chatId ? { chatId } : {}), sessionId, signal: controller.signal };
              const exchangeId = optionalText(params.exchangeId, "exchangeId");
              if (rpcMethod === "peers.watch") {
                result = await this.peers.watchPeer({ ...context, exchangeId: requiredText(exchangeId, "exchangeId"), waitFor, waitMs });
              } else {
                const peers = params.peers === undefined
                  ? undefined
                  : Array.isArray(params.peers)
                    ? params.peers.map(p => requiredText(p, "peer"))
                    : requiredText(params.peers, "peers");
                const targets = { ...context, ...(peers !== undefined ? { peers } : {}), exchangeId };
                result = rpcMethod === "peers.tell" ? await this.peers.tellPeer({ ...targets, message: requiredText(params.message, "message") })
                  : await this.peers.askPeer({ ...targets, question: requiredText(params.question, "question"), waitFor, waitMs });
              }
            } finally { res.off("close", abort); }
            break;
          }
          case "mcp.servers":
          case "mcp.tools":
          case "mcp.call":
          case "mcp.resources":
          case "mcp.read": {
            if (!this.mcp) throw new Error("MCP bridge is unavailable");
            const controller = new AbortController();
            const abort = () => controller.abort();
            res.once("close", abort);
            try {
              result = await handleMcpRpc(this.mcp, rpcMethod, params, controller.signal);
            } finally {
              res.off("close", abort);
            }
            break;
          }
          case "sessions.create":
            result = this.createManagedSession(sessionSpec(params));
            break;
          case "sessions.peek":
            result = this.mesh.peekSession(requiredText(params.sessionRef, "sessionRef"), {
              turns: optionalNumber(params.turns, "turns"),
              viewerSessionId: actor("viewerSessionId"),
            });
            break;
          case "sessions.ask":
            result = await this.mesh.askSession({
              fromSessionId: requiredText(actor("fromSessionId"), "fromSessionId"),
              to: requiredText(params.to, "to"), question: requiredText(params.question, "question"),
              urgent: optionalBoolean(params.urgent, "urgent"), waitMs: optionalNumber(params.waitMs, "waitMs"),
            });
            break;
          case "sessions.spawn": {
            const parentSessionId = requiredText(actor("parentSessionId"), "parentSessionId");
            const requestedSandboxMode = parseSandboxMode(params.sandboxMode);
            let requestedCwd = optionalText(params.cwd, "cwd");
            if (authSessionId) {
              const parent = this.mesh.listSessions().find((s) => s.sessionId === authSessionId);
              const parentSandboxMode = parent?.sandboxMode ?? this.defaultSandboxMode;
              if (
                requestedSandboxMode !== undefined &&
                (parentSandboxMode === undefined || SANDBOX_RANK[requestedSandboxMode] < SANDBOX_RANK[parentSandboxMode])
              ) {
                throw new Error("Scoped session token cannot weaken sandboxMode");
              }
              if (requestedCwd !== undefined && parent && parentSandboxMode !== "off") {
                requestedCwd = resolveScopedSpawnCwd(parent.cwd, requestedCwd);
              }
            }
            result = this.mesh.spawnSession({
              parentSessionId, prompt: requiredText(params.prompt, "prompt"),
              name: optionalText(params.name, "name"), cwd: requestedCwd,
              model: optionalText(params.model, "model"), providerId: optionalText(params.providerId, "providerId"), sandboxMode: requestedSandboxMode,
              reportBack: optionalBoolean(params.reportBack, "reportBack"),
            });
            break;
          }
          default:
            return sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown RPC method: ${rpcMethod}` } });
        }
        return sendJson(res, 200, { jsonrpc: "2.0", id, result });
      } catch (error) {
        return sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32602, message: error instanceof Error ? error.message : String(error) } });
      }
    }

    return sendJson(res, 404, { error: "Not found" });
  }
}

const SANDBOX_RANK: Record<SandboxMode, number> = {
  off: 0,
  "workspace-write": 1,
  "read-only": 2,
};

function parseSandboxMode(value: unknown): SandboxMode | undefined {
  if (value === undefined || value === "off" || value === "workspace-write" || value === "read-only") return value;
  throw new Error("Invalid sandboxMode");
}

function resolveScopedSpawnCwd(parentCwd: string, requestedCwd: string): string {
  let realParentCwd: string;
  let realCwd: string;
  let isDirectory = false;
  try {
    realParentCwd = fs.realpathSync(parentCwd);
    realCwd = fs.realpathSync(path.resolve(parentCwd, requestedCwd));
    isDirectory = fs.statSync(realCwd).isDirectory();
  } catch {
    throw new Error("Spawn cwd must be an existing directory");
  }
  if (!isDirectory) {
    throw new Error("Spawn cwd must be an existing directory");
  }
  const rel = path.relative(realParentCwd, realCwd);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error("Sandboxed session cannot spawn outside its cwd");
  }
  return realCwd;
}

function sessionSpec(params: Record<string, unknown>): SessionSpec {
  return {
    cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
    name: typeof params.name === "string" ? params.name : undefined,
    model: typeof params.model === "string" ? params.model : undefined,
    providerId: typeof params.providerId === "string" ? params.providerId : undefined,
    sandboxMode: parseSandboxMode(params.sandboxMode),
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function requiredText(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  return value;
}
function optionalText(value: unknown, field: string) {
  return value === undefined ? undefined : requiredText(value, field);
}
function optionalNumber(value: unknown, field: string) {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid ${field}`);
  return value;
}
function optionalBoolean(value: unknown, field: string) {
  if (value === undefined || typeof value === "boolean") return value;
  throw new Error(`Invalid ${field}`);
}

function parseDaemonPromptBody(body: Record<string, unknown>, field: "prompt" | "message", cwd: string): UserPromptInput {
  const raw = body[field] ?? (field === "message" ? body.prompt : undefined);
  const images = Array.isArray(body.images) ? body.images.filter((v): v is string => typeof v === "string" && v.trim().length > 0) : undefined;
  if (Array.isArray(raw)) {
    const parts = raw as MessageContentPart[];
    if (!images?.length) return parts;
    const extra = buildUserPromptInput(undefined, images, { cwd });
    return Array.isArray(extra) ? [...parts, ...extra] : parts;
  }
  return buildUserPromptInput(typeof raw === "string" ? raw : undefined, images, { cwd });
}
