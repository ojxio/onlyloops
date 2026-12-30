import { createHash } from "node:crypto";
import { redact } from "./redact.js";

export interface PersonalMentionRef {
  id: string;
  name?: string;
}

export interface PersonalTarget {
  id: string;
  label?: string;
}

export interface PersonalResolvedTarget extends PersonalTarget {
  openChatId?: string;
  kind?: "chat" | "dm";
  organization?: string;
  isBotDm?: boolean;
  isMentionFreeGroup?: boolean;
  ownershipVerified?: boolean;
}

export interface PersonalReplyAnchor {
  openMessageId?: string;
  nativeMessageId?: string;
  rootOpenMessageId?: string;
  rootNativeMessageId?: string;
  threadId?: string;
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
  replyOpenMessageId?: string;
  rootId?: string;
  threadId?: string;
  replyInThread?: boolean;
  clientMessageKey: string;
}

export interface PersonalSendReceipt {
  nativeMessageId?: string;
  messageId?: string;
  clientMessageKey?: string;
  targetId?: string;
  accountId?: string;
  rootId?: string;
  threadId?: string;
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
  jumpUrl?: string;
  error?: string;
  errorCode?: string;
}

export class PersonalSendUnknownError extends Error {
  constructor(
    message: string,
    readonly outcome: PersonalSendOutcome,
  ) {
    super(message);
    this.name = "PersonalSendUnknownError";
  }
}

export interface PersonalTransport {
  accountId?: string;
  getAccountId?(): Promise<string>;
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
  recallMessage?(nativeMessageId: string): Promise<void>;
  verifyReceipt?(query: {
    clientMessageKey?: string;
    nativeMessageId?: string;
    targetId: string;
    accountId: string;
  }): Promise<PersonalSendReceipt | null>;
}

export interface ValidationFailure {
  ok: false;
  error: string;
  errorCode: string;
}

export interface ValidatedDraft {
  ok: true;
  accountId: string;
  resolved: PersonalResolvedTarget;
  text: string;
  redacted: boolean;
  replyTo?: string;
  replyOpenMessageId?: string;
  rootId?: string;
  threadId?: string;
  replyInThread?: boolean;
  mentions?: PersonalMentionRef[];
}

function fail(error: string, errorCode: string): ValidationFailure {
  return { ok: false, error, errorCode };
}

function isAllMention(m: PersonalMentionRef): boolean {
  const id = m.id.trim().toLowerCase();
  const name = (m.name ?? "").trim().toLowerCase();
  return id === "all" || id === "@all" || name === "all" || name === "@all";
}

export function isReceiptVerified(
  receipt: PersonalSendReceipt | null | undefined,
  expected: { accountId: string; targetId: string; clientMessageKey: string },
): receipt is PersonalSendReceipt {
  if (!receipt) return false;
  if (receipt.accountId !== expected.accountId) return false;
  if (receipt.targetId !== expected.targetId) return false;
  const hasNativeId =
    typeof receipt.nativeMessageId === "string" &&
    receipt.nativeMessageId.trim().length > 0;
  const keyMatched =
    Boolean(expected.clientMessageKey) &&
    receipt.clientMessageKey === expected.clientMessageKey;
  return hasNativeId || keyMatched;
}

export function computeDraftKey(parts: {
  sessionId: string;
  turnKey: string;
  accountId: string;
  targetId: string;
  text: string;
  replyTo?: string;
  replyInThread?: boolean;
  mentions?: PersonalMentionRef[];
}): string {
  const mentions = (parts.mentions ?? [])
    .map((m) => [m.id, m.name ?? ""])
    .sort();
  return createHash("sha256")
    .update(
      JSON.stringify([
        parts.sessionId,
        parts.turnKey,
        parts.accountId,
        parts.targetId,
        parts.text,
        parts.replyTo ?? "",
        Boolean(parts.replyInThread),
        mentions,
      ]),
    )
    .digest("hex");
}

async function resolveTargetStep(
  to: string,
  accountId: string,
  deps: {
    transport: PersonalTransport;
    botIds: Set<string>;
    isAutoReplyGroup?: (chatId: string) => boolean;
  },
): Promise<PersonalResolvedTarget | ValidationFailure> {
  if (!deps.transport.resolveTarget) {
    return fail("Target resolver is required for personal sends", "resolver_unavailable");
  }
  const found = await deps.transport.resolveTarget(to, accountId);
  if (Array.isArray(found) && found.length > 1) {
    return fail(
      "Multiple targets matched; specify a unique recipient",
      "target_ambiguous",
    );
  }
  const resolved = Array.isArray(found) ? found[0] : found;
  if (!resolved?.id) {
    return fail("Personal recipient could not be resolved", "target_not_found");
  }
  if (resolved.ownershipVerified !== true) {
    return fail("Target ownership is not verified", "target_unverified");
  }
  if (resolved.isBotDm || deps.botIds.has(resolved.id)) {
    return fail(
      "Sending personal messages directly to this bot is blocked",
      "self_trigger_bot_dm",
    );
  }
  const autoGroup =
    resolved.isMentionFreeGroup ||
    deps.isAutoReplyGroup?.(resolved.id) ||
    Boolean(resolved.openChatId && deps.isAutoReplyGroup?.(resolved.openChatId));
  if (autoGroup) {
    return fail(
      "Sending personal messages to a mention-free auto-reply group is blocked",
      "self_trigger_auto_group",
    );
  }
  return resolved;
}

async function resolveReplyStep(
  replyToInput: string | undefined,
  replyInThreadInput: boolean | undefined,
  resolved: PersonalResolvedTarget,
  accountId: string,
  deps: {
    transport: PersonalTransport;
    botIds: Set<string>;
    isAnchoredBotThread?: (threadId: string) => boolean;
  },
): Promise<
  | { replyTo?: string; rootId?: string; threadId?: string; replyInThread?: boolean }
  | ValidationFailure
> {
  if (!replyToInput) return { replyInThread: replyInThreadInput };
  if (!deps.transport.resolveReply) {
    return fail(
      "Reply resolver is required when replyTo is specified",
      "reply_resolver_unavailable",
    );
  }
  const anchor = await deps.transport.resolveReply(replyToInput, resolved, accountId);
  if (!anchor) {
    return fail("Reply target could not be verified", "reply_not_found");
  }
  if (
    anchor.targetChatId &&
    anchor.targetChatId !== resolved.id &&
    anchor.targetChatId !== resolved.openChatId
  ) {
    return fail("Reply target belongs to a different chat", "reply_cross_chat");
  }
  if (anchor.authorVerified === false) {
    return fail("Reply author could not be verified", "reply_author_unverified");
  }
  if (anchor.mentionsBot || (anchor.authorId && deps.botIds.has(anchor.authorId))) {
    return fail("Replying as owner to this bot is blocked", "self_trigger_reply_bot");
  }
  if (
    anchor.isAnchoredBotThread ||
    (anchor.threadId && deps.isAnchoredBotThread?.(anchor.threadId))
  ) {
    return fail(
      "Replying inside an auto-taken-over bot thread is blocked",
      "self_trigger_anchored_thread",
    );
  }
  const replyOpenMessageId = anchor.openMessageId ?? (replyToInput.startsWith("om_") ? replyToInput : undefined);
  return {
    replyTo: anchor.nativeMessageId ?? anchor.openMessageId ?? replyToInput,
    ...(replyOpenMessageId ? { replyOpenMessageId } : {}),
    rootId: anchor.rootNativeMessageId ?? anchor.rootOpenMessageId,
    threadId: anchor.threadId,
    replyInThread: Boolean(anchor.replyInThread || replyInThreadInput),
  };
}

async function resolveMentionsStep(
  rawMentions: PersonalMentionRef[] | undefined,
  resolved: PersonalResolvedTarget,
  accountId: string,
  deps: { transport: PersonalTransport; botIds: Set<string> },
): Promise<PersonalMentionRef[] | undefined | ValidationFailure> {
  if (!rawMentions?.length) return undefined;
  for (const m of rawMentions) {
    if (isAllMention(m)) {
      return fail("Mentioning @all is blocked", "mention_all_blocked");
    }
    if (deps.botIds.has(m.id)) {
      return fail("Mentioning this bot is blocked", "self_trigger_mention_bot");
    }
  }
  if (!deps.transport.resolveMentions) {
    return rawMentions.map(({ id, name }) => ({ id, ...(name ? { name } : {}) }));
  }
  const resolvedMentions = await deps.transport.resolveMentions(
    rawMentions,
    resolved,
    accountId,
  );
  if (resolvedMentions.length !== rawMentions.length) {
    return fail("One or more mentions could not be resolved", "mention_unresolved");
  }
  for (const m of resolvedMentions) {
    if (isAllMention(m)) {
      return fail("Mentioning @all is blocked", "mention_all_blocked");
    }
    if (m.isBot || deps.botIds.has(m.id)) {
      return fail("Mentioning this bot is blocked", "self_trigger_mention_bot");
    }
  }
  return resolvedMentions.map(({ id, name }) => ({ id, ...(name ? { name } : {}) }));
}

export async function validatePersonalDraft(
  input: {
    accountId?: string;
    ownerActorId?: string;
    to: string;
    text: string;
    replyTo?: string;
    replyInThread?: boolean;
    mentions?: PersonalMentionRef[];
  },
  deps: {
    transport: PersonalTransport;
    configuredAccountId?: string;
    ownerIds?: Set<string>;
    botIds: Set<string>;
    isAutoReplyGroup?: (chatId: string) => boolean;
    isAnchoredBotThread?: (threadId: string) => boolean;
  },
): Promise<ValidatedDraft | ValidationFailure> {
  const ownerActorId = input.ownerActorId?.trim();
  if (!ownerActorId) {
    return fail("Personal sends require a verified owner", "owner_missing");
  }
  if (!deps.ownerIds?.size || !deps.ownerIds.has(ownerActorId)) {
    return fail(
      "Only the verified owner may send personal messages",
      "owner_unauthorized",
    );
  }

  let accountId = (
    input.accountId ??
    deps.configuredAccountId ??
    deps.transport.accountId ??
    ""
  ).trim();
  if (!accountId && deps.transport.getAccountId) {
    try {
      accountId = (await deps.transport.getAccountId()).trim();
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : "account_missing";
      return fail(
        redact(error instanceof Error ? error.message : String(error)),
        code,
      );
    }
  }
  if (!accountId) {
    return fail("Personal account is not configured", "account_missing");
  }
  if (deps.configuredAccountId && input.accountId && input.accountId !== deps.configuredAccountId) {
    return fail("Personal account mismatch", "account_mismatch");
  }

  const resolved = await resolveTargetStep(input.to, accountId, deps);
  if ("ok" in resolved) return resolved;

  const reply = await resolveReplyStep(
    input.replyTo,
    input.replyInThread,
    resolved,
    accountId,
    deps,
  );
  if ("ok" in reply) return reply;

  const mentions = await resolveMentionsStep(input.mentions, resolved, accountId, deps);
  if (mentions && "ok" in mentions) return mentions;

  const safeText = redact(input.text);
  return {
    ok: true,
    accountId,
    resolved,
    text: safeText,
    redacted: safeText !== input.text,
    ...reply,
    mentions,
  };
}
