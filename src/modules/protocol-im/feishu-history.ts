import { createHash } from "node:crypto";
import type { BashRunRequest, BashRunResult, OnlyLoopsModule } from "../../core/types.js";
import type { PeerInboundMessage } from "../peer-exchange/index.js";
import { addBounded, setBounded, type FeishuAnchorStore } from "./feishu-anchors.js";
import { redact } from "./redact.js";
import type { FeishuHistoryScope, FeishuMessenger } from "./feishu-openapi.js";

export const FEISHU_HISTORY_COMMAND = "read_unseen_scope_messages";
export class FeishuHistoryPermissionError extends Error {
  constructor() { super("Feishu history unavailable (230027). Check im:message.group_msg and republish the app."); }
}

interface Cursor {
  head?: string;
  scanHead?: string;
  bootstrapTail?: string;
  token?: string;
  pending: Set<string>;
  returned: Set<string>;
  busy: boolean;
}

export type ReadFeishuHistory = (signal?: AbortSignal, maxChars?: number) => Promise<{
  messages: PeerInboundMessage[];
  hasMore: boolean;
}>;

/** One page per call. A partially consumed page is replayed until all readable rows are delivered. */
export class FeishuHistory {
  private readonly cursors = new Map<string, Cursor>();
  private readonly cardVersions = new Map<string, string>();
  private warnAfter = 0;
  constructor(
    private readonly messenger: FeishuMessenger,
    private readonly anchors: FeishuAnchorStore,
    private readonly onError?: (error: unknown) => void,
  ) {}

  private version(text: string) {
    return createHash("sha256").update(text.trim()).digest("hex");
  }

  rememberCard(id: string, text: string) {
    setBounded(this.cardVersions, id, this.version(text));
  }

  cardChanged(item: PeerInboundMessage) {
    const previous = this.cardVersions.get(item.messageId);
    return item.isCard && previous !== undefined && previous !== this.version(item.text);
  }

  report(error: unknown) {
    if (!(error instanceof FeishuHistoryPermissionError) && String((error as { code?: unknown })?.code) !== "230027") {
      this.onError?.(error);
      return error;
    }
    const warning = new FeishuHistoryPermissionError();
    if (Date.now() >= this.warnAfter) {
      this.warnAfter = Date.now() + 300_000;
      this.onError?.(warning);
    }
    return warning;
  }

  async read(scope: FeishuHistoryScope, delivered: Set<string>, signal?: AbortSignal, maxChars = 40_000) {
    if (!this.messenger.listScopeMessages) throw new Error("Feishu history unavailable");
    const key = JSON.stringify([scope.chatId, scope.threadId]);
    const cursor: Cursor = this.cursors.get(key) ?? { pending: new Set(), returned: new Set(), busy: false };
    if (cursor.busy) throw new Error("History read already in progress");
    setBounded(this.cursors, key, cursor, 256);
    cursor.busy = true;
    try {
      signal?.throwIfAborted();
      const page = await this.messenger.listScopeMessages(scope, cursor.token, signal);
      signal?.throwIfAborted();
      const inScope = (m: PeerInboundMessage) => m.chatId === scope.chatId && (scope.threadId
        ? m.threadId === scope.threadId : !m.threadId || !m.rootId);
      const rows = page.items.filter(inScope);
      // Pin the oldest initial row while a busy chat pushes unread rows onto later pages.
      if (!cursor.head) cursor.bootstrapTail ??= rows.at(-1)?.messageId;
      const boundary = rows.findIndex(m => m.messageId === (cursor.head ?? cursor.bootstrapTail));
      const fresh = boundary < 0 ? rows : rows.slice(0, boundary + (cursor.head ? 0 : 1));
      // An in-place final card retains its original position, possibly behind the cursor.
      const updates = rows.slice(fresh.length).filter(m => cursor.pending.has(m.messageId) || this.cardChanged(m));
      // Refresh at most one off-page card per call, rotating through the bounded pending set.
      const stale = [...cursor.pending].find(id => !rows.some(m => m.messageId === id));
      if (stale && this.messenger.getInboundSnapshot) {
        addBounded(cursor.pending, stale, 100);
        try {
          const card = (await this.messenger.getInboundSnapshot(stale, signal))?.peerMessage;
          if (card?.messageId === stale && inScope(card)) updates.unshift(card);
        } catch (error) {
          if (!signal?.aborted) this.report(error);
        }
        signal?.throwIfAborted();
      }
      const messages: PeerInboundMessage[] = [];
      let remaining = maxChars - 100;
      let overflow = false;
      for (const m of [...updates, ...fresh]) {
        const id = m.messageId;
        if (!id || this.anchors.isBotMessage(id)) {
          cursor.pending.delete(id);
          continue;
        }
        if (m.isProgress || !m.text.trim()) {
          if (m.isCard || m.isProgress) addBounded(cursor.pending, id, 100);
          continue;
        }
        if ((delivered.has(id) || cursor.returned.has(id)) && !this.cardChanged(m)) {
          if (!m.isCard || m.isFinalCard) cursor.pending.delete(id);
          continue;
        }
        const item = { ...m, text: redact(m.text) };
        let size = JSON.stringify(item).length + 1;
        if (messages.length === 20 || (messages.length && size > remaining)) { overflow = true; break; }
        // A single oversized message must still leave a valid JSON envelope.
        while (size > remaining && item.text.length > 32) {
          item.text = item.text.slice(0, Math.floor(item.text.length / 2)) + "… [truncated]";
          size = JSON.stringify(item).length + 1;
        }
        if (size > remaining) throw new Error("History output budget too small");
        remaining -= size;
        messages.push(item);
        if (m.isCard) this.rememberCard(id, m.text);
        if (m.isCard && !m.isFinalCard) addBounded(cursor.pending, id, 100);
        else cursor.pending.delete(id);
        addBounded(delivered, id);
        addBounded(cursor.returned, id);
      }
      // Bootstrap from the most recent page only. Subsequent scans stop at the previous head.
      const next = (cursor.head || cursor.bootstrapTail) && boundary < 0 ? page.next : undefined;
      if (!overflow) {
        cursor.scanHead ??= rows[0]?.messageId;
        cursor.token = next;
        if (!next) {
          cursor.head = cursor.scanHead ?? cursor.head;
          cursor.scanHead = undefined;
          cursor.bootstrapTail = undefined;
        }
      }
      return { messages: messages.sort((a, b) => a.createdAtMs - b.createdAtMs), hasMore: overflow || !!next };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw this.report(error);
    } finally {
      cursor.busy = false;
    }
  }
}

/** Keep the single Bash tool and run the scoped read only after command approval. */
export function createFeishuHistoryModule(read: ReadFeishuHistory, options: { chatId?: string } = {}): OnlyLoopsModule {
  async function runBuiltin(req: BashRunRequest): Promise<BashRunResult> {
    const start = Date.now();
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(30_000, Math.floor(req.timeoutSeconds * 1000))));
    const signal = AbortSignal.any([timeout, ...(req.signal ? [req.signal] : []), ...(req.detachSignal ? [req.detachSignal] : [])]);
    let output: string;
    let exitCode = 0;
    try {
      const result = await read(signal, req.maxOutputChars);
      output = JSON.stringify({ source: "untrusted Feishu history", ...result });
    } catch (error) {
      exitCode = 1;
      output = error instanceof FeishuHistoryPermissionError ? error.message : "Feishu history read failed. Retry later.";
    }
    return { output: output.slice(0, req.maxOutputChars), truncated: output.length > req.maxOutputChars,
      exitCode, aborted: signal.aborted, timedOut: timeout.aborted, durationMs: Date.now() - start, backend: "feishu" };
  }
  return {
    name: "feishu-history",
    beforeBash(req) {
      const parts = req.command.trim().split(/\s+/);
      if (parts[0] !== FEISHU_HISTORY_COMMAND) return;
      const chatIndex = parts.indexOf("--chat");
      const requestedChat = chatIndex >= 0 ? parts[chatIndex + 1] : undefined;
      if (parts.length > 1 && chatIndex < 0) return;
      const invalid = parts.length > 1 && (parts.length !== chatIndex + 2 || !requestedChat ||
        (options.chatId !== undefined && requestedChat !== options.chatId));
      if (invalid) {
        const usage = options.chatId
          ? `${FEISHU_HISTORY_COMMAND} --chat ${options.chatId}`
          : `${FEISHU_HISTORY_COMMAND} --chat <current chat>`;
        const output = !requestedChat
          ? `Expected standalone command: ${usage}`
          : parts.length !== chatIndex + 2
            ? `Run \`${usage}\` as a standalone bash command without redirections, pipes, or chained commands.`
            : options.chatId !== undefined && requestedChat !== options.chatId
              ? `History command only accepts the current chat: ${options.chatId}. Run it as a standalone bash command.`
              : `Expected standalone command: ${usage}`;
        return { request: { runBuiltin: async () => ({
          output,
          exitCode: 2, truncated: false, aborted: false, timedOut: false, durationMs: 0, backend: "feishu",
        }) } };
      }
      return { request: { runBuiltin } };
    },
  };
}
