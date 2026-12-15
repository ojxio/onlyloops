import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ModelSpec, ProviderConfig } from "../../core/types.js";

// The account provider owns its sign-in flow and network protocol. Never resolve
// executable code from a model catalog, project directory or registry name.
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
  capabilities?: { reasoning?: boolean; toolcall?: boolean };
}
const local = { type: "api", key: "local" } as const;
interface Driver {
  provider: {
    id: string;
    models(provider: unknown, context: { auth: typeof local }): Promise<Record<string, DriverModel>>;
  };
  auth: {
    methods: Array<{ type: string; authorize(): Promise<{ method: string; callback(): Promise<{ type: string; key?: string }> }> }>;
    loader(getAuth: () => Promise<typeof local>): Promise<{ fetch?: typeof fetch }>;
  };
}

function limit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 100_000_000 ? value : undefined;
}

export function normalizeAgentPlanLink(raw: Record<string, unknown>): AgentPlanLink | undefined {
  if (typeof raw.digest !== "string" || !/^[a-f0-9]{64}$/.test(raw.digest) || !Array.isArray(raw.models)) return;
  const models = new Map<string, ModelSpec>();
  for (const row of raw.models) {
    if (typeof row?.id !== "string" || !/^agent-plan\/[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,155}$/.test(row.id)) continue;
    models.set(row.id, {
      id: row.id, input: ["text"], reasoning: row.reasoning === true,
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

async function loadDriver(file: string, digest: string): Promise<Driver> {
  if (driverDigest(file) !== digest) throw new Error("Agent Plan provider changed. Run onlyloops login agent-plan again.");
  try {
    const module = await import(`${pathToFileURL(file).href}?sha256=${digest}`);
    const driver: Driver = await module.AgentPlanPlugin({});
    if (driver.provider.id === "agent-plan") return driver;
  } catch { /* Do not echo account SDK errors or credentials. */ }
  throw new Error(`Cannot load the Agent Plan provider at ${file}. Check its version and dependencies.`);
}

export async function authorizeAgentPlan(file: string): Promise<AgentPlanLink> {
  const digest = driverDigest(file);
  const driver = await loadDriver(file, digest);
  const method = driver.auth.methods.find(item => item.type === "oauth");
  if (!method) throw new Error("Agent Plan provider does not support local sign-in.");
  try {
    const flow = await method.authorize();
    const result = flow.method === "auto" && await flow.callback();
    if (!result || result.type !== "success" || result.key !== local.key) throw new Error();
  } catch {
    throw new Error("Agent Plan authorization failed. Sign in with your account CLI and retry onlyloops login agent-plan.");
  }
  const catalog = await driver.provider.models({}, { auth: local }).catch(() => {
    throw new Error("Agent Plan model discovery failed. Check network access and account permissions.");
  });
  const models = Object.values(catalog).filter(row => row?.capabilities?.toolcall !== false).map(row => ({
    id: typeof row?.id === "string" ? `agent-plan/${row.id}` : undefined,
    contextWindow: row?.limit?.context, maxOutputTokens: row?.limit?.output, reasoning: row?.capabilities?.reasoning,
  }));
  const link = normalizeAgentPlanLink({ digest, models, authorizationId: randomUUID() });
  if (!link) throw new Error("No usable Agent Plan models were returned for this account.");
  return link;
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
