import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openUrlInBrowser } from "./oauth-callback.js";
import type { ModelSpec, ProviderConfig } from "../../core/types.js";

// The account provider owns its sign-in flow and network protocol. Never resolve
// executable code from a model catalog or project directory.
export const AGENT_PLAN_URL = "agent-plan://local/v1";

export function isNativeAgentPlan(provider: ProviderConfig): boolean {
  return provider.id === "agent-plan" && provider.baseUrl === AGENT_PLAN_URL && provider.authMode === "oauth";
}

export interface AgentPlanLink {
  type: "agent_plan";
  digest: string;
  authorizationId?: string;
  models: ModelSpec[];
}

interface DriverModel {
  id: string;
  limit?: { context?: number; output?: number };
  capabilities?: { reasoning?: boolean; toolcall?: boolean; input?: { text?: boolean; image?: boolean } };
}
const local = { type: "api", key: "local" } as const;
interface AuthorizationFlow {
  method: string;
  url?: string;
  callback(options: { signal: AbortSignal }): Promise<{ type: string; key?: string }>;
  cancel?(): void | Promise<void>;
}

interface Driver {
  provider: {
    id: string;
    models(provider: unknown, context: { auth: typeof local; signal: AbortSignal }): Promise<Record<string, DriverModel>>;
  };
  auth: {
    methods: Array<{ type: string; authorize(options: { signal: AbortSignal }): Promise<AuthorizationFlow> }>;
    loader(getAuth: () => Promise<typeof local>): Promise<{ fetch?: typeof fetch }>;
    logout?(): Promise<void> | void;
  };
}

function limit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 100_000_000 ? value : undefined;
}

function normalizeInput(value: unknown): Array<"text" | "image"> {
  if (!Array.isArray(value)) return ["text"];
  const input: Array<"text" | "image"> = [];
  for (const item of value) {
    if ((item === "text" || item === "image") && !input.includes(item)) input.push(item);
  }
  return input.length ? input : ["text"];
}

export function normalizeAgentPlanLink(raw: Record<string, unknown>): AgentPlanLink | undefined {
  if (typeof raw.digest !== "string" || !/^[a-f0-9]{64}$/.test(raw.digest) || !Array.isArray(raw.models)) return;
  const models = new Map<string, ModelSpec>();
  for (const row of raw.models) {
    if (typeof row?.id !== "string" || !/^agent-plan\/[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,155}$/.test(row.id)) continue;
    models.set(row.id, {
      id: row.id, input: normalizeInput(row.input), reasoning: row.reasoning === true,
      contextWindow: limit(row.contextWindow), maxOutputTokens: limit(row.maxOutputTokens),
    });
    if (models.size === 128) break;
  }
  if (models.size) return {
    type: "agent_plan", digest: raw.digest, models: [...models.values()],
    authorizationId: typeof raw.authorizationId === "string" && /^[a-f0-9-]{36}$/.test(raw.authorizationId) ? raw.authorizationId : undefined,
  };
}

export function agentPlanFile(authPath: string): string {
  return path.join(path.dirname(authPath), "providers", "agent-plan", "dist", "index.js");
}

function driverDigest(file: string): string {
  try { return createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
  catch { throw new Error(`Install your trusted Agent Plan provider with its dependencies at ${file}, then run onlyloops login agent-plan.`); }
}

async function loadDriver(file: string, digest: string, signal?: AbortSignal): Promise<Driver> {
  if (driverDigest(file) !== digest) throw new Error("Agent Plan provider changed. Run onlyloops login agent-plan again.");
  try {
    const module = await import(`${pathToFileURL(file).href}?sha256=${digest}`);
    signal?.throwIfAborted();
    const driver: Driver = await module.AgentPlanPlugin(signal ? { signal } : {});
    if (driver.provider.id === "agent-plan") return driver;
  } catch { /* Do not echo account SDK errors or credentials. */ }
  throw new Error(`Cannot load the Agent Plan provider at ${file}. Check its version and dependencies.`);
}

const signInFailures = {
  load: ["provider", "Cannot load the Agent Plan provider. Check its version and dependencies."],
  provider: ["provider", "Agent Plan authorization failed before sign-in was ready. Check your local account and installed provider version."],
  browser: ["browser", "Agent Plan browser authorization failed. Retry onlyloops login agent-plan and complete sign-in in your browser."],
  account: ["account", "Agent Plan account authorization failed. Check your local login and retry onlyloops login agent-plan."],
  models: ["models", "Agent Plan model discovery failed. Check network access and account permissions."],
  empty: ["models", "No usable Agent Plan models were returned for this account."],
} as const;

type SignInStage = (typeof signInFailures)[keyof typeof signInFailures][0];

const networkErrorCodes = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT",
  "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET",
]);

const providerDiagnosticHints: Record<string, string> = {
  seat_not_found: "No Agent Plan seat found for this account; activate access and retry",
  auth_rejected: "Access was rejected; check account permissions and retry",
  rate_limited: "Rate limited; wait a moment and retry",
  session_missing: "No active local session found",
  invalid_challenge: "Invalid sign-in challenge returned by the service",
  network_error: "Could not reach the service; check network or VPN access",
};

function readCode(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

// Inspect only strictly allowlisted structured fields; never echo provider messages or tokens.
function describeSafeProviderFailure(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const raw = error as { status?: unknown; code?: unknown; cause?: unknown };
  const code = readCode(raw);
  const causeCode = readCode(raw.cause);
  const status = typeof raw.status === "number" && Number.isInteger(raw.status) && raw.status >= 400 && raw.status <= 599
    ? raw.status
    : undefined;
  let hint: string | undefined;
  if (code && Object.hasOwn(providerDiagnosticHints, code)) {
    hint = providerDiagnosticHints[code];
  } else if ((code && networkErrorCodes.has(code)) || (causeCode && networkErrorCodes.has(causeCode))) {
    hint = providerDiagnosticHints.network_error;
  } else if (status === 401 || status === 403) {
    hint = providerDiagnosticHints.auth_rejected;
  } else if (status === 429) {
    hint = providerDiagnosticHints.rate_limited;
  } else if (status !== undefined && status >= 500) {
    hint = "Service returned an error; retry shortly";
  }
  const parts = [hint, status !== undefined ? `HTTP ${status}` : undefined].filter(Boolean);
  return parts.length ? parts.join("; ") : undefined;
}

export function formatBrowserSignInPrompt(url: string, opened: boolean, noBrowser: boolean, remainingSeconds: number): string {
  const windowHint = remainingSeconds > 0
    ? ` (expires in ~${Math.ceil(remainingSeconds / 60)} min; Ctrl+C to cancel)`
    : " (Ctrl+C to cancel)";
  if (noBrowser) {
    return `Open this link in your browser to sign in to Agent Plan${windowHint}:\n${url}\nWaiting for confirmation...`;
  }
  if (opened) {
    return `Opened your browser to sign in to Agent Plan${windowHint}.\nIf it did not open, copy this link:\n${url}\nWaiting for confirmation...`;
  }
  return `Could not open a browser automatically. Open this link manually to sign in to Agent Plan${windowHint}:\n${url}\nWaiting for confirmation...`;
}

export class AgentPlanSignInFailure extends Error {
  readonly stage: SignInStage;
  readonly detail?: string;

  constructor(reason: keyof typeof signInFailures, cause?: unknown) {
    const [stage, message] = signInFailures[reason];
    const detail = describeSafeProviderFailure(cause);
    super(detail ? `${message} (${detail})` : message);
    this.stage = stage;
    this.detail = detail;
  }
}

export class AgentPlanTimeout extends Error {}
export class UnsupportedSignIn extends Error {}

export interface SignInOptions {
  onReady?: (url: string, browserOpened: boolean, remainingSeconds: number) => void;
  noBrowser?: boolean;
  signal?: AbortSignal;
}

// A provider may ignore cancellation or return a flow after the terminal has closed.
// Never wait for provider cleanup on the path that releases the terminal.
function cancelFlow(flow: AuthorizationFlow) {
  void Promise.resolve().then(() => flow.cancel?.()).catch(() => {});
}

export async function authorizeAgentPlan(file: string, options: SignInOptions = {}): Promise<AgentPlanLink> {
  // AbortSignal.timeout alone does not keep Node alive with closed stdin.
  const budgetMs = 300_000;
  const deadline = performance.now() + budgetMs;
  const timeout = AbortSignal.timeout(budgetMs);
  const keepAlive = options.onReady ? setInterval(() => {}, budgetMs) : undefined;
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let abort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    signal.throwIfAborted();
    return await Promise.race([stopped, linkAccount(file, signal, options, deadline)]);
  } catch (error) {
    if (options.signal?.aborted) throw new Error("Agent Plan sign-in cancelled.");
    if (timeout.aborted) throw new AgentPlanTimeout("Agent Plan sign-in timed out. Retry onlyloops login agent-plan.");
    throw error;
  } finally {
    clearInterval(keepAlive);
    if (abort) signal.removeEventListener("abort", abort);
  }
}

async function linkAccount(file: string, signal: AbortSignal, options: SignInOptions, deadline: number): Promise<AgentPlanLink> {
  const digest = driverDigest(file);
  const driver = await loadDriver(file, digest, signal).catch(error => {
    throw new AgentPlanSignInFailure("load", error);
  });
  signal.throwIfAborted();
  const method = driver.auth.methods.find(item => item.type === "oauth");
  if (!method) throw new UnsupportedSignIn("Agent Plan provider does not support local sign-in.");
  let flow: AuthorizationFlow | undefined;
  let stage: SignInStage = "provider";
  const cancel = () => {
    if (flow) cancelFlow(flow);
    flow = undefined;
  };
  try {
    flow = await method.authorize({ signal });
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    if (flow.method !== "auto") throw new UnsupportedSignIn("Agent Plan provider does not support browser sign-in.");
    stage = flow.url ? "browser" : "account";
    if (flow.url) {
      const url = new URL(flow.url);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error();
      // The shared Windows launcher uses cmd. Keep shell metacharacters out of its arguments.
      const manual = process.platform === "win32" && /[&|<>^%!()]/.test(url.href);
      const opened = !options.noBrowser && !manual && await openUrlInBrowser(url.href);
      signal.throwIfAborted();
      const remainingSeconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
      if (options.onReady) options.onReady(url.href, opened, remainingSeconds);
      else console.log(formatBrowserSignInPrompt(url.href, opened, !!options.noBrowser, remainingSeconds));
    }
    const result = await flow.callback({ signal });
    signal.throwIfAborted();
    if (result.type !== "success" || result.key !== local.key) throw new Error();
  } catch (error) {
    cancel();
    if (error instanceof UnsupportedSignIn) throw error;
    throw new AgentPlanSignInFailure(stage, error);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
  let catalog;
  try {
    catalog = await driver.provider.models({}, { auth: local, signal });
  } catch (error) {
    throw new AgentPlanSignInFailure("models", error);
  }
  signal.throwIfAborted();
  const models = Object.values(catalog).filter(row => row?.capabilities?.toolcall !== false).map(row => {
    const input: Array<"text" | "image"> = [];
    if (row?.capabilities?.input?.text !== false) input.push("text");
    if (row?.capabilities?.input?.image === true) input.push("image");
    return {
      id: typeof row?.id === "string" ? `agent-plan/${row.id}` : undefined,
      input: input.length ? input : ["text"],
      contextWindow: row?.limit?.context, maxOutputTokens: row?.limit?.output, reasoning: row?.capabilities?.reasoning,
    };
  });
  const link = normalizeAgentPlanLink({ digest, models, authorizationId: randomUUID() });
  if (!link) throw new AgentPlanSignInFailure("empty");
  return link;
}

export async function logoutAgentPlanProvider(
  authPath: string,
  link: AgentPlanLink,
  timeoutMs = 3_000,
): Promise<"cleared" | "unsupported" | "failed"> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("timeout");
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  const work = (async (): Promise<"cleared" | "unsupported" | "failed"> => {
    let driver: Driver;
    try {
      driver = await loadDriver(agentPlanFile(authPath), link.digest, controller.signal);
    } catch {
      return "failed";
    }
    const logout = driver.auth.logout;
    if (typeof logout !== "function") return "unsupported";
    try {
      await logout.call(driver.auth);
      return "cleared";
    } catch {
      return "failed";
    }
  })();
  work.catch(() => {});
  try {
    return await Promise.race([work, expired]);
  } catch {
    return "failed";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function agentPlanFetch(authPath: string, link: AgentPlanLink): Promise<typeof fetch> {
  const driver = await loadDriver(agentPlanFile(authPath), link.digest);
  const client = await driver.auth.loader(async () => local).catch(() => undefined);
  if (!client?.fetch) throw new Error("Agent Plan sign-in unavailable. Run onlyloops login agent-plan.");
  const send = client.fetch.bind(client);
  return async (url, init) => {
    try { return await send(url, init); }
    catch {
      init?.signal?.throwIfAborted();
      throw new Error("Agent Plan request failed. Check your account and network access.");
    }
  };
}
