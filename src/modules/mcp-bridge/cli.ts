import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadMcpServers } from "./config.js";
import { handleMcpRpc, McpBridgeManager } from "./manager.js";
import type { McpCallToolResult, McpReadResourceResult, McpResourceInfo, McpServerSummary, McpToolInfo } from "./types.js";

function option(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  if (value === true) throw new Error(`--${key} requires a value`);
  return typeof value === "string" ? value : undefined;
}

function parseArgsJson(rawArgs?: string, argsFile?: string): Record<string, unknown> {
  const source = argsFile ? fs.readFileSync(argsFile, "utf-8") : rawArgs;
  if (!source || !source.trim()) return {};
  const parsed = JSON.parse(source) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("MCP tool arguments must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

async function callRemoteRpc(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(new URL("/rpc", url), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`MCP bridge RPC returned HTTP ${response.status}`);
  const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message || "MCP bridge RPC error");
  return body.result;
}

function formatServers(servers: McpServerSummary[]): string {
  if (servers.length === 0) return "(no MCP servers configured)";
  return servers
    .map((s) => `${s.name}\t${s.transport}\t${s.target}${s.connected ? "\tconnected" : ""}`)
    .join("\n");
}

function formatTools(tools: McpToolInfo[], includeSchema: boolean): string {
  if (tools.length === 0) return "(no tools)";
  return tools
    .map((t) => {
      const cleanDesc = t.description ? t.description.replace(/\s+/g, " ").trim() : "";
      const shownDesc =
        !includeSchema && cleanDesc.length > 140 ? `${cleanDesc.slice(0, 137)}...` : cleanDesc;
      const desc = shownDesc ? ` — ${shownDesc}` : "";
      if (!includeSchema || !t.inputSchema) return `${t.server}/${t.name}${desc}`;
      return `${t.server}/${t.name}${desc}\n  schema: ${JSON.stringify(t.inputSchema)}`;
    })
    .join("\n");
}

function extensionFromMime(mimeType: string): string {
  const subtype = mimeType.includes("/") ? mimeType.split("/", 2)[1]! : mimeType;
  const base = subtype.split(";", 1)[0]!.split("+", 1)[0]!.trim().toLowerCase();
  if (!base || base === "octet-stream") return "bin";
  if (base === "x-wav") return "wav";
  if (base === "mpeg") return "mp3";
  return /^[a-z0-9]{1,10}$/.test(base) ? base : "bin";
}

function decodeStrictBase64(data: string): Buffer {
  const compact = data.replace(/\s+/g, "");
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error("invalid base64 payload");
  }
  return Buffer.from(compact, "base64");
}

function createMediaDirResolver(explicitDir?: string): () => string {
  let cached: string | undefined;
  return () => {
    if (cached) return cached;
    if (explicitDir) {
      const resolved = path.resolve(explicitDir);
      fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
      cached = resolved;
      return cached;
    }
    const sessionDir = process.env.ONLYLOOPS_SESSION?.trim();
    if (sessionDir && fs.existsSync(sessionDir) && fs.statSync(sessionDir).isDirectory()) {
      const resolved = path.join(path.resolve(sessionDir), "mcp-media");
      fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
      cached = resolved;
      return cached;
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-mcp-"));
    try {
      fs.chmodSync(tmpDir, 0o700);
    } catch {
      /* ignore on platforms without POSIX chmod */
    }
    cached = tmpDir;
    return cached;
  };
}

function spillBase64Media(params: {
  kind: string;
  data: string;
  mimeType?: string;
  index: number;
  getSaveDir: () => string;
}): string {
  const mime = params.mimeType?.trim() || "application/octet-stream";
  try {
    const bytes = decodeStrictBase64(params.data);
    const dir = params.getSaveDir();
    const ext = extensionFromMime(mime);
    const filename = `${params.kind}-${params.index}-${crypto.randomBytes(4).toString("hex")}.${ext}`;
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, bytes, { mode: 0o600 });
    return `[${params.kind} (${mime}, ${bytes.length} bytes) saved to ${filePath}]`;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return `[${params.kind} (${mime}) could not be saved: ${reason}]`;
  }
}

export function formatMcpCallResult(result: McpCallToolResult, opts?: { saveDir?: string }): string {
  const parts: string[] = [];
  const getSaveDir = createMediaDirResolver(opts?.saveDir);
  let mediaIndex = 0;

  for (const block of result.content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if ((block.type === "image" || block.type === "audio") && typeof block.data === "string" && block.data.length > 0) {
      mediaIndex += 1;
      parts.push(
        spillBase64Media({
          kind: block.type,
          data: block.data,
          mimeType: typeof block.mimeType === "string" ? block.mimeType : undefined,
          index: mediaIndex,
          getSaveDir,
        }),
      );
    } else if (block.type === "resource" && block.resource !== null && typeof block.resource === "object" && !Array.isArray(block.resource)) {
      const res = block.resource as Record<string, unknown>;
      if (typeof res.text === "string") {
        parts.push(res.text);
      } else if (typeof res.blob === "string" && res.blob.length > 0) {
        mediaIndex += 1;
        parts.push(
          spillBase64Media({
            kind: "resource",
            data: res.blob,
            mimeType: typeof res.mimeType === "string" ? res.mimeType : undefined,
            index: mediaIndex,
            getSaveDir,
          }),
        );
      } else {
        parts.push(`[resource ${typeof res.uri === "string" ? res.uri : ""}]`);
      }
    } else if (block.type === "resource_link" && typeof block.uri === "string") {
      parts.push(`[resource ${block.uri}]`);
    } else {
      parts.push(JSON.stringify(block));
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }
  return parts.join("\n") || "(empty result)";
}

function formatResources(resources: McpResourceInfo[]): string {
  if (resources.length === 0) return "(no resources)";
  return resources.map((r) => `${r.uri}${r.name ? `\t${r.name}` : ""}${r.mimeType ? `\t${r.mimeType}` : ""}`).join("\n");
}

export function formatMcpReadResource(result: McpReadResourceResult, opts?: { saveDir?: string }): string {
  if (result.contents.length === 0) return "(empty resource)";
  const getSaveDir = createMediaDirResolver(opts?.saveDir);
  let blobIndex = 0;

  return result.contents
    .map((c) => {
      if (typeof c.text === "string") return c.text;
      if (typeof c.blob === "string" && c.blob.length > 0) {
        blobIndex += 1;
        return spillBase64Media({
          kind: "blob",
          data: c.blob,
          mimeType: c.mimeType,
          index: blobIndex,
          getSaveDir,
        });
      }
      return JSON.stringify(c);
    })
    .join("\n");
}

function printMcpHelp(): void {
  console.log(`Usage: onlyloops mcp <action> [args] [options]

Actions:
  servers | list                              List configured MCP servers
  tools [server] [tool] [--schema]            List tools (compact summary) or inspect one tool schema
  call <server> <tool> ['<json-args>']        Invoke an MCP tool (media/blobs spill to disk)
  resources <server>                          List MCP resources on a server
  read <server> <uri>                         Read an MCP resource (binary blobs spill to disk)

Options:
  --args '<json>'                             JSON object arguments for call
  --args-file <path>                          Read JSON object arguments from file
  --output-dir <dir>                          Directory for spilled image/audio/blob outputs
  --timeout-ms <ms>                           Per-call timeout override
  --schema                                    Include full descriptions and inputSchema for tools
  --json                                      Emit raw JSON response
  --mcp-config <path>                         Explicit MCP config file (or ONLYLOOPS_MCP_CONFIG)
  --mcp-oauth-tokens <path>                   Explicit OAuth token store (or ONLYLOOPS_MCP_OAUTH_TOKENS)
  --url <url> --token <token>                 Override loopback/daemon RPC endpoint

Environment:
  ONLYLOOPS_MCP_URL / ONLYLOOPS_MCP_TOKEN       Session loopback RPC bridge (auto-used when set)
  ONLYLOOPS_DAEMON_URL / ONLYLOOPS_DAEMON_TOKEN Daemon RPC bridge fallback
  ONLYLOOPS_SESSION                            Default media spill parent (<dir>/mcp-media)`);
}

export async function mcpCommand(args: string[], flags: Record<string, string | boolean>): Promise<void> {
  const [action, ...rest] = args;
  if (flags.help || !action || action === "help") {
    printMcpHelp();
    return;
  }
  let method: string;
  let params: Record<string, unknown> = {};

  switch (action) {
    case "servers":
    case "list":
      method = "mcp.servers";
      break;
    case "tools":
      method = "mcp.tools";
      if (rest[0]) params = { server: rest[0], ...(rest[1] ? { tool: rest[1] } : {}) };
      break;
    case "call": {
      const server = rest[0];
      const tool = rest[1];
      if (!server || !tool) {
        throw new Error("Usage: onlyloops mcp call <server> <tool> ['<json-args>'] [--args '<json>'] [--args-file <path>] [--output-dir <dir>]");
      }
      const rawArgs = option(flags, "args") ?? (rest.length > 2 ? rest.slice(2).join(" ") : undefined);
      const argsFile = option(flags, "args-file");
      const timeoutStr = option(flags, "timeout-ms");
      const timeoutMs = timeoutStr ? Number(timeoutStr) : undefined;
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
        throw new Error(`Invalid --timeout-ms: ${timeoutStr}`);
      }
      method = "mcp.call";
      params = {
        server,
        tool,
        arguments: parseArgsJson(rawArgs, argsFile),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
      break;
    }
    case "resources": {
      const server = rest[0];
      if (!server) throw new Error("Usage: onlyloops mcp resources <server>");
      method = "mcp.resources";
      params = { server };
      break;
    }
    case "read": {
      const server = rest[0];
      const uri = rest[1];
      if (!server || !uri) throw new Error("Usage: onlyloops mcp read <server> <uri> [--output-dir <dir>]");
      method = "mcp.read";
      params = { server, uri };
      break;
    }
    default:
      throw new Error("Usage: onlyloops mcp <servers|tools|call|resources|read> [args]");
  }

  const explicitConfig = option(flags, "mcp-config");
  const explicitOAuth = option(flags, "mcp-oauth-tokens");
  const outputDir = option(flags, "output-dir");
  const rpcUrl = option(flags, "url") ?? process.env.ONLYLOOPS_MCP_URL ?? process.env.ONLYLOOPS_DAEMON_URL;
  const rpcToken = option(flags, "token") ?? process.env.ONLYLOOPS_MCP_TOKEN ?? process.env.ONLYLOOPS_DAEMON_TOKEN;

  let result: unknown;
  if (!explicitConfig && !explicitOAuth && rpcUrl && rpcToken) {
    result = await callRemoteRpc(rpcUrl, rpcToken, method, params);
  } else {
    const servers = loadMcpServers({
      configPath: explicitConfig,
      oauthTokensPath: explicitOAuth,
      cwd: option(flags, "cwd") ?? process.cwd(),
    });
    const manager = new McpBridgeManager(servers);
    try {
      result = await handleMcpRpc(manager, method, params);
    } finally {
      await manager.close();
    }
  }

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (method === "mcp.servers") {
    console.log(formatServers(result as McpServerSummary[]));
  } else if (method === "mcp.tools") {
    console.log(formatTools(result as McpToolInfo[], Boolean(flags.schema || params.tool)));
  } else if (method === "mcp.call") {
    const callRes = result as McpCallToolResult;
    console.log(formatMcpCallResult(callRes, { saveDir: outputDir }));
    if (callRes.isError) process.exitCode = 1;
  } else if (method === "mcp.resources") {
    console.log(formatResources(result as McpResourceInfo[]));
  } else if (method === "mcp.read") {
    console.log(formatMcpReadResource(result as McpReadResourceResult, { saveDir: outputDir }));
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}
