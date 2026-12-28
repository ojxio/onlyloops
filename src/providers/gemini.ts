import { prepareTranscriptImages } from "../modules/multimodal/index.js";
import type {
  BashToolCall,
  ModelSpec,
  ModelTurnRequest,
  ModelTurnResponse,
  ProviderConfig,
  ReasoningEffort,
  ReasoningTranscriptItem,
  TranscriptItem,
  UsageMetrics,
} from "../core/types.js";
import { ProviderRequestError, buildRequestHeaders, hasUsableBashJson, parseBashToolCall, resolveLocalImageUrl, userAgent } from "./wire-format.js";

const BLOCKED_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "IMAGE_SAFETY",
]);

function parseDataUrlParts(url: string): { mimeType: string; data: string } | undefined {
  if (!/^data:/i.test(url)) return undefined;
  const idx = url.toLowerCase().indexOf(";base64,");
  if (idx === -1) return undefined;
  const mimeType = url.slice(5, idx).trim().toLowerCase();
  const data = url.slice(idx + 8).trim();
  return mimeType && data ? { mimeType, data } : undefined;
}

function serializeGeminiUserParts(
  content: Extract<TranscriptItem, { type: "message" }>["content"],
): Array<Record<string, unknown>> {
  if (typeof content === "string") return [{ text: content }];
  const parts: Array<Record<string, unknown>> = [];
  for (const p of content) {
    if ((p.type === "input_text" || p.type === "text") && typeof p.text === "string") {
      parts.push({ text: p.text });
    } else if (p.type === "input_image" && p.image_url) {
      const rawUrl = typeof p.image_url === "string"
        ? p.image_url
        : typeof p.image_url === "object" && typeof p.image_url.url === "string"
          ? p.image_url.url
          : "";
      if (!rawUrl) continue;
      const detail = typeof p.image_url === "object" ? (p.image_url.detail ?? p.detail) : p.detail;
      const resolved = resolveLocalImageUrl(rawUrl, detail);
      if (resolved.url) {
        const dataUrl = parseDataUrlParts(resolved.url);
        if (dataUrl) {
          parts.push({ inlineData: { mimeType: dataUrl.mimeType, data: dataUrl.data } });
        } else {
          parts.push({ fileData: { fileUri: resolved.url, mimeType: "image/png" } });
        }
      } else if (resolved.missing) {
        parts.push({ text: `[image unavailable: ${resolved.missing}]` });
      } else if (resolved.error) {
        parts.push({ text: `[image unreadable: ${resolved.error}]` });
      }
    }
  }
  return parts.length > 0 ? parts : [{ text: "" }];
}

function extractGeminiReasoning(
  item: ReasoningTranscriptItem,
  callSignatures: Map<string, string>,
): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  const sig = typeof item.encrypted_content === "string" && item.encrypted_content ? item.encrypted_content : undefined;
  if (Array.isArray(item.content)) {
    let sawStructuredGeminiBlock = false;
    for (const blk of item.content) {
      if (!blk || typeof blk !== "object") continue;
      const b = blk as Record<string, unknown>;
      if (b.type === "gemini_call_signature" && typeof b.call_id === "string" && typeof b.thoughtSignature === "string" && b.thoughtSignature) {
        callSignatures.set(b.call_id, b.thoughtSignature);
        sawStructuredGeminiBlock = true;
      } else if (b.type === "gemini_thought" && typeof b.text === "string") {
        const part: Record<string, unknown> = { thought: true, text: b.text };
        if (typeof b.thoughtSignature === "string" && b.thoughtSignature) part.thoughtSignature = b.thoughtSignature;
        else if (sig) part.thoughtSignature = sig;
        parts.push(part);
        sawStructuredGeminiBlock = true;
      }
    }
    if (sawStructuredGeminiBlock) return parts;
  }
  const text =
    typeof item.summary === "string"
      ? item.summary
      : Array.isArray(item.summary)
        ? item.summary.map((s) => s.text).join("\n")
        : "";
  if (text || sig) {
    const part: Record<string, unknown> = { thought: true, text };
    if (sig) part.thoughtSignature = sig;
    parts.push(part);
  }
  return parts;
}

export function buildGeminiRequestBody(
  request: ModelTurnRequest,
  matchedModel?: ModelSpec,
): Record<string, unknown> {
  const callNames = new Map<string, string>();
  const callSignatures = new Map<string, string>();
  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [];

  const pushEntry = (role: "user" | "model", parts: Array<Record<string, unknown>>) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) prev.parts.push(...parts);
    else contents.push({ role, parts: [...parts] });
  };

  for (const item of request.items) {
    if (item.type === "message") {
      if (item.role === "assistant") {
        const text = typeof item.content === "string"
          ? item.content
          : item.content.map((p) => p.text ?? "").join("");
        if (text) pushEntry("model", [{ text }]);
      } else {
        const parts = serializeGeminiUserParts(item.content);
        if (item.role === "developer" && parts.length === 1 && typeof parts[0]?.text === "string") {
          parts[0] = { text: `[system-note]\n${parts[0].text}` };
        }
        pushEntry("user", parts);
      }
    } else if (item.type === "reasoning") {
      pushEntry("model", extractGeminiReasoning(item, callSignatures));
    } else if (item.type === "function_call") {
      callNames.set(item.call_id, item.name);
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(item.arguments);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch { /* fallback empty */ }
      const fcSig = callSignatures.get(item.call_id);
      pushEntry("model", [{ functionCall: { id: item.call_id, name: item.name, args }, ...(fcSig ? { thoughtSignature: fcSig } : {}) }]);
    } else if (item.type === "function_call_output") {
      const name = callNames.get(item.call_id) ?? "bash";
      pushEntry("user", [
        {
          functionResponse: {
            id: item.call_id,
            name,
            response: { output: item.output },
          },
        },
      ]);
    }
  }

  const maxOutputTokens =
    request.maxOutputTokens !== undefined && matchedModel?.maxOutputTokens !== undefined
      ? Math.min(request.maxOutputTokens, matchedModel.maxOutputTokens)
      : request.maxOutputTokens ?? matchedModel?.maxOutputTokens;

  const generationConfig: Record<string, unknown> = {};
  if (maxOutputTokens !== undefined) generationConfig.maxOutputTokens = maxOutputTokens;
  if (request.reasoningEffort) {
    if (request.reasoningEffort === "off") {
      generationConfig.thinkingConfig = { includeThoughts: false, thinkingBudget: 0 };
    } else {
      const budgetMap: Record<Exclude<ReasoningEffort, "off">, number> = {
        minimal: 512,
        low: 1024,
        medium: 8192,
        high: 24576,
        xhigh: 32768,
      };
      generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingBudget: budgetMap[request.reasoningEffort],
      };
    }
  }

  const body: Record<string, unknown> = {
    contents,
    ...(request.systemPrompt ? { systemInstruction: { parts: [{ text: request.systemPrompt }] } } : {}),
    ...(request.tools.length > 0
      ? {
          tools: [
            {
              functionDeclarations: request.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            },
          ],
        }
      : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  };
  return body;
}

function buildGeminiEndpoint(baseUrl: string, model: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  const root = /\/v1(?:beta|alpha)?$/i.test(clean) ? clean : `${clean}/v1beta`;
  return `${root}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
}

function accumulateGeminiChunk(
  chunk: Record<string, unknown>,
  state: {
    text: string;
    reasoning: string;
    thoughtSignature?: string;
    callSignatures: Map<string, string>;
    toolCalls: BashToolCall[];
    usage: UsageMetrics;
    finishReason?: string;
    onTextDelta?: (d: string) => void;
    onReasoningDelta?: (d: string) => void;
    providerId: string;
  },
): void {
  const u = chunk.usageMetadata as Record<string, unknown> | undefined;
  if (u) {
    const prompt = Number(u.promptTokenCount ?? 0);
    const cached = Number(u.cachedContentTokenCount ?? 0);
    const candidates = Number(u.candidatesTokenCount ?? 0);
    const thoughts = Number(u.thoughtsTokenCount ?? 0);
    state.usage.inputTokens = Math.max(0, prompt - cached);
    state.usage.cachedInputTokens = cached;
    state.usage.outputTokens = candidates + thoughts;
    if (typeof u.totalTokenCount === "number") state.usage.totalTokens = u.totalTokenCount;
  }

  const promptFeedback = chunk.promptFeedback as Record<string, unknown> | undefined;
  if (typeof promptFeedback?.blockReason === "string" && promptFeedback.blockReason) {
    throw new ProviderRequestError(`Gemini prompt blocked (${promptFeedback.blockReason})`, {
      retryable: false,
      providerId: state.providerId,
    });
  }

  const candidates = (chunk.candidates as Array<Record<string, unknown>> | undefined) ?? [];
  const first = candidates[0];
  if (!first) return;
  if (typeof first.finishReason === "string" && first.finishReason) {
    state.finishReason = first.finishReason;
  }
  const parts = ((first.content as Record<string, unknown> | undefined)?.parts as Array<Record<string, unknown>> | undefined) ?? [];
  for (const part of parts) {
    const partSig = typeof part.thoughtSignature === "string" && part.thoughtSignature ? part.thoughtSignature : undefined;
    if (part.thought === true && typeof part.text === "string") {
      if (partSig) state.thoughtSignature = partSig;
      state.reasoning += part.text;
      state.onReasoningDelta?.(part.text);
    } else if (part.functionCall && typeof part.functionCall === "object") {
      const fc = part.functionCall as Record<string, unknown>;
      const rawJson = JSON.stringify(fc.args ?? {});
      const id = typeof fc.id === "string" && fc.id ? fc.id : `gemini_call_${state.toolCalls.length + 1}`;
      if (partSig) state.callSignatures.set(id, partSig);
      state.toolCalls.push(parseBashToolCall(id, rawJson));
    } else if (typeof part.text === "string") {
      if (partSig) state.thoughtSignature = partSig;
      state.text += part.text;
      state.onTextDelta?.(part.text);
    } else if (partSig) {
      state.thoughtSignature = partSig;
    }
  }
}

function finalizeGeminiState(
  state: {
    text: string;
    reasoning: string;
    thoughtSignature?: string;
    callSignatures: Map<string, string>;
    toolCalls: BashToolCall[];
    usage: UsageMetrics;
    finishReason?: string;
    providerId: string;
  },
  model: string,
): ModelTurnResponse {
  if (state.finishReason && BLOCKED_FINISH_REASONS.has(state.finishReason)) {
    throw new ProviderRequestError(`Gemini output blocked (${state.finishReason})`, {
      retryable: false,
      providerId: state.providerId,
    });
  }

  const hitMaxTokens = state.finishReason === "MAX_TOKENS";
  const toolCalls = hitMaxTokens
    ? state.toolCalls.filter((tc) => hasUsableBashJson(tc.rawArguments ?? JSON.stringify(tc.arguments)))
    : state.toolCalls;

  const reasoningItems: ReasoningTranscriptItem[] = [];
  const contentBlocks: Array<Record<string, unknown>> = [];
  if (state.reasoning || state.thoughtSignature) {
    contentBlocks.push({
      type: "gemini_thought",
      text: state.reasoning,
      ...(state.thoughtSignature ? { thoughtSignature: state.thoughtSignature } : {}),
    });
  }
  for (const [callId, sig] of state.callSignatures.entries()) {
    contentBlocks.push({
      type: "gemini_call_signature",
      call_id: callId,
      thoughtSignature: sig,
    });
  }
  if (contentBlocks.length > 0) {
    reasoningItems.push({
      type: "reasoning",
      ...(state.reasoning ? { summary: state.reasoning } : {}),
      ...(state.thoughtSignature ? { encrypted_content: state.thoughtSignature } : {}),
      content: contentBlocks,
    });
  }

  return {
    text: state.text,
    reasoning: state.reasoning || undefined,
    reasoningItems: reasoningItems.length > 0 ? reasoningItems : undefined,
    toolCalls: hitMaxTokens ? [] : toolCalls,
    usage: state.usage,
    stopReason: hitMaxTokens ? "max_tokens" : toolCalls.length > 0 ? "tool_calls" : "stop",
    providerId: state.providerId,
    model,
  };
}

export function parseGeminiResponseObject(
  json: Record<string, unknown> | Array<Record<string, unknown>>,
  providerId: string,
  model: string,
): ModelTurnResponse {
  const state = {
    text: "",
    reasoning: "",
    thoughtSignature: undefined as string | undefined,
    callSignatures: new Map<string, string>(),
    toolCalls: [] as BashToolCall[],
    usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    finishReason: undefined as string | undefined,
    providerId,
  };
  const chunks = Array.isArray(json) ? json : [json];
  for (const chunk of chunks) {
    accumulateGeminiChunk(chunk, state);
  }
  return finalizeGeminiState(state, model);
}

export async function completeGemini(
  provider: ProviderConfig,
  request: ModelTurnRequest,
  fetchFn: (url: string, init: RequestInit, providerId: string) => Promise<Response>,
  iterateSseFn: (stream: ReadableStream<Uint8Array>) => AsyncGenerator<{ event?: string; data: string }>,
): Promise<ModelTurnResponse> {
  const url = buildGeminiEndpoint(provider.baseUrl, request.model);
  const matchedModel = provider.models.find((m) => m.id === request.model);
  await prepareTranscriptImages(request.items);
  const body = buildGeminiRequestBody(request, matchedModel);
  const authHeaders: Record<string, string> | undefined = provider.apiKey
    ? provider.authMode === "oauth" || provider.authHeader === true
      ? { authorization: `Bearer ${provider.apiKey}` }
      : { "x-goog-api-key": provider.apiKey }
    : undefined;
  const headers = buildRequestHeaders(
    {
      "content-type": "application/json",
      "user-agent": userAgent,
    },
    provider.headers,
    authHeaders,
  );

  const res = await fetchFn(
    url,
    { method: "POST", headers, body: JSON.stringify(body), signal: request.signal },
    provider.id,
  );
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const json = (await res.json()) as Record<string, unknown> | Array<Record<string, unknown>>;
    return parseGeminiResponseObject(json, provider.id, request.model);
  }

  const state = {
    text: "",
    reasoning: "",
    thoughtSignature: undefined as string | undefined,
    callSignatures: new Map<string, string>(),
    toolCalls: [] as BashToolCall[],
    usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    finishReason: undefined as string | undefined,
    onTextDelta: request.onTextDelta,
    onReasoningDelta: request.onReasoningDelta,
    providerId: provider.id,
  };

  for await (const ev of iterateSseFn(res.body!)) {
    if (!ev.data || ev.data === "[DONE]") continue;
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(ev.data) as Record<string, unknown>; } catch { continue; }
    if (payload.error) {
      const errMsg = JSON.stringify(payload.error);
      throw new ProviderRequestError(`Gemini stream error: ${errMsg}`, {
        retryable: /RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|OVERLOADED/i.test(errMsg),
        providerId: provider.id,
      });
    }
    accumulateGeminiChunk(payload, state);
  }
  return finalizeGeminiState(state, request.model);
}
