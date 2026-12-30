import { mentionBoundary, trimMentionPrefix } from "./feishu-tokens.js";
import fs from "node:fs";
import path from "node:path";

export interface FeishuInboundMention {
  key?: string;
  id?: string;
  name?: string;
}

const MAX_ANCHOR_ENTRIES = 2000;

/**
 * Check whether an unmentioned message explicitly opens by addressing someone else.
 *
 * When structured `leadingMentions` (extracted from raw Feishu `@_user_N` keys or
 * `post` `at` nodes during parse-once) are provided, routing relies on them directly
 * instead of matching replaced text. Mid-sentence mentions never trigger this.
 */
export function isFeishuAddressedElsewhere(
  rawText: string,
  mentions: FeishuInboundMention[] = [],
  leadingMentions?: ReadonlyArray<FeishuInboundMention>,
): boolean {
  if (leadingMentions !== undefined) return leadingMentions.length > 0;
  if (!mentions.length) return false;
  const trimmed = trimMentionPrefix(rawText);
  if (!trimmed) return false;
  for (const m of mentions) {
    if (m.key) {
      if (trimmed.startsWith(m.key)) {
        const rest = trimmed.slice(m.key.length);
        if (mentionBoundary(rest)) return true;
      }
    }
    if (m.name) {
      const token = m.name.startsWith("@") ? m.name : `@${m.name}`;
      if (trimmed.startsWith(token)) {
        const rest = trimmed.slice(token.length);
        if (mentionBoundary(rest)) return true;
      }
    }
  }
  return false;
}

export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_ANCHOR_ENTRIES): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
    else break;
  }
}

export function addBounded<V>(set: Set<V>, value: V, limit = MAX_ANCHOR_ENTRIES): void {
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
    else break;
  }
}

export interface AnchorLookupMessage {
  chatId: string;
  messageId?: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
}

/**
 * Bounded, optionally persisted mapping from Feishu thread/root/message IDs to session IDs
 * plus known bot-authored message IDs (for context deduplication).
 */
export class FeishuAnchorStore {
  private readonly threadAnchors = new Map<string, string>();
  private readonly rootAnchors = new Map<string, string>();
  private readonly messageAnchors = new Map<string, string>();
  private readonly botMessageIds = new Set<string>();

  constructor(private readonly statePath?: string) {
    this.load();
  }

  private load(): void {
    if (!this.statePath) return;
    try {
      if (!fs.existsSync(this.statePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf-8")) as {
        threadAnchors?: [string, string][];
        rootAnchors?: [string, string][];
        messageAnchors?: [string, string][];
        botMessageIds?: string[];
      };
      for (const [k, v] of parsed.threadAnchors ?? []) setBounded(this.threadAnchors, k, v);
      for (const [k, v] of parsed.rootAnchors ?? []) setBounded(this.rootAnchors, k, v);
      for (const [k, v] of parsed.messageAnchors ?? []) setBounded(this.messageAnchors, k, v);
      for (const id of parsed.botMessageIds ?? []) addBounded(this.botMessageIds, id);
    } catch {
      /* best effort */
    }
  }

  private save(): void {
    if (!this.statePath) return;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const payload = JSON.stringify({
        threadAnchors: [...this.threadAnchors.entries()],
        rootAnchors: [...this.rootAnchors.entries()],
        messageAnchors: [...this.messageAnchors.entries()],
        botMessageIds: [...this.botMessageIds.values()],
      });
      const tmp = `${this.statePath}.tmp`;
      fs.writeFileSync(tmp, payload, "utf-8");
      fs.renameSync(tmp, this.statePath);
    } catch {
      /* best effort */
    }
  }

  resolveSessionId(msg: AnchorLookupMessage): string | undefined {
    if (msg.threadId) {
      const byThread = this.threadAnchors.get(`${msg.chatId}:${msg.threadId}`);
      if (byThread) return byThread;
    }
    if (msg.rootId) {
      const byRoot = this.rootAnchors.get(`${msg.chatId}:${msg.rootId}`) ?? this.messageAnchors.get(msg.rootId);
      if (byRoot) return byRoot;
    }
    if (msg.parentId) {
      const byParent = this.messageAnchors.get(msg.parentId);
      if (byParent) return byParent;
    }
    return undefined;
  }

  bind(
    sessionId: string,
    msg: Pick<AnchorLookupMessage, "chatId" | "messageId" | "threadId" | "rootId">,
    replyInThread?: boolean,
  ): void {
    let changed = false;
    if (msg.messageId) {
      setBounded(this.messageAnchors, msg.messageId, sessionId);
      changed = true;
    }
    if (msg.threadId) {
      setBounded(this.threadAnchors, `${msg.chatId}:${msg.threadId}`, sessionId);
      changed = true;
    }
    if (msg.rootId) {
      setBounded(this.rootAnchors, `${msg.chatId}:${msg.rootId}`, sessionId);
      changed = true;
    }
    if (!msg.threadId && !msg.rootId && replyInThread && msg.messageId) {
      setBounded(this.rootAnchors, `${msg.chatId}:${msg.messageId}`, sessionId);
      changed = true;
    }
    if (changed) this.save();
  }

  recordBotMessage(sessionId: string, messageId?: string): void {
    if (!messageId) return;
    setBounded(this.messageAnchors, messageId, sessionId);
    addBounded(this.botMessageIds, messageId);
    this.save();
  }

  isBotMessage(messageId: string): boolean {
    return this.botMessageIds.has(messageId);
  }

  isAnchoredThread(threadId: string, chatId?: string): boolean {
    if (chatId) {
      return this.threadAnchors.has(`${chatId}:${threadId}`) || this.rootAnchors.has(`${chatId}:${threadId}`);
    }
    const suffix = `:${threadId}`;
    for (const k of this.threadAnchors.keys()) if (k.endsWith(suffix)) return true;
    for (const k of this.rootAnchors.keys()) if (k.endsWith(suffix)) return true;
    return false;
  }
}
