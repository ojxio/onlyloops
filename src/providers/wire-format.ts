import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCachedPreparedImage, loadImageAsContentPart } from "../modules/multimodal/index.js";
import type {
  BashToolCall,
  ModelTurnResponse,
  ProviderConfig,
  ReasoningTranscriptItem,
  TranscriptItem,
  ImageUrlValue,
} from "../core/types.js";
import { version } from "../version.js";

export const userAgent = `onlyloops/${version}`;

export class ProviderRequestError extends Error {
  readonly status?: number;
  readonly retryable: boolean;
  readonly providerId: string;

  constructor(
    message: string,
    options: { status?: number; retryable: boolean; providerId: string },
  ) {
    super(message);
    this.name = "ProviderRequestError";
    this.status = options.status;
    this.retryable = options.retryable;
    this.providerId = options.providerId;
  }
}

export function hasUsableBashJson(rawJson: string): boolean {
  if (!rawJson.trim()) return false;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    return Boolean(parsed && typeof parsed === "object" && typeof parsed.command === "string" && parsed.command.trim().length > 0);
  } catch {
    return false;
  }
}

export function parseBashToolCall(id: string, rawArgs: string): BashToolCall {
  try {
    const parsed = JSON.parse(rawArgs || "{}") as Record<string, unknown>;
    return {
      id,
      name: "bash",
      arguments: {
        command: typeof parsed.command === "string" ? parsed.command : "",
        description: typeof parsed.description === "string" ? parsed.description : undefined,
        yield_s: typeof parsed.yield_s === "number" ? parsed.yield_s : undefined,
      },
      rawArguments: rawArgs,
    };
  } catch {
    return { id, name: "bash", arguments: { command: "" }, rawArguments: rawArgs };
  }
}

export function extractReasoningItem(item: Record<string, unknown>): ReasoningTranscriptItem | undefined {
  if (item.type !== "reasoning") return undefined;
  const encrypted = typeof item.encrypted_content === "string" && item.encrypted_content ? item.encrypted_content : undefined;
  if (!encrypted) return undefined;
  const out: ReasoningTranscriptItem = {
    type: "reasoning",
    summary: Array.isArray(item.summary) ? (item.summary as Array<{ type: string; text: string }>) : [],
    encrypted_content: encrypted,
  };
  if (Array.isArray(item.content)) out.content = item.content;
  return out;
}

export function parseOpenAIResponsesObject(json: Record<string, unknown>, providerId: string, model: string): ModelTurnResponse {
  let text = typeof json.output_text === "string" ? json.output_text : "";
  const toolCalls: BashToolCall[] = [];
  const reasoningItems: ReasoningTranscriptItem[] = [];
  for (const item of (Array.isArray(json.output) ? json.output : []) as Array<Record<string, unknown>>) {
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const p of item.content as Array<Record<string, unknown>>) {
        if ((p.type === "output_text" || p.type === "text") && typeof p.text === "string") text += p.text;
      }
    } else if (item.type === "function_call" && item.name === "bash") {
      toolCalls.push(parseBashToolCall(String(item.call_id ?? item.id ?? `call_${toolCalls.length + 1}`), typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {})));
    } else if (item.type === "reasoning") {
      const ri = extractReasoningItem(item);
      if (ri) reasoningItems.push(ri);
    }
  }
  const u = (json.usage as Record<string, unknown> | undefined) ?? {};
  const details = u.input_tokens_details as Record<string, unknown> | undefined;
  const totalInput = Number(u.input_tokens ?? 0);
  const cached = Number(details?.cached_tokens ?? 0);
  const incompleteReason = typeof (json.incomplete_details as Record<string, unknown> | undefined)?.reason === "string"
    ? String((json.incomplete_details as Record<string, unknown>).reason)
    : undefined;
  if (json.status === "incomplete" && incompleteReason && incompleteReason !== "max_output_tokens") {
    throw new ProviderRequestError(`Responses output incomplete (${incompleteReason})`, {
      retryable: false,
      providerId,
    });
  }
  const hitMaxTokens = json.status === "incomplete";
  return {
    text,
    reasoningItems: reasoningItems.length > 0 ? reasoningItems : undefined,
    toolCalls,
    usage: {
      inputTokens: Math.max(0, totalInput - cached),
      cachedInputTokens: cached,
      cacheWriteTokens: 0,
      ...(typeof u.total_tokens === "number" ? { totalTokens: u.total_tokens } : {}),
      outputTokens: Number(u.output_tokens ?? 0),
    },
    stopReason: hitMaxTokens ? "max_tokens" : toolCalls.length > 0 ? "tool_calls" : "stop",
    providerId,
    model,
  };
}

export function parseOpenAIChatObject(json: Record<string, unknown>, providerId: string, model: string): ModelTurnResponse {
  const choice0 = (Array.isArray(json.choices) ? json.choices[0] : undefined) as Record<string, unknown> | undefined;
  const msg = choice0?.message as Record<string, unknown> | undefined;
  const text = typeof msg?.content === "string" ? msg.content : "";
  const toolCalls: BashToolCall[] = [];
  if (Array.isArray(msg?.tool_calls)) {
    for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
      const fn = (tc.function as Record<string, unknown> | undefined) ?? {};
      if (fn.name === "bash") {
        toolCalls.push(parseBashToolCall(String(tc.id ?? `call_${toolCalls.length + 1}`), typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {})));
      }
    }
  }
  const u = (json.usage as Record<string, unknown> | undefined) ?? {};
  const details = u.prompt_tokens_details as Record<string, unknown> | undefined;
  const totalPrompt = Number(u.prompt_tokens ?? 0);
  const cached = Number(details?.cached_tokens ?? 0);
  return {
    text,
    toolCalls,
    usage: {
      inputTokens: Math.max(0, totalPrompt - cached),
      cachedInputTokens: cached,
      cacheWriteTokens: 0,
      ...(typeof u.total_tokens === "number" ? { totalTokens: u.total_tokens } : {}),
      outputTokens: Number(u.completion_tokens ?? 0),
    },
    stopReason: choice0?.finish_reason === "length" ? "max_tokens" : toolCalls.length > 0 ? "tool_calls" : "stop",
    providerId,
    model,
  };
}

export function buildRequestHeaders(
  base: Record<string, string>,
  providerHeaders?: Record<string, string>,
  authHeaders?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const keyByLower = new Map<string, string>();
  const setHeader = (k: string, v: string) => {
    const lower = k.toLowerCase();
    const existing = keyByLower.get(lower);
    if (existing && existing !== k) delete out[existing];
    keyByLower.set(lower, k);
    out[k] = v;
  };
  for (const [k, v] of Object.entries(base)) setHeader(k, v);
  if (providerHeaders) {
    for (const [k, v] of Object.entries(providerHeaders)) setHeader(k, v);
  }
  if (authHeaders) {
    for (const [k, v] of Object.entries(authHeaders)) setHeader(k, v);
  }
  return out;
}

export function parseAnthropicObject(json: Record<string, unknown>, providerId: string, model: string): ModelTurnResponse {
  let text = "";
  let reasoning = "";
  const reasoningItems: ReasoningTranscriptItem[] = [];
  const toolCalls: BashToolCall[] = [];
  for (const blk of (Array.isArray(json.content) ? json.content : []) as Array<Record<string, unknown>>) {
    if (blk.type === "text" && typeof blk.text === "string") {
      text += blk.text;
    } else if (blk.type === "thinking") {
      const thinking = typeof blk.thinking === "string" ? blk.thinking : "";
      const signature = typeof blk.signature === "string" ? blk.signature : "";
      if (thinking) reasoning += thinking;
      if (signature.trim()) {
        reasoningItems.push({
          type: "reasoning",
          content: { anthropic: { type: "thinking", thinking, signature } },
        });
      }
    } else if (blk.type === "redacted_thinking" && typeof blk.data === "string" && blk.data.trim()) {
      reasoningItems.push({
        type: "reasoning",
        content: { anthropic: { type: "redacted_thinking", data: blk.data } },
      });
    } else if (blk.type === "tool_use" && blk.name === "bash") {
      const apiStopNow = typeof json.stop_reason === "string" ? json.stop_reason : undefined;
      const serialized = JSON.stringify(blk.input ?? {});
      if (apiStopNow === "max_tokens" && !hasUsableBashJson(serialized)) continue;
      toolCalls.push(parseBashToolCall(String(blk.id ?? `toolu_${toolCalls.length + 1}`), serialized));
    }
  }
  const u = (json.usage as Record<string, unknown> | undefined) ?? {};
  const apiStop = typeof json.stop_reason === "string" ? json.stop_reason : undefined;
  return {
    text,
    reasoning: reasoning || undefined,
    reasoningItems: reasoningItems.length > 0 ? reasoningItems : undefined,
    toolCalls,
    usage: {
      inputTokens: Number(u.input_tokens ?? 0),
      cachedInputTokens: Number(u.cache_read_input_tokens ?? 0),
      cacheWriteTokens: Number(u.cache_creation_input_tokens ?? 0),
      outputTokens: Number(u.output_tokens ?? 0),
    },
    stopReason: apiStop === "max_tokens" ? "max_tokens" : toolCalls.length > 0 ? "tool_calls" : "stop",
    providerId,
    model,
  };
}

function parseDataUrlParts(url: string): { mediaType: string; data: string } | undefined {
  if (!/^data:/i.test(url)) return undefined;
  const idx = url.toLowerCase().indexOf(";base64,");
  if (idx === -1) return undefined;
  const mediaType = url.slice(5, idx).trim().toLowerCase();
  const data = url.slice(idx + 8).trim();
  return mediaType && data ? { mediaType, data } : undefined;
}

export function resolveLocalImageUrl(url: string, detail?: "auto" | "low" | "high"): { url?: string; missing?: string; error?: string } {
  const cached = getCachedPreparedImage(url, detail);
  if (cached) return { url: cached };
  if (/^data:/i.test(url) || /^https?:\/\//i.test(url)) {
    return { url };
  }
  let localPath: string | undefined;
  if (/^file:\/\//i.test(url)) {
    try { localPath = fileURLToPath(`file://${url.slice(7)}`); } catch (error) {
      return { error: `invalid file URL (${error instanceof Error ? error.message : String(error)})` };
    }
  } else if (path.isAbsolute(url)) {
    localPath = url;
  }
  if (!localPath) return { url };
  try {
    return { url: loadImageAsContentPart(localPath).image_url };
  } catch (error) {
    const label = path.basename(localPath) || localPath;
    const msg = error instanceof Error ? error.message : String(error);
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || msg.startsWith("Image file not found:")) {
      return { missing: label };
    }
    return { error: `${label}: ${msg}` };
  }
}

function formatImageFallback(image: { missing?: string; error?: string }): string | undefined {
  if (image.missing) return `[image unavailable: ${image.missing}]`;
  if (image.error) return `[image unreadable: ${image.error}]`;
  return undefined;
}

function normalizedImagePart(part: { image_url?: ImageUrlValue; detail?: "auto" | "low" | "high" }): { url?: string; missing?: string; error?: string; detail?: "auto" | "low" | "high" } | undefined {
  let rawUrl: string | undefined;
  let detail: "auto" | "low" | "high" | undefined;
  if (typeof part.image_url === "string" && part.image_url) {
    rawUrl = part.image_url;
    detail = part.detail;
  } else if (part.image_url && typeof part.image_url === "object" && typeof part.image_url.url === "string" && part.image_url.url) {
    rawUrl = part.image_url.url;
    detail = part.image_url.detail ?? part.detail;
  }
  if (!rawUrl) return undefined;
  const resolved = resolveLocalImageUrl(rawUrl, detail);
  return { ...resolved, ...(detail ? { detail } : {}) };
}

export function serializeResponsesMessageContent(
  role: "user" | "assistant" | "developer",
  content: string | Array<{ type: string; text?: string; image_url?: ImageUrlValue; detail?: "auto" | "low" | "high" }>,
): string | Array<Record<string, unknown>> {
  if (typeof content === "string") return content;
  const textType = role === "assistant" ? "output_text" : "input_text";
  const parts: Array<Record<string, unknown>> = [];
  for (const part of content) {
    const image = normalizedImagePart(part);
    if (image) {
      if (image.url) parts.push({ type: "input_image", image_url: image.url, ...(image.detail ? { detail: image.detail } : {}) });
      else { const fb = formatImageFallback(image); if (fb) parts.push({ type: textType, text: fb }); }
    } else if (typeof part.text === "string") {
      parts.push({ type: textType, text: part.text });
    }
  }
  return parts;
}

export function transcriptToChatMessages(systemPrompt: string, items: TranscriptItem[]): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [{ role: "system", content: systemPrompt }];
  for (const item of items) {
    if (item.type === "message") {
      const role = item.role === "developer" ? "system" : item.role;
      if (typeof item.content === "string") {
        messages.push({ role, content: item.content });
      } else if (item.content.some((p) => Boolean(normalizedImagePart(p)))) {
        const parts: Array<Record<string, unknown>> = [];
        for (const p of item.content) {
          const image = normalizedImagePart(p);
          if (image) {
            if (image.url) {
              parts.push({
                type: "image_url",
                image_url: { url: image.url, ...(image.detail ? { detail: image.detail } : {}) },
              });
            } else {
              const fb = formatImageFallback(image);
              if (fb) parts.push({ type: "text", text: fb });
            }
          } else if (typeof p.text === "string" && p.text) {
            parts.push({ type: "text", text: p.text });
          }
        }
        messages.push({ role, content: parts });
      } else {
        messages.push({ role, content: item.content.map((p) => p.text ?? "").join("\n") });
      }
    } else if (item.type === "function_call") {
      const prev = messages[messages.length - 1];
      const tc = { id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } };
      if (prev && prev.role === "assistant" && Array.isArray(prev.tool_calls)) (prev.tool_calls as unknown[]).push(tc);
      else messages.push({ role: "assistant", content: null, tool_calls: [tc] });
    } else if (item.type === "function_call_output") {
      messages.push({ role: "tool", tool_call_id: item.call_id, content: item.output });
    }
  }
  return messages;
}

function extractAnthropicReasoningBlock(item: ReasoningTranscriptItem): Record<string, unknown> | undefined {
  if (!item.content || typeof item.content !== "object" || Array.isArray(item.content)) return undefined;
  const anth = (item.content as Record<string, unknown>).anthropic;
  if (!anth || typeof anth !== "object" || Array.isArray(anth)) return undefined;
  const blk = anth as Record<string, unknown>;
  if (blk.type === "thinking" && typeof blk.signature === "string" && blk.signature.trim()) {
    return {
      type: "thinking",
      thinking: typeof blk.thinking === "string" ? blk.thinking : "",
      signature: blk.signature,
    };
  }
  if (blk.type === "redacted_thinking" && typeof blk.data === "string" && blk.data.trim()) {
    return { type: "redacted_thinking", data: blk.data };
  }
  return undefined;
}

export function transcriptToAnthropicMessages(
  items: TranscriptItem[],
  addCacheBreakpoint = false,
): Array<Record<string, unknown>> {
  const out: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];
  const pushBlock = (role: "user" | "assistant", block: Record<string, unknown>) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const item of items) {
    if (item.type === "reasoning") {
      const block = extractAnthropicReasoningBlock(item);
      if (block) pushBlock("assistant", block);
    } else if (item.type === "message") {
      const role: "user" | "assistant" = item.role === "assistant" ? "assistant" : "user";
      if (typeof item.content === "string") {
        if (item.content) pushBlock(role, { type: "text", text: item.content });
      } else {
        for (const p of item.content) {
          const image = normalizedImagePart(p);
          if (image) {
            if (image.url) {
              const parsed = parseDataUrlParts(image.url);
              if (parsed) {
                pushBlock(role, {
                  type: "image",
                  source: { type: "base64", media_type: parsed.mediaType, data: parsed.data },
                });
              } else if (/^https?:\/\//i.test(image.url)) {
                pushBlock(role, {
                  type: "image",
                  source: { type: "url", url: image.url },
                });
              }
            } else {
              const fb = formatImageFallback(image);
              if (fb) pushBlock(role, { type: "text", text: fb });
            }
          } else if (typeof p.text === "string" && p.text) {
            pushBlock(role, { type: "text", text: p.text });
          }
        }
      }
    } else if (item.type === "function_call") {
      let inputObj: Record<string, unknown> = {};
      try { inputObj = JSON.parse(item.arguments || "{}") as Record<string, unknown>; } catch { inputObj = {}; }
      pushBlock("assistant", { type: "tool_use", id: item.call_id, name: item.name, input: inputObj });
    } else if (item.type === "function_call_output") {
      pushBlock("user", { type: "tool_result", tool_use_id: item.call_id, content: item.output });
    }
  }
  if (addCacheBreakpoint && out.length > 0) {
    const lastMsg = out[out.length - 1]!;
    for (let i = lastMsg.content.length - 1; i >= 0; i--) {
      const blk = lastMsg.content[i]!;
      if (blk.type === "text" || blk.type === "image" || blk.type === "tool_result") {
        blk.cache_control = { type: "ephemeral" };
        break;
      }
    }
  }
  return out;
}
