import { redact } from "./redact.js";
import { renderFeishuFinalCard, type FeishuCard } from "./feishu-cards.js";
import type { IMTurnSnapshot } from "./primitives.js";
import type { FeishuMessenger } from "./feishu-openapi.js";

const MAX_TEXT_FALLBACK_CHARS = 4000;

function errorCode(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" && Number.isSafeInteger(code) && code > 0 ? code : undefined;
}

function clipText(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/**
 * Recover from a final-card delivery failure without emitting a misleading blank green card.
 * Tries redacted plain text first for non-aborted answers, then falls back to a compact
 * failed/aborted card stating the delivery failure (with any numeric Feishu API code).
 */
export async function deliverTerminalFallback(params: {
  messenger: FeishuMessenger;
  chatId: string;
  anchor?: string;
  threadId?: string;
  replyInThread?: boolean;
  snapshot: IMTurnSnapshot;
  outcome: "done" | "aborted" | "failed";
  answer: string;
  error: unknown;
  showModel?: boolean;
  sendCard: (card: FeishuCard) => Promise<string>;
  onError: (error: unknown) => void;
}): Promise<string> {
  const { messenger, chatId, anchor, threadId, replyInThread, snapshot, outcome, answer, error, showModel, sendCard, onError } = params;
  let code = errorCode(error);
  const useThread = Boolean(threadId || (replyInThread && anchor));
  const trimmed = answer.trim();

  if (outcome !== "aborted" && trimmed) {
    const safeText = clipText(redact(trimmed), MAX_TEXT_FALLBACK_CHARS);
    try {
      if (useThread) {
        if (anchor && messenger.replyText) {
          return (await messenger.replyText(anchor, safeText, { replyInThread: true })).messageId;
        }
      } else if (messenger.sendText) {
        return (await messenger.sendText(chatId, safeText)).messageId;
      }
    } catch (textError) {
      onError(textError);
      code = errorCode(textError) ?? code;
    }
  }

  const fallbackSnapshot: IMTurnSnapshot = {
    ...snapshot,
    title: redact(snapshot.title),
    diffs: [],
    artifacts: [],
    latestText: "",
    status: outcome === "done" ? "failed" : snapshot.status,
  };
  const suffix = code ? ` (code ${code})` : "";
  const notice = outcome === "aborted"
    ? "Stopped."
    : outcome === "failed"
      ? `Task failed and the full answer could not be delivered${suffix}.`
      : `Task completed, but the full answer could not be delivered${suffix}.`;
  return sendCard(renderFeishuFinalCard(fallbackSnapshot, notice, { showModel }));
}
