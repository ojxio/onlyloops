import type { TurnProjection, UsageMetrics } from "../../core/types.js";

// Pi's estimateTokens charges image blocks independently of their transport encoding.
const IMAGE_CHARS = 4_800;
function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const part of content) {
    if (part?.type === "input_image" || part?.type === "image") chars += IMAGE_CHARS;
    else if (typeof part?.text === "string") chars += part.text.length;
  }
  return chars;
}

export function estimateItemTokens(item: TurnProjection["items"][number]): number {
  switch (item.type) {
    case "message": return Math.ceil(contentChars(item.content) / 4);
    case "function_call": return Math.ceil((item.name.length + contentChars(item.arguments)) / 4);
    case "function_call_output": return Math.ceil(contentChars(item.output) / 4);
    case "reasoning": return Math.ceil((contentChars(item.summary) + contentChars(item.content)) / 4);
  }
}

function usageTokens(usage: UsageMetrics): number {
  const total = usage.totalTokens ?? 0;
  return Number.isFinite(total) && total > 0 ? total
    : usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens + usage.outputTokens;
}

/** Keep a position, never a second copy of the session. A transcript rewrite replaces the items array. */
export class ContextMeter {
  private checkpoint?: { generation: WeakRef<object>; end: number; tokens: number; model: string };

  measure(usage: UsageMetrics, model: string, projection?: TurnProjection): number {
    const total = usageTokens(usage);
    if (!projection) {
      this.checkpoint = undefined;
      return total;
    }
    const { items, responseEnd, systemPrompt, tools } = projection;
    const generation = projection.generation ?? items;
    if (responseEnd === undefined) {
      // A tool rewrote the history *after* the model measured it.
      this.checkpoint = undefined;
    } else if (total > 0) {
      this.checkpoint = { generation: new WeakRef(generation), end: responseEnd, tokens: total, model };
    }
    const last = this.checkpoint;
    if (last && (last.generation.deref() !== generation || last.model !== model || last.end > items.length)) {
      this.checkpoint = undefined;
    }
    const base = this.checkpoint;
    let tokens = base?.tokens ?? Math.ceil((systemPrompt.length + JSON.stringify(tools).length) / 4);
    for (let i = base?.end ?? 0; i < items.length; i++) tokens += estimateItemTokens(items[i]!);
    return tokens;
  }
}
