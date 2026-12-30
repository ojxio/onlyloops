import fs from "node:fs";
import path from "node:path";

export const SESSION_RUNTIME_FILE = "runtime.json";

export interface SessionRpcEndpoint {
  url: string;
  token: string;
}

export interface SessionWorkspaceRuntime {
  uri: string;
  command: string;
}

export interface SessionRuntimeState {
  sessionId?: string;
  daemon?: SessionRpcEndpoint;
  mcp?: SessionRpcEndpoint;
  searchScope?: string;
  workspace?: SessionWorkspaceRuntime;
  feishuHistoryCommand?: string;
  personalSendCommand?: string;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseEndpoint(value: unknown): SessionRpcEndpoint | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const url = asNonEmptyString(record.url);
  const token = asNonEmptyString(record.token);
  return url && token ? { url, token } : undefined;
}

function parseWorkspace(value: unknown): SessionWorkspaceRuntime | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const uri = asNonEmptyString(record.uri);
  const command = asNonEmptyString(record.command);
  return uri && command ? { uri, command } : undefined;
}

export function sessionRuntimePath(sessionDir: string): string {
  return path.join(sessionDir, SESSION_RUNTIME_FILE);
}

export function readSessionRuntime(sessionDir?: string, env: NodeJS.ProcessEnv = process.env): SessionRuntimeState | undefined {
  const dir = asNonEmptyString(sessionDir) ?? asNonEmptyString(env.ONLYLOOPS_SESSION);
  if (!dir) return undefined;
  let raw: string;
  try {
    raw = fs.readFileSync(sessionRuntimePath(dir), "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    const state: SessionRuntimeState = {};
    const sessionId = asNonEmptyString(record.sessionId);
    const daemon = parseEndpoint(record.daemon);
    const mcp = parseEndpoint(record.mcp);
    const searchScope = asNonEmptyString(record.searchScope);
    const workspace = parseWorkspace(record.workspace);
    const feishuHistoryCommand = asNonEmptyString(record.feishuHistoryCommand);
    const personalSendCommand = asNonEmptyString(record.personalSendCommand);
    if (sessionId) state.sessionId = sessionId;
    if (daemon) state.daemon = daemon;
    if (mcp) state.mcp = mcp;
    if (searchScope) state.searchScope = searchScope;
    if (workspace) state.workspace = workspace;
    if (feishuHistoryCommand) state.feishuHistoryCommand = feishuHistoryCommand;
    if (personalSendCommand) state.personalSendCommand = personalSendCommand;
    return state;
  } catch {
    return undefined;
  }
}

export function writeSessionRuntime(sessionDir: string, state: SessionRuntimeState): void {
  fs.mkdirSync(sessionDir, { recursive: true });
  const clean: SessionRuntimeState = {};
  for (const key of Object.keys(state) as Array<keyof SessionRuntimeState>) {
    const value = state[key];
    if (value !== undefined) (clean as Record<string, unknown>)[key] = value;
  }
  const target = sessionRuntimePath(sessionDir);
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
    try {
      fs.chmodSync(target, 0o600);
    } catch {
      // Best-effort on filesystems that ignore POSIX permissions.
    }
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

export function updateSessionRuntime(
  sessionDir: string,
  patch: Partial<SessionRuntimeState>,
): SessionRuntimeState {
  const next: SessionRuntimeState = { ...readSessionRuntime(sessionDir) };
  for (const key of Object.keys(patch) as Array<keyof SessionRuntimeState>) {
    const value = patch[key];
    if (value === undefined) delete next[key];
    else (next as Record<string, unknown>)[key] = value;
  }
  writeSessionRuntime(sessionDir, next);
  return next;
}

export function removeSessionRuntime(sessionDir?: string): void {
  const dir = asNonEmptyString(sessionDir);
  if (!dir) return;
  try {
    fs.unlinkSync(sessionRuntimePath(dir));
  } catch {
    // Already removed or never created.
  }
}

export function resolveRuntimeDaemonRpc(env: NodeJS.ProcessEnv = process.env): SessionRpcEndpoint | undefined {
  return readSessionRuntime(undefined, env)?.daemon;
}

export function resolveRuntimeMcpRpc(env: NodeJS.ProcessEnv = process.env): SessionRpcEndpoint | undefined {
  const runtime = readSessionRuntime(undefined, env);
  return runtime?.mcp ?? runtime?.daemon;
}
