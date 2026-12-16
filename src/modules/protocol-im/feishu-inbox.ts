import { addBounded, isFeishuAddressedElsewhere, type FeishuInboundMention } from "./feishu-anchors.js";
import { isSupportedFeishuInboundKind, type ParsedFeishuInboundEvent } from "./peer-message.js";

export interface FeishuMessage {
  chatId: string;
  chatType?: "group" | "p2p";
  messageType?: "text" | "post" | "image" | "interactive";
  threadId?: string;
  messageId?: string;
  parentId?: string;
  rootId?: string;
  mentioned?: boolean;
  mentions?: FeishuInboundMention[];
  leadingMentions?: FeishuInboundMention[];
  /** Original post body, before removing leading mentions or adding the title. */
  bodyText?: string;
  /** Post body without its display title. */
  commandText?: string;
  /** Raw pre-strip text (used for leading-mention admission checks). */
  rawText?: string;
  /** Image keys extracted from `image` or `post` messages (wired to the existing multimodal module). */
  imageKeys?: string[];
  text: string;
  senderId?: string;
  senderType?: ParsedFeishuInboundEvent["senderType"];
}

/** Adapt the wire parser's facts without rebuilding the body from rendered text. */
export function fromParsedEvent(parsed: ParsedFeishuInboundEvent, botIds: ReadonlySet<string>): FeishuMessage | undefined {
  if (!isSupportedFeishuInboundKind(parsed.kind) || (parsed.isCard && parsed.isProgress)) return;
  const mentionedSelf = parsed.mentions.some(m => Boolean(m.id && botIds.has(m.id)));
  const botSender = parsed.senderType === "bot" || (botIds.size > 0 && parsed.senderType === "app");
  if ((botSender && !mentionedSelf) || botIds.has(parsed.senderId)) return;
  return {
    chatId: parsed.chatId,
    ...(parsed.chatType ? { chatType: parsed.chatType } : {}),
    ...(parsed.kind !== "text" ? { messageType: parsed.kind } : {}),
    threadId: parsed.threadId,
    messageId: parsed.messageId,
    ...(parsed.parentId ? { parentId: parsed.parentId } : {}),
    ...(parsed.rootId ? { rootId: parsed.rootId } : {}),
    ...(mentionedSelf ? { mentioned: true } : {}),
    ...(parsed.mentions.length > 0 ? { mentions: parsed.mentions } : {}),
    // An explicit empty list distinguishes interior keys from literal leading names.
    ...(parsed.leadingMentions.length || parsed.mentions.some(m => m.key && parsed.rawText.includes(m.key))
      ? { leadingMentions: parsed.leadingMentions } : {}),
    ...(parsed.rawText && parsed.rawText !== parsed.text ? { rawText: parsed.rawText } : {}),
    ...(parsed.kind === "post" ? { commandText: parsed.commandText, bodyText: parsed.bodyText } : {}),
    ...(parsed.imageKeys.length > 0 ? { imageKeys: parsed.imageKeys } : {}),
    senderId: parsed.senderId,
    senderType: parsed.senderType,
    text: parsed.text,
  };
}

// The long-lived source can hand a message to a hot-loaded copy of this module.
// Only immutable, in-process deliveries retain the fact. JSON and spreads go through admission again.
const elsewhere = Symbol.for("onlyloops.feishu.elsewhere.v1");
export type AdmittedMessage = FeishuMessage & { readonly [elsewhere]: boolean };

export function isElsewhere(msg: AdmittedMessage): boolean {
  return msg[elsewhere];
}

function normalize(msg: FeishuMessage): AdmittedMessage | undefined {
  if (Object.isFrozen(msg) && elsewhere in msg && typeof msg[elsewhere] === "boolean") return msg as AdmittedMessage;
  const body = msg.bodyText ?? msg.rawText ?? msg.text;
  const command = (msg.commandText ?? msg.text).trimStart().startsWith("/");
  // Legacy titled posts may have lost the mention positions. Never infer a
  // command target by slicing a rendered title from the display string.
  const uncertain = msg.messageType === "post" && msg.bodyText === undefined &&
    msg.leadingMentions === undefined && Boolean(msg.mentions?.length) && command;
  const foreign = msg.chatType !== "p2p" && !msg.mentioned &&
    (uncertain || isFeishuAddressedElsewhere(body, msg.mentions, msg.leadingMentions));
  if (foreign && command) return undefined;
  return Object.freeze(Object.defineProperty({ ...msg }, elsewhere, { value: foreign })) as AdmittedMessage;
}

type Admission = { status: "accepted"; message: AdmittedMessage }
  | { status: "ignored"; reason: "duplicate" | "addressed_elsewhere" };

function messageKey(chatId: unknown, messageId: unknown): string | undefined {
  if (typeof chatId !== "string" || typeof messageId !== "string" || !messageId) return;
  return JSON.stringify([chatId, messageId]);
}

/** One synchronous claim per chat/message before any host callback or async wiring. */
export class FeishuInbox {
  private readonly seen = new Set<string>();

  // A read-only fast path for redeliveries. Only claim after authorization.
  seenMessage(chatId: unknown, messageId: unknown): boolean {
    const key = messageKey(chatId, messageId);
    return key !== undefined && this.seen.has(key);
  }

  claim({ chatId, messageId }: Pick<FeishuMessage, "chatId" | "messageId">): boolean {
    const key = messageKey(chatId, messageId);
    if (!key) return true;
    if (this.seen.has(key)) return false;
    addBounded(this.seen, key, 1024);
    return true;
  }

  admit(input: FeishuMessage): Admission {
    if (!this.claim(input)) return { status: "ignored", reason: "duplicate" };
    const message = normalize(input);
    if (!message) return { status: "ignored", reason: "addressed_elsewhere" };
    return { status: "accepted", message };
  }
}
