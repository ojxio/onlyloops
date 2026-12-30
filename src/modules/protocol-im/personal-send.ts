import { createHash, randomUUID } from "node:crypto";
import type { FeishuMessenger } from "./feishu-openapi.js";
import type { IMLocale } from "./i18n.js";
import { PersonalSendDefiniteError } from "./personal-gateway-transport.js";
import { renderFeishuPersonalSendCard } from "./personal-send-cards.js";
import type { PersonalSendLedger } from "./personal-send-ledger.js";
import type { IMCallbackAction } from "./primitives.js";
import { redact } from "./redact.js";

export interface PersonalMentionRef { id: string; name?: string }
export interface PersonalTarget { id: string; label?: string }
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
export class PersonalSendUnknownError extends Error {
  constructor(message: string, readonly outcome: PersonalSendOutcome) {
    super(message);
    this.name = "PersonalSendUnknownError";
  }
}
export interface PersonalTransport {
  accountId?: string;
  getAccountId?(): Promise<string>;
  accountLabel?: string;
  resolveTarget?(to: string, accountId: string): Promise<PersonalResolvedTarget | PersonalResolvedTarget[] | null>;
  resolveReply?(replyTo: string, target: PersonalResolvedTarget, accountId: string): Promise<PersonalReplyAnchor | null>;
  resolveMentions?(mentions: PersonalMentionRef[], target: PersonalResolvedTarget, accountId: string): Promise<Array<PersonalMentionRef & { isBot?: boolean }>>;
  sendAsMe(request: PersonalSendRequest): Promise<PersonalSendReceipt>;
  recallMessage?(nativeMessageId: string): Promise<void>;
  verifyReceipt?(query: { clientMessageKey?: string; nativeMessageId?: string; targetId: string; accountId: string }): Promise<PersonalSendReceipt | null>;
}
export interface PersonalDraftRequest {
  sessionId: string;
  turnKey?: string;
  accountId?: string;
  ownerActorId?: string;
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  to: string;
  text: string;
  mentions?: PersonalMentionRef[];
  replyTo?: string;
  replyInThread?: boolean;
  requireConfirmation?: boolean;
  signal?: AbortSignal;
}
export type PersonalSendOutcomeStatus = "sent" | "failed" | "unknown" | "cancelled" | "superseded" | "expired";
export interface PersonalSendOutcome extends PersonalSendReceipt {
  status: PersonalSendOutcomeStatus;
  draftId?: string;
  error?: string;
  errorCode?: string;
}
export interface PersonalDraftStartResult {
  status: "pending" | "replayed" | "unknown" | "failed";
  draftId?: string;
  reused?: boolean;
  cardMessageId?: string;
  targetId?: string;
  targetLabel?: string;
  redacted?: boolean;
  error?: string;
  errorCode?: string;
}
export type PersonalDecisionAction = Extract<IMCallbackAction, { draftId: string }>;

interface DraftSlot {
  draftId: string;
  draftKey: string;
  ownerActorId: string;
  accountId: string;
  confirmChatId: string;
  openMessageId?: string;
  request: PersonalSendRequest;
  redacted: boolean;
  active: boolean;
  cancel(status: "cancelled" | "superseded" | "expired"): Promise<void>;
  decide(action: PersonalDecisionAction): Promise<void>;
  result: Promise<PersonalSendOutcome>;
}

export interface PersonalSendGateOptions {
  personalTransport: PersonalTransport;
  messenger: FeishuMessenger;
  accountId?: string;
  accountLabel?: string;
  ownerIds?: string[];
  botIds?: string[];
  ledger?: PersonalSendLedger;
  locale?: IMLocale | string;
  timeoutMs?: number;
  sendTimeoutMs?: number;
  isAutoReplyGroup?(chatId: string): boolean;
  isAnchoredBotThread?(threadId: string): boolean;
  onError?(error: unknown): void;
}

const MAX_ECHO_IDS = 1024;
const DEFAULT_CONFIRM_TIMEOUT_MS = 120_000;
const DEFAULT_SEND_TIMEOUT_MS = 30_000;

function addEcho(set: Set<string>, id?: string): void {
  if (!id) return;
  if (set.has(id)) set.delete(id);
  else if (set.size >= MAX_ECHO_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(id);
}

function isEphemeralMessenger(m: FeishuMessenger): m is FeishuMessenger & {
  sendEphemeralCard: NonNullable<FeishuMessenger["sendEphemeralCard"]>;
  deleteEphemeralCard: NonNullable<FeishuMessenger["deleteEphemeralCard"]>;
} {
  return typeof m.sendEphemeralCard === "function" && typeof m.deleteEphemeralCard === "function";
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
  if (!receipt || receipt.accountId !== expected.accountId || receipt.targetId !== expected.targetId) return false;
  const hasNativeId = typeof receipt.nativeMessageId === "string" && receipt.nativeMessageId.trim().length > 0;
  const keyMatched = Boolean(expected.clientMessageKey) && receipt.clientMessageKey === expected.clientMessageKey;
  return hasNativeId || keyMatched;
}

function computeDraftKey(parts: {
  sessionId: string; turnKey: string; accountId: string; targetId: string;
  text: string; replyTo?: string; replyInThread?: boolean; mentions?: PersonalMentionRef[];
}): string {
  const mentions = (parts.mentions ?? []).map((m) => [m.id, m.name ?? ""]).sort();
  return createHash("sha256").update(JSON.stringify([
    parts.sessionId, parts.turnKey, parts.accountId, parts.targetId,
    parts.text, parts.replyTo ?? "", Boolean(parts.replyInThread), mentions,
  ])).digest("hex");
}

/**
 * Owner-only ephemeral confirmation gate for native Feishu personal sends.
 * Enforces strict callback binding `(draftId, actorId, chatId, cardMessageId)`,
 * disables allowlist bypass, invalidates buttons before transport calls, and
 * treats any post-dispatch ambiguity as `unknown` (never retry or bot fallback).
 */
export class PersonalSendGate {
  private readonly pendingBySession = new Map<string, DraftSlot>();
  private readonly drafts = new Map<string, DraftSlot>();
  private readonly echoIds = new Set<string>();
  private readonly botIds: Set<string>;
  private readonly ownerIds?: Set<string>;
  private readonly inFlight = new Set<Promise<unknown>>();
  private accepting = true;

  constructor(private readonly options: PersonalSendGateOptions) {
    this.botIds = new Set(options.botIds ?? []);
    this.ownerIds = options.ownerIds?.length ? new Set(options.ownerIds) : undefined;
    options.ledger?.recoverOnStartup();
  }

  isOwnPersonalEcho(messageId?: string): boolean {
    return Boolean(messageId && (this.echoIds.has(messageId) || this.options.ledger?.hasEcho(messageId)));
  }
  recordSentEcho(receipt: { nativeMessageId?: string; messageId?: string }): void {
    addEcho(this.echoIds, receipt.nativeMessageId);
    addEcho(this.echoIds, receipt.messageId);
    this.options.ledger?.addEcho(receipt.nativeMessageId);
    this.options.ledger?.addEcho(receipt.messageId);
  }
  isPersonalTargetAllowlisted(_id: string): boolean { return false; }
  revokePersonalTargetAllowlist(_id: string): boolean { return false; }
  listPersonalTargetAllowlist(): string[] { return []; }

  stopAccepting(): void { this.accepting = false; }
  async drain(): Promise<void> {
    this.accepting = false;
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }
  cancelSession(sessionId: string): void {
    const slot = this.pendingBySession.get(sessionId);
    if (slot) void slot.cancel("cancelled");
  }
  private track<T>(p: Promise<T>): Promise<T> {
    this.inFlight.add(p);
    return p.finally(() => { this.inFlight.delete(p); });
  }

  private async replaceEphemeralCard(slot: DraftSlot, outcome: PersonalSendOutcome): Promise<void> {
    const { messenger } = this.options;
    if (!isEphemeralMessenger(messenger)) return;
    if (slot.openMessageId) {
      try { await messenger.deleteEphemeralCard(slot.openMessageId); } catch (e) { this.options.onError?.(e); }
      slot.openMessageId = undefined;
    }
    try {
      const card = renderFeishuPersonalSendCard({
        draftId: slot.draftId,
        accountId: slot.accountId,
        accountLabel: this.options.accountLabel ?? this.options.personalTransport.accountLabel,
        targetId: slot.request.targetId,
        targetLabel: slot.request.targetLabel,
        targetOrg: slot.request.targetOrg,
        targetKind: slot.request.targetKind,
        mentions: slot.request.mentions,
        replyTo: slot.request.replyTo,
        rootId: slot.request.rootId,
        threadId: slot.request.threadId,
        replyInThread: slot.request.replyInThread,
        text: slot.request.text,
        redacted: slot.redacted,
        status: outcome.status,
        nativeMessageId: outcome.nativeMessageId,
        messageId: outcome.messageId,
        error: outcome.error,
        locale: this.options.locale,
      });
      await messenger.sendEphemeralCard(slot.confirmChatId, slot.ownerActorId, card);
    } catch (e) { this.options.onError?.(e); }
  }

  async handleAction(action: PersonalDecisionAction): Promise<boolean> {
    if (action.kind === "personal_send_allowlist") return false;
    const slot = this.drafts.get(action.draftId);
    if (!slot || !slot.active) return false;
    if (!action.actorId || action.actorId !== slot.ownerActorId) return false;
    if (!action.chatId || action.chatId !== slot.confirmChatId) return false;
    if (!action.cardMessageId || !slot.openMessageId || action.cardMessageId !== slot.openMessageId) return false;
    await slot.decide(action);
    return true;
  }

  async draft(input: PersonalDraftRequest): Promise<PersonalDraftStartResult & { outcome?: Promise<PersonalSendOutcome> }> {
    if (!this.accepting) return { status: "failed", error: "Personal send gate is draining", errorCode: "draining" };
    if (input.signal?.aborted) return { status: "failed", error: "Draft cancelled", errorCode: "cancelled" };
    const { messenger, personalTransport } = this.options;
    if (!isEphemeralMessenger(messenger)) {
      return { status: "failed", error: "Private confirmation cards require Feishu ephemeral messaging", errorCode: "ephemeral_unavailable" };
    }
    const ownerActorId = input.ownerActorId?.trim();
    if (!ownerActorId) return { status: "failed", error: "Personal sends require a verified owner", errorCode: "owner_missing" };
    if (!this.ownerIds?.size || !this.ownerIds.has(ownerActorId)) {
      return { status: "failed", error: "Only the verified owner may send personal messages", errorCode: "owner_unauthorized" };
    }
    let resolvedAccount = (input.accountId ?? this.options.accountId ?? personalTransport.accountId ?? "").trim();
    if (!resolvedAccount && personalTransport.getAccountId) {
      try { resolvedAccount = (await personalTransport.getAccountId()).trim(); }
      catch (e) {
        return {
          status: "failed",
          error: redact(e instanceof Error ? e.message : String(e)),
          errorCode: e instanceof PersonalSendDefiniteError ? e.code : "account_missing",
        };
      }
    }
    const accountId = resolvedAccount;
    if (!accountId) return { status: "failed", error: "Personal account is not configured", errorCode: "account_missing" };
    if (this.options.accountId && input.accountId && input.accountId !== this.options.accountId) {
      return { status: "failed", error: "Personal account mismatch", errorCode: "account_mismatch" };
    }
    if (!personalTransport.resolveTarget) {
      return { status: "failed", error: "Target resolver is required for personal sends", errorCode: "resolver_unavailable" };
    }

    const found = await personalTransport.resolveTarget(input.to, accountId);
    const resolved = Array.isArray(found) ? (found.length === 1 ? found[0] : undefined) : found;
    if (Array.isArray(found) && found.length > 1) {
      return { status: "failed", error: "Multiple targets matched; specify a unique recipient", errorCode: "target_ambiguous" };
    }
    if (!resolved?.id) return { status: "failed", error: "Personal recipient could not be resolved", errorCode: "target_not_found" };
    if (resolved.ownershipVerified !== true) {
      return { status: "failed", error: "Target ownership is not verified", errorCode: "target_unverified" };
    }
    if (resolved.isBotDm || this.botIds.has(resolved.id)) {
      return { status: "failed", error: "Sending personal messages directly to this bot is blocked", errorCode: "self_trigger_bot_dm" };
    }
    if (resolved.isMentionFreeGroup || this.options.isAutoReplyGroup?.(resolved.id) || (resolved.openChatId && this.options.isAutoReplyGroup?.(resolved.openChatId))) {
      return { status: "failed", error: "Sending personal messages to a mention-free auto-reply group is blocked", errorCode: "self_trigger_auto_group" };
    }

    let replyTo = input.replyTo;
    let rootId: string | undefined;
    let threadId: string | undefined;
    let replyInThread = input.replyInThread;
    if (input.replyTo) {
      if (!personalTransport.resolveReply) {
        return { status: "failed", error: "Reply resolver is required when replyTo is specified", errorCode: "reply_resolver_unavailable" };
      }
      const anchor = await personalTransport.resolveReply(input.replyTo, resolved, accountId);
      if (!anchor) return { status: "failed", error: "Reply target could not be verified", errorCode: "reply_not_found" };
      if (anchor.targetChatId && anchor.targetChatId !== resolved.id && anchor.targetChatId !== resolved.openChatId) {
        return { status: "failed", error: "Reply target belongs to a different chat", errorCode: "reply_cross_chat" };
      }
      if (anchor.authorVerified === false) return { status: "failed", error: "Reply author could not be verified", errorCode: "reply_author_unverified" };
      if (anchor.mentionsBot || (anchor.authorId && this.botIds.has(anchor.authorId))) {
        return { status: "failed", error: "Replying as owner to this bot is blocked", errorCode: "self_trigger_reply_bot" };
      }
      if (anchor.isAnchoredBotThread || (anchor.threadId && this.options.isAnchoredBotThread?.(anchor.threadId))) {
        return { status: "failed", error: "Replying inside an auto-taken-over bot thread is blocked", errorCode: "self_trigger_anchored_thread" };
      }
      replyTo = anchor.nativeMessageId ?? anchor.openMessageId ?? input.replyTo;
      rootId = anchor.rootNativeMessageId ?? anchor.rootOpenMessageId;
      threadId = anchor.threadId;
      replyInThread = anchor.replyInThread ?? Boolean(input.replyInThread);
    }

    let mentions: PersonalMentionRef[] | undefined;
    if (input.mentions?.length) {
      for (const m of input.mentions) {
        if (isAllMention(m)) return { status: "failed", error: "Mentioning @all is blocked", errorCode: "mention_all_blocked" };
        if (this.botIds.has(m.id)) return { status: "failed", error: "Mentioning this bot is blocked", errorCode: "self_trigger_mention_bot" };
      }
      if (personalTransport.resolveMentions) {
        const resMentions = await personalTransport.resolveMentions(input.mentions, resolved, accountId);
        if (resMentions.length !== input.mentions.length) {
          return { status: "failed", error: "One or more mentions could not be resolved", errorCode: "mention_unresolved" };
        }
        for (const m of resMentions) {
          if (isAllMention(m)) return { status: "failed", error: "Mentioning @all is blocked", errorCode: "mention_all_blocked" };
          if (m.isBot || this.botIds.has(m.id)) return { status: "failed", error: "Mentioning this bot is blocked", errorCode: "self_trigger_mention_bot" };
        }
        mentions = resMentions.map(({ id, name }) => ({ id, ...(name ? { name } : {}) }));
      } else {
        mentions = input.mentions.map(({ id, name }) => ({ id, ...(name ? { name } : {}) }));
      }
    }

    const safeText = redact(input.text);
    const redacted = safeText !== input.text;
    const clientMessageKey = `cmk_${randomUUID()}`;
    const draftKey = computeDraftKey({
      sessionId: input.sessionId,
      turnKey: input.turnKey ?? input.replyToMessageId ?? input.sessionId,
      accountId,
      targetId: resolved.id,
      text: safeText,
      replyTo,
      replyInThread,
      mentions,
    });

    const durable = this.options.ledger?.findByKey(draftKey);
    if (durable && (durable.status === "sent" || durable.status === "committing" || durable.status === "unknown")) {
      const outcomeStatus = durable.status === "sent" ? "sent" : "unknown";
      const errorCode = outcomeStatus === "unknown" ? (durable.errorCode ?? "durable_unresolved") : undefined;
      return {
        status: outcomeStatus === "sent" ? "replayed" : "unknown",
        draftId: durable.draftId, reused: true, targetId: durable.targetId, errorCode,
        outcome: Promise.resolve({
          status: outcomeStatus, draftId: durable.draftId, targetId: durable.targetId, accountId: durable.accountId,
          nativeMessageId: durable.nativeMessageId, messageId: durable.messageId, clientMessageKey: durable.clientMessageKey, errorCode,
        }),
      };
    }

    const existing = this.pendingBySession.get(input.sessionId);
    if (existing && existing.active && existing.draftKey === draftKey && existing.openMessageId) {
      return {
        status: "pending", draftId: existing.draftId, reused: true, cardMessageId: existing.openMessageId,
        targetId: existing.request.targetId, targetLabel: existing.request.targetLabel, redacted: existing.redacted, outcome: existing.result,
      };
    }
    if (existing) await existing.cancel("superseded");

    const draftId = `pd_${randomUUID()}`;
    const request: PersonalSendRequest = {
      accountId, targetId: resolved.id, openChatId: resolved.openChatId,
      targetLabel: resolved.label, targetOrg: resolved.organization, targetKind: resolved.kind,
      text: safeText, mentions, replyTo, rootId, threadId, replyInThread, clientMessageKey,
    };

    let card;
    try {
      card = renderFeishuPersonalSendCard({
        draftId, accountId, accountLabel: this.options.accountLabel ?? personalTransport.accountLabel,
        targetId: request.targetId, targetLabel: request.targetLabel, targetOrg: request.targetOrg, targetKind: request.targetKind,
        mentions, replyTo, rootId, threadId, replyInThread, text: safeText, redacted, status: "pending", locale: this.options.locale,
      });
    } catch (error) {
      return { status: "failed", targetId: request.targetId, error: error instanceof Error ? error.message : String(error), errorCode: "card_budget_exceeded" };
    }

    let resolveOutcome!: (o: PersonalSendOutcome) => void;
    const result = new Promise<PersonalSendOutcome>((done) => { resolveOutcome = done; });
    const release = () => {
      slot.active = false;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      this.drafts.delete(draftId);
      if (this.pendingBySession.get(input.sessionId) === slot) this.pendingBySession.delete(input.sessionId);
    };

    const executeSend = async () => {
      release(); // Invalidate buttons before awaiting transport or card replacement.
      if (this.options.ledger && !this.options.ledger.claimCommit(draftId, clientMessageKey)) {
        const outcome: PersonalSendOutcome = { status: "failed", draftId, targetId: request.targetId, accountId, error: "Draft already claimed or closed", errorCode: "already_claimed" };
        await this.track(this.replaceEphemeralCard(slot, outcome));
        resolveOutcome(outcome);
        return;
      }
      const work = (async (): Promise<PersonalSendOutcome> => {
        const timeoutMs = this.options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
        let receipt: PersonalSendReceipt | null = null;
        let sendError: unknown;
        let timedOut = false;
        let timerId: NodeJS.Timeout | undefined;
        try {
          receipt = await Promise.race([
            personalTransport.sendAsMe(request),
            new Promise<never>((_, reject) => {
              timerId = setTimeout(() => { timedOut = true; reject(new Error("Personal send timed out")); }, timeoutMs);
            }),
          ]);
        } catch (error) { sendError = error; } finally { if (timerId) clearTimeout(timerId); }

        if (sendError instanceof PersonalSendDefiniteError) {
          this.options.ledger?.finish(draftId, "failed", { errorCode: sendError.code });
          return { status: "failed", draftId, targetId: request.targetId, accountId, clientMessageKey, error: redact(sendError.message), errorCode: sendError.code };
        }
        const expected = { accountId, targetId: request.targetId, clientMessageKey };
        let verified = isReceiptVerified(receipt, expected) ? receipt : null;
        if (!verified && personalTransport.verifyReceipt && receipt?.nativeMessageId) {
          try {
            const rb = await personalTransport.verifyReceipt({ clientMessageKey, nativeMessageId: receipt.nativeMessageId, targetId: request.targetId, accountId });
            if (isReceiptVerified(rb, expected)) verified = rb;
          } catch (e) { this.options.onError?.(e); }
        }
        if (verified) {
          this.recordSentEcho(verified);
          this.options.ledger?.finish(draftId, "sent", { nativeMessageId: verified.nativeMessageId, messageId: verified.messageId, clientMessageKey });
          return { status: "sent", draftId, ...verified };
        }
        const errorCode = timedOut ? "send_timeout" : sendError ? "send_ambiguous_error" : "receipt_unverified";
        this.options.ledger?.finish(draftId, "unknown", { nativeMessageId: receipt?.nativeMessageId, messageId: receipt?.messageId, clientMessageKey, errorCode });
        return {
          status: "unknown", draftId, targetId: request.targetId, accountId,
          nativeMessageId: receipt?.nativeMessageId, messageId: receipt?.messageId, clientMessageKey,
          error: sendError instanceof Error ? redact(sendError.message) : "Delivery receipt could not be verified",
          errorCode,
        };
      })();
      const outcome = await this.track(work);
      await this.track(this.replaceEphemeralCard(slot, outcome));
      resolveOutcome(outcome);
    };

    const slot: DraftSlot = {
      draftId, draftKey, ownerActorId, accountId, confirmChatId: input.chatId, request, redacted, active: true, result,
      cancel: async (status) => {
        if (!slot.active) return;
        release();
        this.options.ledger?.finish(draftId, status);
        const outcome: PersonalSendOutcome = { status, draftId, targetId: request.targetId, accountId };
        await this.track(this.replaceEphemeralCard(slot, outcome));
        resolveOutcome(outcome);
      },
      decide: async (action) => {
        if (action.kind === "personal_send_cancel") await slot.cancel("cancelled");
        else if (action.kind === "personal_send_once") await executeSend();
      },
    };

    const onAbort = () => { void slot.cancel("cancelled"); };
    const timer = setTimeout(() => { void slot.cancel("expired"); }, this.options.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS);
    timer.unref?.();
    input.signal?.addEventListener("abort", onAbort, { once: true });

    this.options.ledger?.recordPending({ draftId, draftKey, accountId, ownerActorId, targetId: request.targetId, clientMessageKey });
    this.drafts.set(draftId, slot);
    this.pendingBySession.set(input.sessionId, slot);
    try {
      const cardId = await messenger.sendEphemeralCard(input.chatId, ownerActorId, card);
      slot.openMessageId = cardId;
      return { status: "pending", draftId, reused: false, cardMessageId: cardId, targetId: request.targetId, targetLabel: request.targetLabel, redacted, outcome: result };
    } catch (error) {
      release();
      this.options.ledger?.finish(draftId, "failed", { errorCode: "card_send_failed" });
      const msg = redact(error instanceof Error ? error.message : String(error));
      resolveOutcome({ status: "failed", draftId, targetId: request.targetId, accountId, error: msg, errorCode: "card_send_failed" });
      return { status: "failed", draftId, targetId: request.targetId, error: msg, errorCode: "card_send_failed" };
    }
  }

  async sendAsMe(input: PersonalDraftRequest): Promise<PersonalSendOutcome> {
    const started = await this.draft(input);
    if (started.status === "failed" || !started.outcome) {
      return { status: "failed", draftId: started.draftId, targetId: started.targetId, error: started.error, errorCode: started.errorCode };
    }
    return started.outcome;
  }
}
