import { isDeepStrictEqual } from "node:util";
import { isNativeAgentPlan, agentPlanFetch } from "../modules/discovery-router/agent-plan.js";
import { CODEX_URL, readCodexLogin } from "../modules/discovery-router/codex-login.js";
import type {
  BashToolCall,
  ModelTransport,
  ModelTurnRequest,
  ModelTurnResponse,
  ProviderConfig,
  ReasoningTranscriptItem,
  UsageMetrics,
} from "../core/types.js";
import {
  ProviderRequestError,
  buildRequestHeaders,
  extractReasoningItem,
  hasUsableBashJson,
  parseAnthropicObject,
  parseBashToolCall,
  parseOpenAIChatObject,
  parseOpenAIResponsesObject,
  serializeResponsesMessageContent,
  transcriptToAnthropicMessages,
  transcriptToChatMessages,
  userAgent,
} from "./wire-format.js";

import { fetchChecked, fetchWithRetries, StreamFailure } from "./http-retry.js";
import { completeGemini } from "./gemini.js";
import { ProviderOAuthManager, resolveDefaultOAuthTokenStorePath } from "./oauth-refresh.js";
import { readAuthStoreFile, resolveAuthStorePath } from "../modules/discovery-router/auth-storage.js";
import { resolveConfigValue } from "../modules/discovery-router/resolve-config-value.js";

export { ProviderRequestError, ProviderOAuthManager, resolveDefaultOAuthTokenStorePath };

export interface HttpModelTransportOptions {
  /** Number of bounded same-provider retries on transient HTTP, network and Responses stream errors (default: 2). */
  maxRetries?: number;
  /** Base backoff delay in ms for same-provider retries (default: 500). */
  retryBaseDelayMs?: number;
  /** Optional OAuth token refresh manager for proactive & 401-triggered provider token refresh. */
  oauthManager?: ProviderOAuthManager;
  /** Override onlyloops-owned OAuth token store path (defaults to `$ONLYLOOPS_HOME/oauth-tokens.json`; pass `null` to disable disk persistence). */
  oauthTokenStorePath?: string | null;
  /** Optional Pi-aligned auth.json path for persisting refreshed native onlyloops OAuth tokens (null disables). */
  authStorePath?: string | null;
}

export class HttpModelTransport implements ModelTransport {
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly authStorePath?: string;
  private readonly oauthManager: ProviderOAuthManager;

  constructor(options: HttpModelTransportOptions = {}) {
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.retryBaseDelayMs = Math.max(10, options.retryBaseDelayMs ?? 500);
    const tokenStorePath =
      options.oauthTokenStorePath === null
        ? undefined
        : options.oauthTokenStorePath ?? resolveDefaultOAuthTokenStorePath();
    const authStorePath =
      options.authStorePath === null
        ? undefined
        : options.authStorePath ?? resolveAuthStorePath();
    this.authStorePath = authStorePath;
    this.oauthManager = options.oauthManager ?? new ProviderOAuthManager({ tokenStorePath, authStorePath });
  }

  private materializeRequestConfig(
    provider: ProviderConfig,
    request: ModelTurnRequest,
  ): { provider: ProviderConfig; request: ModelTurnRequest } {
    const matchedModel = provider.models.find((m) => m.id === request.model);
    let apiKey = provider.apiKey;
    if (!apiKey && provider.apiKeyConfig) {
      const resolved = resolveConfigValue(provider.apiKeyConfig, { providerEnv: provider.authEnv, cacheScope: provider.authProviderId ?? provider.id });
      if (!resolved) {
        throw new ProviderRequestError(
          `Stored API key command for provider "${provider.id}" did not resolve`,
          { retryable: false, providerId: provider.id },
        );
      }
      apiKey = resolved;
    }

    const mergedHeaders: Record<string, string> = { ...(provider.headers ?? {}) };
    if (provider.headerConfigs) {
      for (const [k, raw] of Object.entries(provider.headerConfigs)) {
        const resolved = resolveConfigValue(raw, { providerEnv: provider.authEnv, cacheScope: provider.authProviderId ?? provider.id });
        if (resolved) mergedHeaders[k] = resolved;
      }
    }
    if (matchedModel?.headers) {
      Object.assign(mergedHeaders, matchedModel.headers);
    }
    if (matchedModel?.headerConfigs) {
      for (const [k, raw] of Object.entries(matchedModel.headerConfigs)) {
        const resolved = resolveConfigValue(raw, { providerEnv: provider.authEnv, cacheScope: provider.authProviderId ?? provider.id });
        if (resolved) mergedHeaders[k] = resolved;
      }
    }

    const effectiveProvider: ProviderConfig = {
      ...provider,
      api: matchedModel?.api ?? provider.api,
      baseUrl: matchedModel?.baseUrl ?? provider.baseUrl,
      apiKey,
      headers: Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined,
    };

    let effectiveRequest = request;
    if (request.reasoningEffort && matchedModel?.thinkingLevelMap && request.reasoningEffort in matchedModel.thinkingLevelMap) {
      const mapped = matchedModel.thinkingLevelMap[request.reasoningEffort];
      if (mapped === null) {
        effectiveRequest = { ...request, reasoningEffort: "off" };
      } else if (typeof mapped === "string" && ["off", "minimal", "low", "medium", "high", "xhigh"].includes(mapped)) {
        effectiveRequest = { ...request, reasoningEffort: mapped as ModelTurnRequest["reasoningEffort"] };
      }
    }
    return { provider: effectiveProvider, request: effectiveRequest };
  }

  async complete(
    provider: ProviderConfig,
    request: ModelTurnRequest,
  ): Promise<ModelTurnResponse> {
    if (isNativeAgentPlan(provider)) {
      const authPath = this.authStorePath;
      const link = authPath && readAuthStoreFile(authPath)[provider.id];
      if (!authPath || !link || link.type !== "agent_plan") {
        throw new Error("Agent Plan authorization changed. Run onlyloops login agent-plan.");
      }
      const model = request.model.replace(/^agent-plan\//, "");
      if (!link.models.some(item => item.id === `agent-plan/${model}`)) {
        throw new Error("Unknown Agent Plan model. Run onlyloops login agent-plan to refresh the model list.");
      }
      request.signal?.throwIfAborted();
      const send = await agentPlanFetch(authPath, link);
      return this.completeOpenAIChat(provider, request, (url, init) => {
        // A logout or relink can complete during driver loading or retry backoff.
        if (!isDeepStrictEqual(readAuthStoreFile(authPath)[provider.id], link)) {
          throw new ProviderRequestError("Agent Plan authorization changed. Run onlyloops login agent-plan.", {
            providerId: provider.id, retryable: false,
          });
        }
        return send(url, init);
      }, model);
    }
    if (provider.oauth?.codexLoginFile) {
      const target = this.materializeRequestConfig(provider, request);
      if (provider.id !== "openai-codex" || target.provider.api !== "openai-responses" || target.provider.baseUrl !== CODEX_URL) {
        throw new Error("A linked Codex login requires the official Codex Responses endpoint.");
      }
      const binding = this.authStorePath && readAuthStoreFile(this.authStorePath)[provider.authProviderId ?? provider.id];
      if (!binding || binding.type !== "codex_cli" || binding.file !== provider.oauth.codexLoginFile || binding.accountId !== provider.oauth.accountId) {
        throw new Error("Codex authorization changed. Reload providers or run onlyloops init again.");
      }
      const login = readCodexLogin(binding.file);
      if (!login || login.accountId !== provider.oauth.accountId) {
        throw new Error("Codex login expired, missing or changed. Sign in with Codex and run onlyloops init again.");
      }
      return this.dispatchComplete({ ...target.provider, apiKey: login.access, headers: undefined }, target.request);
    }
    const oauthResolved = await this.oauthManager.resolveProvider(provider, request.signal);
    const materialized = this.materializeRequestConfig(oauthResolved, request);
    try {
      return await this.dispatchComplete(materialized.provider, materialized.request);
    } catch (err) {
      if (
        err instanceof ProviderRequestError &&
        err.status === 401 &&
        this.oauthManager.canRefresh(oauthResolved)
      ) {
        const refreshed = await this.oauthManager.refreshAfterUnauthorized(
          oauthResolved,
          oauthResolved.apiKey,
          request.signal,
        );
        if (refreshed) {
          const refreshedMaterialized = this.materializeRequestConfig(refreshed, request);
          return this.dispatchComplete(refreshedMaterialized.provider, refreshedMaterialized.request);
        }
      }
      throw err;
    }
  }

  private dispatchComplete(
    provider: ProviderConfig,
    request: ModelTurnRequest,
  ): Promise<ModelTurnResponse> {
    switch (provider.api) {
      case "openai-responses":
        return this.completeOpenAIResponses(provider, request);
      case "openai-chat":
        return this.completeOpenAIChat(provider, request);
      case "anthropic-messages":
        return this.completeAnthropicMessages(provider, request);
      case "google-gemini":
        return completeGemini(
          provider,
          request,
          (url, init, providerId) => fetchChecked(url, init, providerId, this.maxRetries, this.retryBaseDelayMs),
          iterateSse,
        );
    }
  }

  private async completeOpenAIResponses(
    provider: ProviderConfig,
    request: ModelTurnRequest,
  ): Promise<ModelTurnResponse> {
    const url = joinEndpoint(provider.baseUrl, "/responses");
    const input: Array<Record<string, unknown>> = [];
    for (const item of request.items) {
      if (item.type === "message") {
        input.push({ type: "message", role: item.role, content: serializeResponsesMessageContent(item.role, item.content) });
      } else if (item.type === "function_call") {
        input.push({ type: "function_call", call_id: item.call_id, name: item.name, arguments: item.arguments });
      } else if (item.type === "function_call_output") {
        input.push({ type: "function_call_output", call_id: item.call_id, output: item.output });
      } else if (item.type === "reasoning") {
        // With store=false, Responses API verifies reasoning items via encrypted_content and
        // pooled upstreams reject replayed item IDs minted on another connection.
        if (typeof item.encrypted_content !== "string" || !item.encrypted_content) continue;
        const summary = Array.isArray(item.summary)
          ? item.summary
          : typeof item.summary === "string" && item.summary
            ? [{ type: "summary_text", text: item.summary }]
            : [];
        const out: Record<string, unknown> = {
          type: "reasoning",
          summary,
          encrypted_content: item.encrypted_content,
        };
        if (Array.isArray(item.content)) out.content = item.content;
        input.push(out);
      }
    }

    const body: Record<string, unknown> = {
      model: request.model,
      instructions: request.systemPrompt,
      input,
      tools: request.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
      stream: true,
      store: false,
      include: ["reasoning.encrypted_content"],
    };
    const codex = provider.id === "openai-codex" && provider.baseUrl === CODEX_URL;
    if (!codex && request.maxOutputTokens) body.max_output_tokens = request.maxOutputTokens;
    if (request.reasoningEffort && request.reasoningEffort !== "off") body.reasoning = { effort: request.reasoningEffort };
    if (request.promptCacheKey) body.prompt_cache_key = request.promptCacheKey;

    const headers = buildRequestHeaders(
      { "content-type": "application/json", "user-agent": userAgent },
      provider.headers,
      {
        ...(codex && provider.oauth?.accountId ? { "chatgpt-account-id": provider.oauth.accountId } : {}),
        ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
      },
    );

    const init: RequestInit = {
      method: "POST", ...(codex ? { redirect: "error" } : {}), headers, body: JSON.stringify(body), signal: request.signal,
    };
    // Live deltas cannot be retracted. After partial output, publish only the successful
    // replacement, skipping any prefix the consumer already saw.
    const shown = { text: "", reasoning: "" };
    return fetchWithRetries(url, init, provider.id, this.maxRetries, this.retryBaseDelayMs, async res => {
      const recovering = Boolean(shown.text || shown.reasoning);
      const result = await this.readResponses(res, provider, request, recovering ? undefined : shown);
      if (recovering) {
        publishReplacement(shown.reasoning, result.reasoning ?? "", request.onReasoningDelta);
        publishReplacement(shown.text, result.text, request.onTextDelta);
      }
      return result;
    });
  }

  private async readResponses(
    res: Response, provider: ProviderConfig, request: ModelTurnRequest, live?: { text: string; reasoning: string },
  ): Promise<ModelTurnResponse> {
    if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      return parseOpenAIResponsesObject((await res.json()) as Record<string, unknown>, provider.id, request.model);
    }

    let text = "";
    let reasoning = "";
    const reasoningByItemKey = new Map<string, ReasoningTranscriptItem>();
    let completedReasoningItems: ReasoningTranscriptItem[] | undefined;
    let hitMaxTokens = false;
    const toolCallsByItemId = new Map<string, { callId: string; name: string; args: string }>();
    const usage: UsageMetrics = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };

    let terminal = false;
    if (!res.body) throw new StreamFailure("Responses stream has no body", { retryable: true, providerId: provider.id });
    for await (const ev of iterateSse(res.body, provider.id)) {
      const failureEvent = ev.event === "error" || ev.event === "response.failed";
      if (!failureEvent && ev.data === "[DONE]") break;
      let data: unknown;
      try { data = JSON.parse(ev.data); } catch { data = ev.data; }
      if (!data || typeof data !== "object") {
        if (failureEvent) throw responsesFailure(ev.data, provider.id);
        continue;
      }
      const payload = data as Record<string, unknown>;
      const type = String(payload.type ?? ev.event ?? "");
      const response = payload.response as Record<string, unknown> | undefined;
      if (failureEvent || type === "error" || type === "response.failed" || response?.status === "failed") {
        throw responsesFailure(response?.error ?? payload.error ?? payload, provider.id);
      }
      if (type === "response.output_text.delta" && typeof payload.delta === "string") {
        text += payload.delta;
        if (live && request.onTextDelta) {
          live.text = text;
          request.onTextDelta(payload.delta);
        }
      } else if ((type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") && typeof payload.delta === "string") {
        reasoning += payload.delta;
        if (live && request.onReasoningDelta) {
          live.reasoning = reasoning;
          request.onReasoningDelta(payload.delta);
        }
      } else if (type === "response.output_item.added") {
        const item = payload.item as Record<string, unknown> | undefined;
        if (item?.type === "function_call") {
          const itemId = String(item.id ?? item.call_id ?? `call_${toolCallsByItemId.size + 1}`);
          toolCallsByItemId.set(itemId, {
            callId: String(item.call_id ?? itemId),
            name: String(item.name ?? "bash"),
            args: typeof item.arguments === "string" ? item.arguments : "",
          });
        }
      } else if (type === "response.function_call_arguments.delta" && typeof payload.delta === "string") {
        const existing = toolCallsByItemId.get(String(payload.item_id ?? ""));
        if (existing) existing.args += payload.delta;
      } else if (type === "response.output_item.done") {
        const item = payload.item as Record<string, unknown> | undefined;
        if (item?.type === "function_call") {
          const itemId = String(item.id ?? item.call_id ?? "");
          toolCallsByItemId.set(itemId, {
            callId: String(item.call_id ?? itemId),
            name: String(item.name ?? "bash"),
            args: typeof item.arguments === "string" ? item.arguments : "",
          });
        } else if (item?.type === "reasoning") {
          const ri = extractReasoningItem(item);
          if (ri) {
            const key = typeof item.id === "string" && item.id ? item.id : `r_${reasoningByItemKey.size + 1}`;
            reasoningByItemKey.set(key, ri);
          }
        }
      } else if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
        const rawResp = response ?? payload;
        if (rawResp.status !== undefined && rawResp.status !== "completed" && rawResp.status !== "incomplete") {
          throw new ProviderRequestError(`Unexpected Responses terminal status: ${rawResp.status}`, { retryable: false, providerId: provider.id });
        }
        const resp = type === "response.incomplete" && rawResp.status === undefined ? { ...rawResp, status: "incomplete" } : rawResp;
        const parsed = parseOpenAIResponsesObject(resp, provider.id, request.model);
        if (parsed.stopReason === "max_tokens") hitMaxTokens = true;
        if (!text && parsed.text) text = parsed.text;
        if (parsed.reasoningItems && parsed.reasoningItems.length > 0) {
          completedReasoningItems = parsed.reasoningItems;
        }
        if (toolCallsByItemId.size === 0 && parsed.toolCalls.length > 0) {
          for (const tc of parsed.toolCalls) {
            toolCallsByItemId.set(tc.id, { callId: tc.id, name: tc.name, args: tc.rawArguments ?? JSON.stringify(tc.arguments) });
          }
        }
        if (resp.usage && typeof resp.usage === "object") {
          Object.assign(usage, parsed.usage);
        }
        terminal = true;
        break;
      }
    }
    if (!terminal) {
      throw new StreamFailure("Responses stream ended before a terminal event", { retryable: true, providerId: provider.id });
    }

    const toolCalls = [...toolCallsByItemId.values()]
      .filter((tc) => tc.name === "bash")
      .map((tc) => parseBashToolCall(tc.callId, tc.args));

    const reasoningItems = completedReasoningItems ?? (reasoningByItemKey.size > 0 ? [...reasoningByItemKey.values()] : undefined);

    return {
      text,
      reasoning: reasoning || undefined,
      reasoningItems,
      toolCalls,
      usage,
      stopReason: hitMaxTokens ? "max_tokens" : toolCalls.length > 0 ? "tool_calls" : "stop",
      providerId: provider.id,
      model: request.model,
    };
  }

  private async completeOpenAIChat(
    provider: ProviderConfig,
    request: ModelTurnRequest,
    send: typeof fetch = fetch,
    model = request.model,
  ): Promise<ModelTurnResponse> {
    const url = joinEndpoint(provider.baseUrl, "/chat/completions");
    const body: Record<string, unknown> = {
      model,
      messages: transcriptToChatMessages(request.systemPrompt, request.items),
      tools: request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      })),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.maxOutputTokens) body.max_tokens = request.maxOutputTokens;
    if (request.reasoningEffort && request.reasoningEffort !== "off") body.reasoning_effort = request.reasoningEffort;

    const headers = buildRequestHeaders(
      { "content-type": "application/json", "user-agent": userAgent },
      provider.headers,
      provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : undefined,
    );

    const res = await fetchWithRetries(url, {
      method: "POST", headers, body: JSON.stringify(body), signal: request.signal,
    }, provider.id, this.maxRetries, this.retryBaseDelayMs, res => res, send);
    if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      return parseOpenAIChatObject((await res.json()) as Record<string, unknown>, provider.id, request.model);
    }

    let text = "";
    let hitMaxTokens = false;
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    const usage: UsageMetrics = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };

    const native = isNativeAgentPlan(provider);
    const streamError = () => new ProviderRequestError("Agent Plan stream failed before completion.", {
      providerId: provider.id, retryable: false,
    });
    let terminal = false;
    if (native && !res.body) throw streamError();
    for await (const ev of iterateSse(res.body!)) {
      if (native && ev.event === "error") throw streamError();
      if (!ev.data) continue;
      if (ev.data.trim() === "[DONE]") {
        if (native) {
          terminal = true;
          break;
        }
        continue;
      }
      let chunk: Record<string, unknown>;
      try { chunk = JSON.parse(ev.data) as Record<string, unknown>; } catch {
        if (native) throw streamError();
        continue;
      }
      if (native && (!chunk || typeof chunk !== "object" || chunk.error)) throw streamError();
      if (chunk.usage && typeof chunk.usage === "object") {
        const u = chunk.usage as Record<string, unknown>;
        const details = u.prompt_tokens_details as Record<string, unknown> | undefined;
        const totalPrompt = Number(u.prompt_tokens ?? 0);
        const cached = Number(details?.cached_tokens ?? 0);
        usage.inputTokens = Math.max(0, totalPrompt - cached);
        usage.cachedInputTokens = cached;
        if (typeof u.total_tokens === "number") usage.totalTokens = u.total_tokens;
        usage.outputTokens = Number(u.completion_tokens ?? usage.outputTokens);
      }
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      const choice0 = choices[0] as Record<string, unknown> | undefined;
      if (native && choice0?.finish_reason != null) {
        if (typeof choice0.finish_reason !== "string" ||
            !["stop", "length", "tool_calls", "function_call"].includes(choice0.finish_reason)) throw streamError();
        terminal = true;
      }
      if (choice0?.finish_reason === "length") hitMaxTokens = true;
      const delta = choice0?.delta as Record<string, unknown> | undefined;
      if (!delta) continue;
      if (typeof delta.content === "string") {
        text += delta.content;
        request.onTextDelta?.(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tcRaw of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = Number(tcRaw.index ?? 0);
          const fn = (tcRaw.function as Record<string, unknown> | undefined) ?? {};
          const prev = toolAcc.get(idx) ?? {
            id: typeof tcRaw.id === "string" ? tcRaw.id : `call_${idx + 1}`,
            name: typeof fn.name === "string" ? fn.name : "bash",
            args: "",
          };
          if (typeof tcRaw.id === "string" && tcRaw.id) prev.id = tcRaw.id;
          if (typeof fn.name === "string" && fn.name) prev.name = fn.name;
          if (typeof fn.arguments === "string") prev.args += fn.arguments;
          toolAcc.set(idx, prev);
        }
      }
    }

    if (native && !terminal) throw streamError();
    const toolCalls = [...toolAcc.values()]
      .filter((tc) => tc.name === "bash")
      .map((tc) => parseBashToolCall(tc.id, tc.args));

    return {
      text,
      toolCalls,
      usage,
      stopReason: hitMaxTokens ? "max_tokens" : toolCalls.length > 0 ? "tool_calls" : "stop",
      providerId: provider.id,
      model: request.model,
    };
  }

  private async completeAnthropicMessages(
    provider: ProviderConfig,
    request: ModelTurnRequest,
  ): Promise<ModelTurnResponse> {
    const url = joinEndpoint(provider.baseUrl, "/v1/messages");
    const matchedModel = provider.models.find((m) => m.id === request.model);
    const adaptive = usesAnthropicAdaptiveThinking(request.model, matchedModel);
    const defaultMaxTokens = defaultAnthropicMaxTokens(request.model);
    const maxTokens =
      request.maxOutputTokens !== undefined && matchedModel?.maxOutputTokens !== undefined
        ? Math.min(request.maxOutputTokens, matchedModel.maxOutputTokens)
        : request.maxOutputTokens ?? matchedModel?.maxOutputTokens ?? defaultMaxTokens;

    const tools = request.tools.map((t, idx) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(idx === request.tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }));
    const messages = transcriptToAnthropicMessages(request.items, true);

    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: maxTokens,
      system: [{ type: "text", text: request.systemPrompt, cache_control: { type: "ephemeral" } }],
      messages,
      tools,
      stream: true,
    };

    const extraBetaHeaders: Record<string, string> = {};
    if (request.reasoningEffort && request.reasoningEffort !== "off") {
      if (adaptive) {
        const adaptiveEffortMap = { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "max" } as const;
        body.thinking = { type: "adaptive", display: "summarized" };
        body.output_config = { effort: adaptiveEffortMap[request.reasoningEffort] };
      } else {
        const budgetMap = { minimal: 1024, low: 1024, medium: 4096, high: 16384, xhigh: 32768 } as const;
        const desiredBudget = budgetMap[request.reasoningEffort];
        if (maxTokens <= 1024) {
          throw new ProviderRequestError(
            `Anthropic thinking requires max_tokens > 1024 (effective limit is ${maxTokens})`,
            { retryable: false, providerId: provider.id },
          );
        }
        const answerRoom = Math.min(4096, Math.max(1, Math.floor(maxTokens / 4)));
        const maxFittingBudget = Math.max(1024, maxTokens - answerRoom);
        const budget = Math.min(desiredBudget, maxFittingBudget, maxTokens - 1);
        body.thinking = { type: "enabled", budget_tokens: budget };
        extraBetaHeaders["anthropic-beta"] = "interleaved-thinking-2025-05-14";
      }
    }

    const headers = buildRequestHeaders(
      { "content-type": "application/json", "anthropic-version": "2023-06-01", "user-agent": userAgent, ...extraBetaHeaders },
      provider.headers,
      provider.apiKey
        ? provider.authMode === "oauth" || provider.authHeader === true
          ? { authorization: `Bearer ${provider.apiKey}` }
          : { "x-api-key": provider.apiKey }
        : undefined,
    );

    const res = await fetchChecked(
      url,
      { method: "POST", headers, body: JSON.stringify(body), signal: request.signal },
      provider.id,
      this.maxRetries,
      this.retryBaseDelayMs,
    );
    if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      return parseAnthropicObject((await res.json()) as Record<string, unknown>, provider.id, request.model);
    }

    let text = "";
    let reasoning = "";
    let apiStopReason: string | undefined;
    const blocks = new Map<
      number,
      { type: string; id?: string; name?: string; json: string; thinking: string; signature: string; data: string }
    >();
    const usage: UsageMetrics = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };

    for await (const ev of iterateSse(res.body!)) {
      if (!ev.data) continue;
      let payload: Record<string, unknown>;
      try { payload = JSON.parse(ev.data) as Record<string, unknown>; } catch { continue; }
      const type = String(payload.type ?? ev.event ?? "");

      if (type === "message_start") {
        const u = (payload.message as Record<string, unknown> | undefined)?.usage as Record<string, unknown> | undefined;
        if (u) {
          usage.inputTokens = Number(u.input_tokens ?? 0);
          usage.cachedInputTokens = Number(u.cache_read_input_tokens ?? 0);
          usage.cacheWriteTokens = Number(u.cache_creation_input_tokens ?? 0);
        }
      } else if (type === "content_block_start") {
        const idx = Number(payload.index ?? 0);
        const cb = payload.content_block as Record<string, unknown> | undefined;
        if (cb) {
          const initialInput =
            cb.type === "tool_use" && cb.input && typeof cb.input === "object" && Object.keys(cb.input as object).length > 0
              ? JSON.stringify(cb.input)
              : "";
          const initialThinking = typeof cb.thinking === "string" ? cb.thinking : "";
          if (initialThinking) {
            reasoning += initialThinking;
            request.onReasoningDelta?.(initialThinking);
          }
          blocks.set(idx, {
            type: String(cb.type ?? ""),
            id: typeof cb.id === "string" ? cb.id : undefined,
            name: typeof cb.name === "string" ? cb.name : undefined,
            json: initialInput,
            thinking: initialThinking,
            signature: typeof cb.signature === "string" ? cb.signature : "",
            data: typeof cb.data === "string" ? cb.data : "",
          });
        }
      } else if (type === "content_block_delta") {
        const idx = Number(payload.index ?? 0);
        const delta = payload.delta as Record<string, unknown> | undefined;
        if (!delta) continue;
        const blk = blocks.get(idx);
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          text += delta.text;
          request.onTextDelta?.(delta.text);
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          reasoning += delta.thinking;
          if (blk) blk.thinking += delta.thinking;
          request.onReasoningDelta?.(delta.thinking);
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          if (blk) blk.signature += delta.signature;
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          if (blk) blk.json += delta.partial_json;
        }
      } else if (type === "message_delta") {
        const delta = payload.delta as Record<string, unknown> | undefined;
        if (typeof delta?.stop_reason === "string") apiStopReason = delta.stop_reason;
        const u = payload.usage as Record<string, unknown> | undefined;
        if (u) {
          if (typeof u.output_tokens === "number") usage.outputTokens = u.output_tokens;
          if (typeof u.input_tokens === "number" && u.input_tokens > 0) usage.inputTokens = u.input_tokens;
          if (typeof u.cache_read_input_tokens === "number" && u.cache_read_input_tokens > 0) usage.cachedInputTokens = u.cache_read_input_tokens;
          if (typeof u.cache_creation_input_tokens === "number" && u.cache_creation_input_tokens > 0) usage.cacheWriteTokens = u.cache_creation_input_tokens;
        }
      } else if (type === "error") {
        const errMsg = JSON.stringify(payload.error ?? payload);
        throw new ProviderRequestError(`Anthropic stream error: ${errMsg}`, {
          retryable: /overloaded|rate_limit|api_error/i.test(errMsg),
          providerId: provider.id,
        });
      }
    }

    const orderedBlocks = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
    const reasoningItems: ReasoningTranscriptItem[] = [];
    const toolCalls: BashToolCall[] = [];
    for (const b of orderedBlocks) {
      if (b.type === "thinking" && b.signature.trim()) {
        reasoningItems.push({
          type: "reasoning",
          content: { anthropic: { type: "thinking", thinking: b.thinking, signature: b.signature } },
        });
      } else if (b.type === "redacted_thinking" && b.data.trim()) {
        reasoningItems.push({
          type: "reasoning",
          content: { anthropic: { type: "redacted_thinking", data: b.data } },
        });
      } else if (b.type === "tool_use" && b.name === "bash") {
        // Avoid executing truncated or empty bash tool calls when output hit max_tokens.
        if (apiStopReason === "max_tokens") {
          if (!hasUsableBashJson(b.json)) continue;
        }
        toolCalls.push(parseBashToolCall(b.id ?? `toolu_${toolCalls.length + 1}`, b.json));
      }
    }

    return {
      text,
      reasoning: reasoning || undefined,
      reasoningItems: reasoningItems.length > 0 ? reasoningItems : undefined,
      toolCalls,
      usage,
      stopReason: apiStopReason === "max_tokens" ? "max_tokens" : toolCalls.length > 0 ? "tool_calls" : "stop",
      providerId: provider.id,
      model: request.model,
    };
  }
}

function joinEndpoint(baseUrl: string, suffix: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  if (suffix === "/v1/messages" && cleanBase.endsWith("/v1")) return `${cleanBase}/messages`;
  return `${cleanBase}${suffix}`;
}

function defaultAnthropicMaxTokens(model: string): number {
  const m = model.toLowerCase();
  if (/claude-(?:opus|sonnet|haiku)-(?:4|5)(?:\b|[.-])|claude-3-7-sonnet/i.test(m)) {
    return 32_000;
  }
  return 8_192;
}

function usesAnthropicAdaptiveThinking(
  modelId: string,
  modelSpec?: { forceAdaptiveThinking?: boolean; compat?: { forceAdaptiveThinking?: boolean } },
): boolean {
  const override = modelSpec?.compat?.forceAdaptiveThinking ?? modelSpec?.forceAdaptiveThinking;
  if (typeof override === "boolean") return override;
  return /claude-(?:opus|sonnet)-(?:4[.-]6|[5-9])/i.test(modelId);
}

function publishReplacement(shown: string, final: string, emit?: (delta: string) => void): void {
  if (!emit || !final || shown === final) return;
  emit(final.startsWith(shown) ? final.slice(shown.length) : `\n\n${final}`);
}

function responsesFailure(detail: unknown, providerId: string): StreamFailure {
  const error = detail as { code?: unknown; type?: unknown; message?: unknown };
  // A generic envelope must not hide a specific error type. Unknown codes stay terminal.
  const code = [error.code, error.type].find(value =>
    value != null && value !== "" && value !== "error" && value !== "response.failed",
  );
  const transient = /^(server_error|internal_server_error|server_is_overloaded|overloaded|overloaded_error|rate_limit_exceeded|rate_limit|timeout|request_timeout|upstream_stream_read_error)$/i;
  const retryable = code !== undefined
    ? typeof code === "string" && transient.test(code)
    : /rate.limit|overloaded|server.error|timeout|connection lost/i.test(String(error.message ?? detail));
  return new StreamFailure(`Responses stream error: ${JSON.stringify(detail)}`, { retryable, providerId });
}

async function* iterateSse(stream: ReadableStream<Uint8Array>, responsesProviderId?: string): AsyncGenerator<{ event?: string; data: string }> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read().catch((err: unknown) => {
        if (!responsesProviderId || (err instanceof Error && err.name === "AbortError")) throw err;
        throw new StreamFailure(`Responses stream interrupted: ${String(err)}`, { retryable: true, providerId: responsesProviderId });
      });
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          if (dataLines.length > 0 || currentEvent === "error") {
            yield { event: currentEvent, data: dataLines.join("\n") };
            dataLines = [];
          }
          currentEvent = undefined;
          continue;
        }
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) currentEvent = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0 || currentEvent === "error") yield { event: currentEvent, data: dataLines.join("\n") };
  } finally {
    // A terminal event or early failure may leave an HTTP body open.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
