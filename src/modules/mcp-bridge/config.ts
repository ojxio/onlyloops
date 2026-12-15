import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  McpConfigLoadOptions,
  McpHttpServerConfig,
  McpOAuthTokenEntry,
  McpServerConfig,
  McpStdioServerConfig,
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseHeaders(value: unknown): Record<string, string> | undefined {
  if (Array.isArray(value)) {
    // ACP format: [{ name, value }]
    const out: Record<string, string> = {};
    for (const entry of value) {
      if (!isRecord(entry)) continue;
      const name = asString(entry.name);
      const val = typeof entry.value === "string" ? entry.value : undefined;
      if (name && val !== undefined) out[name] = val;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return parseStringRecord(value);
}

function parseEnv(value: unknown): Record<string, string> | undefined {
  if (Array.isArray(value)) {
    // ACP format: [{ name, value }]
    const out: Record<string, string> = {};
    for (const entry of value) {
      if (!isRecord(entry)) continue;
      const name = asString(entry.name);
      const val = typeof entry.value === "string" ? entry.value : undefined;
      if (name && val !== undefined) out[name] = val;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return parseStringRecord(value);
}

function parseTimeoutMs(entry: Record<string, unknown>): number | undefined {
  if (typeof entry.timeoutMs === "number" && Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0) {
    return Math.round(entry.timeoutMs);
  }
  if (typeof entry.timeoutSeconds === "number" && Number.isFinite(entry.timeoutSeconds) && entry.timeoutSeconds > 0) {
    return Math.round(entry.timeoutSeconds * 1000);
  }
  return undefined;
}

export function loadOAuthTokenStore(filePath?: string): Map<string, McpOAuthTokenEntry> {
  const store = new Map<string, McpOAuthTokenEntry>();
  if (!filePath || !fs.existsSync(filePath)) return store;
  const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as unknown;
  if (!isRecord(raw)) return store;
  for (const [serverUrl, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) continue;
    const tokenObj = isRecord(entry.token) ? entry.token : entry;
    const accessToken = asString(tokenObj.access_token) ?? asString(tokenObj.accessToken);
    const refreshToken = asString(tokenObj.refresh_token) ?? asString(tokenObj.refreshToken);
    if (!accessToken && !refreshToken) continue;
    store.set(serverUrl, {
      clientId: asString(entry.client_id) ?? asString(entry.clientId),
      clientSecret: asString(entry.client_secret) ?? asString(entry.clientSecret),
      tokenUrl: asString(entry.token_url) ?? asString(entry.tokenUrl),
      accessToken,
      tokenType: asString(tokenObj.token_type) ?? asString(tokenObj.tokenType) ?? "Bearer",
      refreshToken,
      expiry: asString(tokenObj.expiry) ?? asString(tokenObj.expiresAt),
      authStyle: typeof entry.auth_style === "number" ? entry.auth_style : undefined,
    });
  }
  return store;
}

function hasAuthorizationHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
}

function normalizeServerEntry(
  name: string,
  entry: unknown,
  oauthStore: Map<string, McpOAuthTokenEntry>,
): McpServerConfig | undefined {
  if (!isRecord(entry)) return undefined;
  if (entry.disabled === true) return undefined;

  const timeoutMs = parseTimeoutMs(entry) ?? DEFAULT_TIMEOUT_MS;
  const url = asString(entry.url) ?? asString(entry.serverUrl);
  const command = asString(entry.command);
  const explicitType = (asString(entry.type) ?? asString(entry.transport))?.toLowerCase();

  if (explicitType === "sse") return undefined;

  if (url && explicitType !== "stdio") {
    const headers = parseHeaders(entry.headers);
    const oauth = !hasAuthorizationHeader(headers) ? oauthStore.get(url) : undefined;
    const httpCfg: McpHttpServerConfig = {
      name,
      transport: "http",
      url,
      ...(headers ? { headers } : {}),
      ...(oauth ? { oauth } : {}),
      timeoutMs,
    };
    return httpCfg;
  }

  if (command) {
    const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : undefined;
    const env = parseEnv(entry.env);
    const cwd = asString(entry.cwd);
    const stdioCfg: McpStdioServerConfig = {
      name,
      transport: "stdio",
      command,
      ...(args && args.length > 0 ? { args } : {}),
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
      timeoutMs,
    };
    return stdioCfg;
  }

  return undefined;
}

export function parseMcpConfigObject(
  raw: unknown,
  oauthStore: Map<string, McpOAuthTokenEntry> = new Map(),
): McpServerConfig[] {
  if (!isRecord(raw)) return [];
  const container = isRecord(raw.mcpServers)
    ? raw.mcpServers
    : isRecord(raw.servers)
      ? raw.servers
      : isRecord(raw.mcp) && isRecord(raw.mcp.servers)
        ? raw.mcp.servers
        : undefined;
  if (!container) return [];
  const out: McpServerConfig[] = [];
  for (const [name, entry] of Object.entries(container)) {
    const cleanName = name.trim();
    if (!cleanName) continue;
    const normalized = normalizeServerEntry(cleanName, entry, oauthStore);
    if (normalized) out.push(normalized);
  }
  return out;
}

export function normalizeAcpMcpServers(
  raw: unknown,
  oauthStore: Map<string, McpOAuthTokenEntry> = new Map(),
): McpServerConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: McpServerConfig[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const name = asString(entry.name);
    if (!name) continue;
    const normalized = normalizeServerEntry(name, entry, oauthStore);
    if (normalized) out.push(normalized);
  }
  return out;
}

export function loadMcpServers(options: McpConfigLoadOptions = {}): McpServerConfig[] {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const oauthPath = options.oauthTokensPath ?? asString(env.ONLYLOOPS_MCP_OAUTH_TOKENS);
  const oauthStore = loadOAuthTokenStore(oauthPath);

  const byName = new Map<string, McpServerConfig>();
  const addAll = (list: McpServerConfig[]) => {
    for (const s of list) byName.set(s.name, s);
  };

  const explicitConfigPath = options.configPath ?? asString(env.ONLYLOOPS_MCP_CONFIG);
  const candidateFiles: string[] = [];
  if (explicitConfigPath) {
    if (!fs.existsSync(explicitConfigPath)) {
      throw new Error(`MCP config file not found: ${explicitConfigPath}`);
    }
    candidateFiles.push(explicitConfigPath);
  } else {
    const userDefault = path.join(homeDir, ".onlyloops", "mcp.json");
    if (fs.existsSync(userDefault)) candidateFiles.push(userDefault);
    if (options.cwd) {
      const projectDefault = path.join(path.resolve(options.cwd), ".onlyloops", "mcp.json");
      if (fs.existsSync(projectDefault)) candidateFiles.push(projectDefault);
    }
  }

  for (const filePath of candidateFiles) {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as unknown;
    addAll(parseMcpConfigObject(parsed, oauthStore));
  }

  if (options.extraServers) {
    for (const server of options.extraServers) {
      if (server.transport === "http" && !hasAuthorizationHeader(server.headers) && !server.oauth) {
        const oauth = oauthStore.get(server.url);
        byName.set(server.name, oauth ? { ...server, oauth } : server);
      } else {
        byName.set(server.name, server);
      }
    }
  }

  return [...byName.values()];
}

export function collectMcpSecrets(servers: McpServerConfig[]): string[] {
  const secrets = new Set<string>();
  const addSecret = (value?: string) => {
    if (!value || value.length < 8) return;
    secrets.add(value);
    const bearer = /^Bearer\s+(.+)$/i.exec(value);
    if (bearer?.[1] && bearer[1].length >= 8) secrets.add(bearer[1]);
  };
  for (const s of servers) {
    if (s.transport === "http") {
      for (const [k, v] of Object.entries(s.headers ?? {})) {
        if (/auth|token|key|secret|cookie/i.test(k)) addSecret(v);
      }
      addSecret(s.oauth?.accessToken);
      addSecret(s.oauth?.refreshToken);
      addSecret(s.oauth?.clientSecret);
    } else {
      for (const [k, v] of Object.entries(s.env ?? {})) {
        if (/auth|token|key|secret|password|cookie/i.test(k)) addSecret(v);
      }
    }
  }
  return [...secrets];
}
