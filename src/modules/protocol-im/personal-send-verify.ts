import { sha256Hex, type PersonalMentionRef } from "./personal-send-store.js";
import { redact } from "./redact.js";

export type { PersonalMentionRef };

export interface PersonalTarget {
  id: string;
  label?: string;
}

export interface PersonalResolvedTarget extends PersonalTarget {
  openChatId?: string;
  nativeChatId?: string;
  kind?: "chat" | "dm";
  organization?: string;
  isBotDm?: boolean;
  isMentionFreeGroup?: boolean;
  /** Must be explicitly true to pass fail-closed ownership verification. */
  ownershipVerified?: boolean;
}

export interface PersonalReplyAnchor {
  openMessageId?: string;
  nativeMessageId?: string;
  rootOpenMessageId?: string;
  rootNativeMessageId?: string;
  threadId?: string;
  nativeThreadId?: string;
  targetChatId?: string;
  replyInThread?: boolean;
  mentionsBot?: boolean;
  authorId?: string;
  authorVerified?: boolean;
  isAnchoredBotThread?: boolean;
}

export interface PersonalSendRequest {
  accountId: string;
  targetId: string;
  openChatId?: string;
  targetLabel?: string;
  targetOrg?: string;
  targetKind?: "chat" | "dm";
  text: string;
  mentions?: PersonalMentionRef[];
  replyTo?: string;
  rootId?: string;
  threadId?: string;
  replyInThread?: boolean;
  clientMessageKey: string;
}

export interface PersonalSendReceipt {
  nativeMessageId?: string;
  /** Only populated once uniquely paired with an OpenAPI message_id. */
  messageId?: string;
  clientMessageKey?: string;
  targetId?: string;
  accountId?: string;
  rootId?: string;
  threadId?: string;
}

/**
 * Thrown strictly when a transport guarantees the message was NOT sent
 * (e.g., local validation failure or explicit pre-send server rejection).
 * Any other error after invoking `sendAsMe` becomes `unknown`.
 */
export class PersonalSendPreconditionError extends Error {
  constructor(message: string, readonly code = "precondition_rejected") {
    super(message);
    this.name = "PersonalSendPreconditionError";
  }
}

export type PersonalSendOutcomeStatus =
  | "sent"
  | "failed"
  | "unknown"
  | "cancelled"
  | "superseded"
  | "expired";

export interface PersonalSendOutcome extends PersonalSendReceipt {
  status: PersonalSendOutcomeStatus;
  draftId?: string;
  clientMessageKey?: string;
  error?: string;
  errorCode?: string;
}

export class PersonalSendUnknownError extends Error {
  constructor(message: string, readonly outcome: PersonalSendOutcome) {
    super(message);
    this.name = "PersonalSendUnknownError";
  }
}

export interface PersonalTransport {
  accountId?: string;
  accountLabel?: string;
  resolveTarget?(
    to: string,
    accountId: string,
  ): Promise<PersonalResolvedTarget | PersonalResolvedTarget[] | null>;
  resolveReply?(
    replyTo: string,
    target: PersonalResolvedTarget,
    accountId: string,
  ): Promise<PersonalReplyAnchor | null>;
  resolveMentions?(
    mentions: PersonalMentionRef[],
    target: PersonalResolvedTarget,
    accountId: string,
  ): Promise<Array<PersonalMentionRef & { isBot?: boolean }>>;
  sendAsMe(request: PersonalSendRequest): Promise<PersonalSendReceipt>;
  verifyReceipt?(query: {
    clientMessageKey?: string;
    nativeMessageId?: string;
    targetId: string;
    accountId: string;
  }): Promise<PersonalSendReceipt | null>;
}

/**
 * Automatic transition to `sent` requires BOTH exact target/account match AND
 * either a server-assigned `nativeMessageId` or echoed `clientMessageKey`.
 * Text/timestamp heuristics are forbidden.
 */
export function isReceiptVerified(
  receipt: PersonalSendReceipt | null | undefined,
  expected: { accountId: string; targetId: string; clientMessageKey: string },
): receipt is PersonalSendReceipt {
  if (!receipt) return false;
  if (receipt.accountId !== expected.accountId) return false;
  if (receipt.targetId !== expected.targetId) return false;
  const hasNativeId = typeof receipt.nativeMessageId === "string" && receipt.nativeMessageId.trim().length > 0;
  const keyMatched = Boolean(expected.clientMessageKey) && receipt.clientMessageKey === expected.clientMessageKey;
  return hasNativeId || keyMatched;
}

function isAllMention(m: PersonalMentionRef): boolean {
  const id = m.id.trim().toLowerCase();
  const name = (m.name ?? "").trim().toLowerCase();
  return id === "all" || id === "@all" || name === "all" || name === "@all";
}

export function computeDraftKey(input: {
  sessionId: string;
  turnKey: string;
  accountId: string;
  targetId: string;
  text: string;
  replyTo?: string;
  replyInThread?: boolean;
  mentions?: PersonalMentionRef[];
}): string {
  const normalizedMentions = (input.mentions ?? []).map((m) => [m.id, m.name ?? ""]).sort();
  return sha256Hex(JSON.stringify([
    input.sessionId,
    input.turnKey,
    input.accountId,
    input.targetId,
    input.text,
    input.replyTo ?? "",
    Boolean(input.replyInThread),
    normalizedMentions,
  ]));
}

export async function resolveAndVerifyPersonalRequest(
  input: {
    accountId: string;
    to: string;
    text: string;
    mentions?: PersonalMentionRef[];
    replyTo?: string;
    replyInThread?: boolean;
    clientMessageKey: string;
  },
  deps: {
    transport: PersonalTransport;
    botIds: Set<string>;
    isAutoReplyGroup?: (chatId: string) => boolean;
    isAnchoredBotThread?: (threadId: string) => boolean;
  },
): Promise<{ request: PersonalSendRequest; redacted: boolean }> {
  const { transport, botIds } = deps;
  if (!input.accountId.trim()) {
    throw new PersonalSendPreconditionError("Personal account is not configured", "account_missing");
  }
  if (!input.to.trim()) {
    throw new PersonalSendPreconditionError("Personal recipient is required", "target_missing");
  }
  const safeText = redact(input.text);
  const redacted = safeText !== input.text;

  // Target resolution (fail closed on missing, ambiguous, or unverified ownership).
  let resolved: PersonalResolvedTarget | null;
  if (transport.resolveTarget) {
    const found = await transport.resolveTarget(input.to, input.accountId);
    if (Array.isArray(found)) {
      if (found.length === 0) {
        throw new PersonalSendPreconditionError("Personal recipient could not be resolved", "target_not_found");
      }
      if (found.length > 1) {
        throw new PersonalSendPreconditionError("Multiple targets matched; please specify a unique recipient", "target_ambiguous");
      }
      resolved = found[0] ?? null;
    } else {
      resolved = found;
    }
  } else {
    throw new PersonalSendPreconditionError("Target resolver is required for personal sends", "resolver_unavailable");
  }

  if (!resolved?.id) {
    throw new PersonalSendPreconditionError("Personal recipient could not be resolved", "target_not_found");
  }
  if (resolved.ownershipVerified !== true) {
    throw new PersonalSendPreconditionError("Target ownership is not verified for this account", "target_unverified");
  }
  if (resolved.isBotDm || botIds.has(resolved.id)) {
    throw new PersonalSendPreconditionError("Sending personal messages directly to this bot is blocked", "self_trigger_bot_dm");
  }
  if (resolved.isMentionFreeGroup || deps.isAutoReplyGroup?.(resolved.id) || (resolved.openChatId && deps.isAutoReplyGroup?.(resolved.openChatId))) {
    throw new PersonalSendPreconditionError("Sending personal messages to a mention-free auto-reply group is blocked", "self_trigger_auto_group");
  }

  // Reply anchor verification (never degrade a failed reply into a top-level message).
  let replyTo = input.replyTo;
  let rootId: string | undefined;
  let threadId: string | undefined;
  let replyInThread = input.replyInThread;
  if (input.replyTo) {
    if (!transport.resolveReply) {
      throw new PersonalSendPreconditionError("Reply resolver is required when replyTo is specified", "reply_resolver_unavailable");
    }
    const anchor = await transport.resolveReply(input.replyTo, resolved, input.accountId);
    if (!anchor) {
      throw new PersonalSendPreconditionError("Reply target message could not be verified", "reply_not_found");
    }
    if (anchor.targetChatId && anchor.targetChatId !== resolved.id && anchor.targetChatId !== resolved.openChatId) {
      throw new PersonalSendPreconditionError("Reply target belongs to a different chat", "reply_cross_chat");
    }
    if (anchor.authorVerified === false) {
      throw new PersonalSendPreconditionError("Reply target author could not be verified", "reply_author_unverified");
    }
    if (anchor.mentionsBot || (anchor.authorId && botIds.has(anchor.authorId))) {
      throw new PersonalSendPreconditionError("Replying as owner to this bot is blocked to prevent self-triggering", "self_trigger_reply_bot");
    }
    if (anchor.isAnchoredBotThread || (anchor.threadId && deps.isAnchoredBotThread?.(anchor.threadId))) {
      throw new PersonalSendPreconditionError("Replying inside an auto-taken-over bot thread is blocked", "self_trigger_anchored_thread");
    }
    replyTo = anchor.nativeMessageId ?? anchor.openMessageId ?? input.replyTo;
    rootId = rootNativeIdSafe(anchor);
    threadId = anchor.nativeThreadId ?? anchor.threadId;
    replyInThread = anchor.replyInThread ?? Boolean(input.replyInThread);
  }

  // Mentions verification.
  let mentions: PersonalMentionRef[] | undefined;
  if (input.mentions?.length) {
    for (const m of input.mentions) {
      if (isAllMention(m)) {
        throw new PersonalSendPreconditionError("Mentioning @all is blocked for personal sends", "mention_all_blocked");
      }
      if (botIds.has(m.id)) {
        throw new PersonalSendPreconditionError("Mentioning this bot in a personal send is blocked", "self_trigger_mention_bot");
      }
    }
    if (transport.resolveMentions) {
      const resolvedMentions = await transport.resolveMentions(input.mentions, resolved, input.accountId);
      if (resolvedMentions.length !== input.mentions.length) {
        throw new PersonalSendPreconditionError("One or more mentions could not be resolved", "mention_unresolved");
      }
      for (const m of resolvedMentions) {
        if (isAllMention(m)) {
          throw new PersonalSendPreconditionError("Mentioning @all is blocked for personal sends", "mention_all_blocked");
        }
        if (m.isBot || botIds.has(m.id)) {
          throw new PersonalSendPreconditionError("Mentioning this bot in a personal send is blocked", "self_trigger_mention_bot");
        }
      }
      mentions = resolvedMentions.map(({ id, name }) => ({ id, ...(name ? { name } : {}) }));
    } else {
      mentions = input.mentions.map(({ id, name }) => ({ id, ...(name ? { name } : {}) }));
    }
  }

  return {
    redacted,
    request: {
      accountId: input.accountId,
      targetId: resolved.id,
      openChatId: resolved.openChatId,
      targetLabel: resolved.label,
      targetOrg: resolved.organization,
      targetKind: resolved.kind,
      text: safeText,
      mentions,
      replyTo,
      rootId,
      threadId,
      replyInThread,
      clientMessageKey: input.clientMessageKey,
    },
  };
}

// Helper kept pure to preserve root message separation cleanly.
function rootNativeIdSafe(anchor: PersonalReplyAnchor): string | undefined {
  return anchor.rootNativeMessageId ?? anchor.rootOpenMessageId;
}

/**
 * Owner-only confirmation gate for personal Feishu sends.
 * Enforces ephemeral private cards, strict callback binding (draftId + actorId +
 * chatId + openMessageId), no allowlist bypass, durable committing ledger, and
 * fail-closed `unknown` handling for ambiguous delivery outcomes.
 */
