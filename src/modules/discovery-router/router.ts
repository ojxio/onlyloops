import { isNativeAgentPlan } from "./agent-plan.js";
import type { ProviderConfig, RouteTarget } from "../../core/types.js";
import { canonicalizeProviderId } from "./builtin-providers.js";

export interface VirtualModelDefinition {
  id: string;
  name: string;
  description?: string;
  route: (ctx: {
    turn: number;
    sessionId: string;
    previous?: RouteTarget;
    failedProviderIds: Set<string>;
    availableProviders: ProviderConfig[];
    promptPreview: string;
  }) => RouteTarget | undefined;
}

export class ProviderRouter {
  private providers: ProviderConfig[];
  private readonly cooldownMs: number;
  private readonly cooldownUntil = new Map<string, number>();
  private readonly stickyBySession = new Map<string, RouteTarget>();
  private readonly virtualModels = new Map<string, VirtualModelDefinition>();

  constructor(options: {
    providers: ProviderConfig[];
    cooldownMs?: number;
    virtualModels?: VirtualModelDefinition[];
  }) {
    this.providers = [...options.providers].sort((a, b) => b.priority - a.priority);
    this.cooldownMs = options.cooldownMs ?? 60_000;

    this.registerVirtualModel({
      id: "auto",
      name: "Auto (Sticky Frontier Failover)",
      description: "Pins a session to its healthy provider for prompt-cache affinity; auto-fails over on 429/5xx.",
      route: ({ previous, failedProviderIds, availableProviders }) => {
        if (
          previous &&
          !failedProviderIds.has(previous.provider.id) &&
          availableProviders.some((p) => p.id === previous.provider.id)
        ) {
          return previous;
        }
        const next = availableProviders.find(
          (p) => !failedProviderIds.has(p.id) && (p.apiKey || p.authMode === "none" || isNativeAgentPlan(p)),
        );
        if (!next) return undefined;
        return { provider: next, model: next.defaultModel ?? next.models[0]?.id ?? "gpt-5" };
      },
    });

    for (const vm of options.virtualModels ?? []) this.registerVirtualModel(vm);
  }

  registerVirtualModel(def: VirtualModelDefinition): void {
    this.virtualModels.set(def.id, def);
  }

  listVirtualModels(): VirtualModelDefinition[] {
    return [...this.virtualModels.values()];
  }

  listProviders(): ProviderConfig[] {
    return [...this.providers];
  }

  setProviders(providers: ProviderConfig[]): void {
    this.providers = [...providers].sort((a, b) => b.priority - a.priority);
    for (const [sid, target] of this.stickyBySession.entries()) {
      const updated = this.providers.find((p) => p.id === target.provider.id);
      if (!updated || isNativeAgentPlan(updated) !== isNativeAgentPlan(target.provider) ||
          (updated.id === "agent-plan" && !updated.models.some(model => model.id === target.model))) {
        this.stickyBySession.delete(sid);
      } else {
        this.stickyBySession.set(sid, { ...target, provider: updated });
      }
    }
  }

  markCooldown(providerId: string, durationMs = this.cooldownMs): void {
    this.cooldownUntil.set(providerId, Date.now() + durationMs);
  }

  isCoolingDown(providerId: string, now = Date.now()): boolean {
    const until = this.cooldownUntil.get(providerId);
    if (!until) return false;
    if (now >= until) {
      this.cooldownUntil.delete(providerId);
      return false;
    }
    return true;
  }

  resolve(params: {
    sessionId: string;
    requestedModel?: string;
    requestedProviderId?: string;
    turn: number;
    promptPreview: string;
    failedProviderIds?: Set<string>;
  }): RouteTarget {
    const now = Date.now();
    const failed = params.failedProviderIds ?? new Set<string>();
    const healthy = this.providers.filter((p) => !this.isCoolingDown(p.id, now) && !failed.has(p.id));
    const pool = healthy.length > 0 ? healthy : this.providers.filter((p) => !failed.has(p.id));

    if (pool.length === 0) {
      throw new Error("No available LLM providers. Run `onlyloops providers` to inspect discovered credentials.");
    }

    const reqModel = params.requestedModel?.trim();
    const reqProvider = params.requestedProviderId?.trim();

    if (!reqProvider && (!reqModel || this.virtualModels.has(reqModel))) {
      const vm = this.virtualModels.get(reqModel || "auto")!;
      const routed = vm.route({
        turn: params.turn,
        sessionId: params.sessionId,
        previous: this.stickyBySession.get(params.sessionId),
        failedProviderIds: failed,
        availableProviders: pool,
        promptPreview: params.promptPreview,
      });
      if (routed) {
        this.stickyBySession.set(params.sessionId, routed);
        return routed;
      }
    }

    if (reqProvider) {
      const canonicalReq = canonicalizeProviderId(reqProvider);
      const provider =
        pool.find((p) => p.id === reqProvider) ??
        pool.find((p) => p.id === canonicalReq) ??
        this.providers.find((p) => p.id === reqProvider) ??
        this.providers.find((p) => p.id === canonicalReq);
      if (!provider) {
        if (LEGACY_SOURCE_PREFIX_RE.test(reqProvider)) {
          const unprefixed = reqProvider.slice(reqProvider.indexOf(":") + 1);
          throw new Error(
            `Requested provider "${reqProvider}" not found (legacy source prefixes were removed; use unprefixed provider ID "${unprefixed}").`,
          );
        }
        throw new Error(`Requested provider "${reqProvider}" not found.`);
      }
      const target: RouteTarget = {
        provider,
        model: reqModel || provider.defaultModel || provider.models[0]?.id || "gpt-5",
      };
      this.stickyBySession.set(params.sessionId, target);
      return target;
    }

    // Pi-style "provider/model" shorthand when prefix matches a known provider ID and full string is not a literal model ID.
    if (!reqProvider && reqModel && reqModel.includes("/")) {
      const hasLiteralModel =
        pool.some((p) => p.models.some((m) => m.id === reqModel)) ||
        this.providers.some((p) => p.models.some((m) => m.id === reqModel));
      if (!hasLiteralModel) {
        const slashIdx = reqModel.indexOf("/");
        const prefix = reqModel.slice(0, slashIdx);
        const subModel = reqModel.slice(slashIdx + 1);
        const canonicalPrefix = canonicalizeProviderId(prefix);
        const matchedProvider =
          subModel
            ? pool.find((p) => p.id === prefix) ?? pool.find((p) => p.id === canonicalPrefix)
            : undefined;
        if (matchedProvider) {
          const target: RouteTarget = { provider: matchedProvider, model: subModel };
          this.stickyBySession.set(params.sessionId, target);
          return target;
        }
        if (subModel && LEGACY_SOURCE_PREFIX_RE.test(prefix)) {
          const unprefixed = prefix.slice(prefix.indexOf(":") + 1);
          throw new Error(
            `Requested provider "${prefix}" in model "${reqModel}" not found (legacy source prefixes were removed; use "${unprefixed}/${subModel}" or --provider ${unprefixed} -m ${subModel}).`,
          );
        }
      }
    }

    if (reqModel) {
      const expectedApis = inferExpectedApis(reqModel);
      const isCompatible = (p: ProviderConfig) => !expectedApis || expectedApis.includes(p.api);
      const sticky = this.stickyBySession.get(params.sessionId);
      const exactMatch =
        pool.find((p) => hasUsableAuth(p) && p.models.some((m) => m.id === reqModel)) ??
        pool.find((p) => p.models.some((m) => m.id === reqModel));
      if (
        sticky &&
        !failed.has(sticky.provider.id) &&
        !this.isCoolingDown(sticky.provider.id, now) &&
        (sticky.provider.models.some((m) => m.id === reqModel) || (!exactMatch && isCompatible(sticky.provider)))
      ) {
        const target: RouteTarget = { provider: sticky.provider, model: reqModel };
        this.stickyBySession.set(params.sessionId, target);
        return target;
      }
      const chosen = exactMatch ?? pickProviderForModel(pool, reqModel, expectedApis) ?? pool[0]!;
      const target: RouteTarget = { provider: chosen, model: reqModel };
      this.stickyBySession.set(params.sessionId, target);
      return target;
    }

    const top = pool[0]!;
    const target: RouteTarget = { provider: top, model: top.defaultModel || top.models[0]?.id || "gpt-5" };
    this.stickyBySession.set(params.sessionId, target);
    return target;
  }
}

const LEGACY_SOURCE_PREFIX_RE = /^(?:codex|pi|env|freehand|claude):.+$/i;

function inferExpectedApis(model: string): Array<ProviderConfig["api"]> | undefined {
  if (/claude/i.test(model)) return ["anthropic-messages"];
  if (/(?:^|\/)gemini/i.test(model)) return ["google-gemini", "openai-responses", "openai-chat"];
  if (/(?:^|\/)(?:gpt-|o[134](?:-|$)|codex)/i.test(model)) return ["openai-responses", "openai-chat"];
  return undefined;
}

function hasUsableAuth(p: ProviderConfig): boolean {
  return Boolean(
    isNativeAgentPlan(p) || p.oauth?.codexLoginFile || (p.apiKey && p.apiKey.length > 0) ||
      (p.apiKeyConfig && p.apiKeyConfig.length > 0) ||
      p.authMode === "none" ||
      (p.headers && Object.entries(p.headers).some(([k, v]) => /auth|api-?key|token/i.test(k) && v.trim().length > 0)) ||
      (p.headerConfigs && Object.entries(p.headerConfigs).some(([k, v]) => /auth|api-?key|token/i.test(k) && v.trim().length > 0)),
  );
}

function pickProviderForModel(
  pool: ProviderConfig[],
  reqModel: string,
  expectedApis?: Array<ProviderConfig["api"]>,
): ProviderConfig | undefined {
  const exact = pool.find((p) => hasUsableAuth(p) && p.models.some((m) => m.id === reqModel))
    ?? pool.find((p) => p.models.some((m) => m.id === reqModel));
  if (exact) return exact;

  const compatible = expectedApis
    ? pool.filter((p) => expectedApis.includes(p.api))
    : pool;
  const candidates = compatible.length > 0 ? compatible : pool;
  return candidates.find(hasUsableAuth) ?? candidates[0];
}
