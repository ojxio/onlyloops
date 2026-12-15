import { spawnSync } from "node:child_process";

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;

type TemplatePart = { type: "literal"; value: string } | { type: "env"; name: string };
type ConfigValueReference = { type: "command"; command: string; raw: string } | { type: "template"; parts: TemplatePart[] };

interface CommandCacheEntry {
  rawConfig: string;
  cacheScope?: string;
  value: string | undefined;
}

/**
 * Process-lifetime cache for `!command` evaluations, isolated by credential context
 * (provider scope + effective env overrides) so providers sharing a command string
 * with different `auth.json` env overrides never cross-contaminate credentials.
 */
const commandResultCache = new Map<string, CommandCacheEntry>();

function appendLiteral(parts: TemplatePart[], value: string): void {
  if (!value) return;
  const prev = parts[parts.length - 1];
  if (prev?.type === "literal") {
    prev.value += value;
    return;
  }
  parts.push({ type: "literal", value });
}

function parseTemplate(config: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let i = 0;
  while (i < config.length) {
    const dollar = config.indexOf("$", i);
    if (dollar < 0) {
      appendLiteral(parts, config.slice(i));
      break;
    }
    appendLiteral(parts, config.slice(i, dollar));
    const next = config[dollar + 1];
    if (next === "$" || next === "!") {
      appendLiteral(parts, next);
      i = dollar + 2;
      continue;
    }
    if (next === "{") {
      const close = config.indexOf("}", dollar + 2);
      if (close < 0) {
        appendLiteral(parts, "$");
        i = dollar + 1;
        continue;
      }
      const name = config.slice(dollar + 2, close);
      if (ENV_VAR_NAME_RE.test(name)) {
        parts.push({ type: "env", name });
      } else {
        appendLiteral(parts, config.slice(dollar, close + 1));
      }
      i = close + 1;
      continue;
    }
    const match = config.slice(dollar + 1).match(ENV_VAR_NAME_PREFIX_RE);
    if (match?.[0]) {
      parts.push({ type: "env", name: match[0] });
      i = dollar + 1 + match[0].length;
      continue;
    }
    appendLiteral(parts, "$");
    i = dollar + 1;
  }
  return parts;
}

function parseReference(config: string): ConfigValueReference {
  if (config.startsWith("!")) {
    return { type: "command", command: config.slice(1).trim(), raw: config };
  }
  return { type: "template", parts: parseTemplate(config) };
}

function lookupEnv(name: string, env?: NodeJS.ProcessEnv, fallbackEnv?: NodeJS.ProcessEnv): string | undefined {
  const primary = env?.[name];
  if (primary !== undefined && primary !== "") return primary;
  const secondary = fallbackEnv?.[name];
  if (secondary !== undefined && secondary !== "") return secondary;
  return undefined;
}

function canonicalizeEnvRecord(env?: Record<string, string | undefined>): Array<[string, string]> | null {
  if (!env) return null;
  const entries = Object.entries(env)
    .filter((pair): pair is [string, string] => typeof pair[1] === "string")
    .sort(([a], [b]) => a.localeCompare(b));
  return entries.length > 0 ? entries : null;
}

function buildCommandCacheKey(
  rawConfig: string,
  options: Pick<ResolveConfigValueOptions, "cacheScope" | "providerEnv" | "env"> = {},
): string {
  const scope = options.cacheScope?.trim() || "";
  const providerEnvPairs = canonicalizeEnvRecord(options.providerEnv);
  const explicitEnvPairs =
    options.env && options.env !== process.env ? canonicalizeEnvRecord(options.env) : null;
  return JSON.stringify([rawConfig, scope, providerEnvPairs, explicitEnvPairs]);
}

export function isCommandConfigValue(config: string): boolean {
  return config.startsWith("!");
}

export function getConfigValueEnvVarNames(config: string): string[] {
  const ref = parseReference(config);
  if (ref.type !== "template") return [];
  const names: string[] = [];
  for (const part of ref.parts) {
    if (part.type === "env" && !names.includes(part.name)) names.push(part.name);
  }
  return names;
}

export function clearConfigValueCache(): void {
  commandResultCache.clear();
}

export function clearConfigValueCacheEntry(
  config: string,
  options?: Pick<ResolveConfigValueOptions, "cacheScope" | "providerEnv" | "env">,
): void {
  const trimmed = config.trim();
  if (options) {
    commandResultCache.delete(buildCommandCacheKey(trimmed, options));
    return;
  }
  for (const [key, entry] of commandResultCache.entries()) {
    if (entry.rawConfig === trimmed) {
      commandResultCache.delete(key);
    }
  }
}

export function clearConfigValueCacheForScope(scope: string): void {
  const normalized = scope.trim();
  if (!normalized) return;
  const suffix = `:${normalized}`;
  for (const [key, entry] of commandResultCache.entries()) {
    if (entry.cacheScope === normalized || entry.cacheScope?.endsWith(suffix)) {
      commandResultCache.delete(key);
    }
  }
}

export function getCachedConfigValue(
  config: string,
  options: Pick<ResolveConfigValueOptions, "cacheScope" | "providerEnv" | "env"> = {},
): string | undefined {
  return commandResultCache.get(buildCommandCacheKey(config.trim(), options))?.value;
}

export function collectCachedConfigSecrets(): string[] {
  const secrets: string[] = [];
  for (const entry of commandResultCache.values()) {
    if (entry.value && entry.value.length >= 8) secrets.push(entry.value);
  }
  return secrets;
}

function executeConfigCommand(
  rawConfig: string,
  command: string,
  cacheKey: string,
  cacheScope: string | undefined,
  env?: NodeJS.ProcessEnv,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
): string | undefined {
  if (commandResultCache.has(cacheKey)) {
    return commandResultCache.get(cacheKey)?.value;
  }
  if (!command) {
    commandResultCache.set(cacheKey, { rawConfig, cacheScope, value: undefined });
    return undefined;
  }
  try {
    const shell = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
    const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
    const res = spawnSync(shell, args, {
      encoding: "utf-8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
      env: env ? { ...process.env, ...env } : process.env,
    });
    if (res.error || res.status !== 0) {
      commandResultCache.set(cacheKey, { rawConfig, cacheScope, value: undefined });
      return undefined;
    }
    const output = (res.stdout ?? "").trim();
    const resolved = output.length > 0 ? output : undefined;
    commandResultCache.set(cacheKey, { rawConfig, cacheScope, value: resolved });
    return resolved;
  } catch {
    commandResultCache.set(cacheKey, { rawConfig, cacheScope, value: undefined });
    return undefined;
  }
}

export interface ResolveConfigValueOptions {
  env?: NodeJS.ProcessEnv;
  /** Provider-scoped env overrides (from auth.json `env`), checked before process env. */
  providerEnv?: Record<string, string>;
  /** Provider/credential isolation scope for `!command` result caching. */
  cacheScope?: string;
  /** When false, `!command` values are not executed and return undefined. Defaults to true. */
  allowCommand?: boolean;
  /** Timeout in ms for `!command` execution (default: 10_000). */
  timeoutMs?: number;
}

/**
 * Resolve a Pi-compatible config value (`apiKey`, header values, etc.):
 * - `!command`: runs shell command and caches trimmed stdout per credential context
 * - `$VAR` / `${VAR}`: interpolates environment variables (`$$` -> `$`, `$!` -> `!`)
 * - literal string: returned as-is
 */
export function resolveConfigValue(
  config: string,
  options: ResolveConfigValueOptions = {},
): string | undefined {
  const trimmed = config.trim();
  if (!trimmed) return undefined;
  const ref = parseReference(trimmed);
  if (ref.type === "command") {
    if (options.allowCommand === false) return undefined;
    const mergedEnv = options.providerEnv
      ? { ...(options.env ?? process.env), ...options.providerEnv }
      : options.env;
    const cacheScope = options.cacheScope?.trim() || undefined;
    const cacheKey = buildCommandCacheKey(trimmed, options);
    return executeConfigCommand(trimmed, ref.command, cacheKey, cacheScope, mergedEnv, options.timeoutMs);
  }
  const baseEnv = options.env ?? process.env;
  let out = "";
  for (const part of ref.parts) {
    if (part.type === "literal") {
      out += part.value;
    } else {
      const val = lookupEnv(part.name, options.providerEnv, baseEnv);
      if (val === undefined) return undefined;
      out += val;
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Split header map into immediately resolved headers (`$ENV` / literal) and deferred `!command`
 * header configs so listing providers never invokes secret manager commands.
 */
export function partitionConfigHeaders(
  rawHeaders: Record<string, string> | undefined,
  options: Pick<ResolveConfigValueOptions, "env" | "providerEnv" | "cacheScope" | "allowCommand" | "timeoutMs"> = {},
): { headers?: Record<string, string>; headerConfigs?: Record<string, string> } {
  if (!rawHeaders) return {};
  const headers: Record<string, string> = {};
  const headerConfigs: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(rawHeaders)) {
    if (typeof rawVal !== "string" || !rawVal.trim()) continue;
    const val = rawVal.trim();
    if (isCommandConfigValue(val) && options.allowCommand === false) {
      headerConfigs[key] = val;
      continue;
    }
    const resolved = resolveConfigValue(val, options);
    if (resolved !== undefined) headers[key] = resolved;
  }
  return {
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    headerConfigs: Object.keys(headerConfigs).length > 0 ? headerConfigs : undefined,
  };
}
