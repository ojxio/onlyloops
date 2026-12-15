export interface McpOAuthTokenEntry {
  clientId?: string;
  clientSecret?: string;
  tokenUrl?: string;
  accessToken?: string;
  tokenType?: string;
  refreshToken?: string;
  expiry?: string;
  authStyle?: number;
}

export interface McpStdioServerConfig {
  name: string;
  transport: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
}

export interface McpHttpServerConfig {
  name: string;
  transport: "http";
  url: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthTokenEntry;
  timeoutMs?: number;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface McpServerSummary {
  name: string;
  transport: "stdio" | "http";
  target: string;
  connected: boolean;
  serverInfo?: { name: string; version?: string };
  toolCount?: number;
}

export interface McpToolInfo {
  server: string;
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  [key: string]: unknown;
}

export interface McpCallToolResult {
  server: string;
  tool: string;
  isError: boolean;
  content: McpContentBlock[];
  structuredContent?: unknown;
}

export interface McpResourceInfo {
  server: string;
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpReadResourceResult {
  server: string;
  uri: string;
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  }>;
}

export interface McpConfigLoadOptions {
  configPath?: string;
  oauthTokensPath?: string;
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  extraServers?: McpServerConfig[];
}
