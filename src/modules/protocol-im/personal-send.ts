import { randomUUID } from "node:crypto";
import { addBounded } from "./feishu-anchors.js";
import type { FeishuMessenger } from "./feishu-openapi.js";
import type { IMLocale } from "./i18n.js";
import { PersonalSendDefiniteError } from "./personal-gateway-transport.js";
import { buildPersonalJumpUrl, renderFeishuPersonalSendCard } from "./personal-send-cards.js";
import type { PersonalSendLedger } from "./personal-send-ledger.js";
import {
  computeDraftKey,
  isReceiptVerified,
  PersonalSendUnknownError,
  validatePersonalDraft,
  type PersonalMentionRef,
  type PersonalReplyAnchor,
  type PersonalResolvedTarget,
  type PersonalSendOutcome,
  type PersonalSendOutcomeStatus,
  type PersonalSendReceipt,
  type PersonalSendRequest,
  type PersonalTarget,
  type PersonalTransport,
} from "./personal-send-validate.js";
import type { IMCallbackAction } from "./primitives.js";
import { redact } from "./redact.js";

export {
  isReceiptVerified,
  PersonalSendUnknownError,
  type PersonalMentionRef,
  type PersonalReplyAnchor,
  type PersonalResolvedTarget,
  type PersonalSendOutcome,
  type PersonalSendOutcomeStatus,
  type PersonalSendReceipt,
  type PersonalSendRequest,
  type PersonalTarget,
  type PersonalTransport,
};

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

export interface PersonalRecallResult {
  status: "recalled" | "unknown" | "failed";
  nativeMessageId?: string;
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
  confirmThreadId?: string;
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

function isEphemeralMessenger(
  m: FeishuMessenger,
): m is FeishuMessenger & {
  sendEphemeralCard: NonNullable<FeishuMessenger["sendEphemeralCard"]>;
  deleteEphemeralCard: NonNullable<FeishuMessenger["deleteEphemeralCard"]>;
} {
  return (
    typeof m.sendEphemeralCard === "function" &&
    typeof m.deleteEphemeralCard === "function"
  );
}

/**
 * Owner-only ephemeral confirmation gate for native Feishu personal sends.
 * Enforces strict callback binding `(draftId, actorId, chatId, cardMessageId)`,
 * disables allowlist bypass, persists pre-send state in an optional 0600 ledger,
 * and classifies post-dispatch ambiguity as `unknown` (never retry or fallback).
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

  isOwner(actorId?: string): boolean {
    return Boolean(actorId && this.ownerIds?.has(actorId));
  }

  isOwnPersonalEcho(messageId?: string): boolean {
    if (!messageId) return false;
    return this.echoIds.has(messageId) || Boolean(this.options.ledger?.hasEcho(messageId));
  }

  recordSentEcho(receipt: { nativeMessageId?: string; messageId?: string }): void {
    if (receipt.nativeMessageId) addBounded(this.echoIds, receipt.nativeMessageId, MAX_ECHO_IDS);
    if (receipt.messageId) addBounded(this.echoIds, receipt.messageId, MAX_ECHO_IDS);
    this.options.ledger?.addEchoes([receipt.nativeMessageId, receipt.messageId]);
  }

  stopAccepting(): void {
    this.accepting = false;
  }

  async drain(): Promise<void> {
    this.accepting = false;
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  cancelSession(sessionId: string): void {
    const slot = this.pendingBySession.get(sessionId);
    if (slot) void slot.cancel("cancelled");
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.inFlight.add(promise);
    return promise.finally(() => {
      this.inFlight.delete(promise);
    });
  }

  private renderCard(slot: DraftSlot, outcome: PersonalSendOutcome) {
    return renderFeishuPersonalSendCard({
      draftId: slot.draftId,
      accountId: slot.accountId,
      accountLabel: this.options.accountLabel ?? this.options.personalTransport.accountLabel,
      targetId: slot.request.targetId,
      openChatId: slot.request.openChatId,
      targetLabel: slot.request.targetLabel,
      targetOrg: slot.request.targetOrg,
      targetKind: slot.request.targetKind,
      mentions: slot.request.mentions,
      replyTo: slot.request.replyTo,
      rootId: slot.request.rootId,
      threadId: outcome.threadId ?? slot.request.threadId,
      replyInThread: slot.request.replyInThread,
      jumpUrl: outcome.jumpUrl,
      text: slot.request.text,
      redacted: slot.redacted,
      status: outcome.status,
      nativeMessageId: outcome.nativeMessageId,
      messageId: outcome.messageId,
      error: outcome.error,
      locale: this.options.locale,
    });
  }

  private shouldShowOutcomeCard(slot: DraftSlot, outcome: PersonalSendOutcome): boolean {
    if (outcome.status === "failed" || outcome.status === "unknown") return true;
    if (outcome.status !== "sent") return false;
    const sameChat =
      slot.request.openChatId === slot.confirmChatId ||
      slot.request.targetId === slot.confirmChatId;
    const hasDistinctThread = Boolean(
      outcome.threadId && outcome.threadId !== outcome.nativeMessageId,
    );
    const targetInThread = Boolean(
      slot.request.replyInThread || slot.request.threadId || hasDistinctThread,
    );
    // Skip redundant "sent" card when the user is already watching the target main timeline.
    return !(sameChat && !targetInThread);
  }

  private async replaceEphemeralCard(
    slot: DraftSlot,
    outcome: PersonalSendOutcome,
  ): Promise<void> {
    const { messenger } = this.options;
    if (!isEphemeralMessenger(messenger)) return;
    if (slot.openMessageId) {
      try {
        await messenger.deleteEphemeralCard(slot.openMessageId);
      } catch (error) {
        this.options.onError?.(error);
      }
      slot.openMessageId = undefined;
    }
    if (!this.shouldShowOutcomeCard(slot, outcome)) return;
    try {
      await messenger.sendEphemeralCard(
        slot.confirmChatId,
        slot.ownerActorId,
        this.renderCard(slot, outcome),
      );
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  async handleAction(action: PersonalDecisionAction): Promise<boolean> {
    if (action.kind === "personal_send_allowlist") return false;
    const slot = this.drafts.get(action.draftId);
    if (!slot || !slot.active) return false;
    if (!action.actorId || action.actorId !== slot.ownerActorId) return false;
    if (!action.chatId || action.chatId !== slot.confirmChatId) return false;
    if (!action.cardMessageId || !slot.openMessageId || action.cardMessageId !== slot.openMessageId) {
      return false;
    }
    await slot.decide(action);
    return true;
  }

  async recall(nativeMessageId: string, actorId?: string): Promise<PersonalRecallResult> {
    const owner = actorId?.trim();
    if (!owner || !this.ownerIds?.size || !this.ownerIds.has(owner)) {
      return {
        status: "failed",
        error: "Only the verified owner may recall personal messages",
        errorCode: "owner_unauthorized",
      };
    }
    if (!this.options.personalTransport.recallMessage) {
      return {
        status: "failed",
        error: "Personal recall is not supported by the configured transport",
        errorCode: "recall_unavailable",
      };
    }
    try {
      await this.options.personalTransport.recallMessage(nativeMessageId);
      return { status: "recalled", nativeMessageId: nativeMessageId.trim() };
    } catch (error) {
      const msg = redact(error instanceof Error ? error.message : String(error));
      if (error instanceof PersonalSendDefiniteError) {
        return { status: "failed", nativeMessageId, error: msg, errorCode: error.code };
      }
      return { status: "unknown", nativeMessageId, error: msg, errorCode: "recall_ambiguous" };
    }
  }

  private async runTransportSend(
    draftId: string,
    request: PersonalSendRequest,
  ): Promise<PersonalSendOutcome> {
    const { personalTransport, ledger } = this.options;
    const timeoutMs = this.options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    let receipt: PersonalSendReceipt | null = null;
    let sendError: unknown;
    let timedOut = false;
    let timerId: NodeJS.Timeout | undefined;
    try {
      receipt = await Promise.race([
        personalTransport.sendAsMe(request),
        new Promise<never>((_, reject) => {
          timerId = setTimeout(() => {
            timedOut = true;
            reject(new Error("Personal send timed out"));
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      sendError = error;
    } finally {
      if (timerId) clearTimeout(timerId);
    }

    if (sendError instanceof PersonalSendDefiniteError) {
      ledger?.finish(draftId, "failed", { errorCode: sendError.code });
      return {
        status: "failed",
        draftId,
        targetId: request.targetId,
        accountId: request.accountId,
        clientMessageKey: request.clientMessageKey,
        error: redact(sendError.message),
        errorCode: sendError.code,
      };
    }

    const expected = {
      accountId: request.accountId,
      targetId: request.targetId,
      clientMessageKey: request.clientMessageKey,
    };
    let verified = isReceiptVerified(receipt, expected) ? receipt : null;
    if (!verified && personalTransport.verifyReceipt && receipt?.nativeMessageId) {
      try {
        const readback = await personalTransport.verifyReceipt({
          clientMessageKey: request.clientMessageKey,
          nativeMessageId: receipt.nativeMessageId,
          targetId: request.targetId,
          accountId: request.accountId,
        });
        if (isReceiptVerified(readback, expected)) verified = readback;
      } catch (error) {
        this.options.onError?.(error);
      }
    }

    if (verified) {
      if (verified.nativeMessageId) addBounded(this.echoIds, verified.nativeMessageId, MAX_ECHO_IDS);
      if (verified.messageId) addBounded(this.echoIds, verified.messageId, MAX_ECHO_IDS);
      ledger?.finish(draftId, "sent", {
        nativeMessageId: verified.nativeMessageId,
        messageId: verified.messageId,
        clientMessageKey: request.clientMessageKey,
      });
      const jumpUrl = buildPersonalJumpUrl({
        openChatId: request.openChatId,
        targetId: verified.targetId ?? request.targetId,
        threadId: verified.threadId ?? request.threadId,
      });
      return { status: "sent", draftId, ...verified, ...(jumpUrl ? { jumpUrl } : {}) };
    }

    const errorCode = timedOut
      ? "send_timeout"
      : sendError
        ? "send_ambiguous_error"
        : "receipt_unverified";
    ledger?.finish(draftId, "unknown", {
      nativeMessageId: receipt?.nativeMessageId,
      messageId: receipt?.messageId,
      clientMessageKey: request.clientMessageKey,
      errorCode,
    });
    return {
      status: "unknown",
      draftId,
      targetId: request.targetId,
      accountId: request.accountId,
      nativeMessageId: receipt?.nativeMessageId,
      messageId: receipt?.messageId,
      clientMessageKey: request.clientMessageKey,
      error: sendError instanceof Error ? redact(sendError.message) : "Delivery receipt could not be verified",
      errorCode,
    };
  }

  async draft(
    input: PersonalDraftRequest,
  ): Promise<PersonalDraftStartResult & { outcome?: Promise<PersonalSendOutcome> }> {
    if (!this.accepting) {
      return { status: "failed", error: "Personal send gate is draining", errorCode: "draining" };
    }
    if (input.signal?.aborted) {
      return { status: "failed", error: "Draft cancelled", errorCode: "cancelled" };
    }
    const { messenger, personalTransport, ledger } = this.options;
    if (!isEphemeralMessenger(messenger)) {
      return {
        status: "failed",
        error: "Private confirmation cards require Feishu ephemeral messaging",
        errorCode: "ephemeral_unavailable",
      };
    }

    const checked = await validatePersonalDraft(input, {
      transport: personalTransport,
      configuredAccountId: this.options.accountId,
      ownerIds: this.ownerIds,
      botIds: this.botIds,
      isAutoReplyGroup: this.options.isAutoReplyGroup,
      isAnchoredBotThread: this.options.isAnchoredBotThread,
    });
    if (!checked.ok) {
      return { status: "failed", error: checked.error, errorCode: checked.errorCode };
    }

    const ownerActorId = input.ownerActorId!.trim();
    const clientMessageKey = `cmk_${randomUUID()}`;
    const draftKey = computeDraftKey({
      sessionId: input.sessionId,
      turnKey: input.turnKey ?? input.replyToMessageId ?? input.sessionId,
      accountId: checked.accountId,
      targetId: checked.resolved.id,
      text: checked.text,
      replyTo: checked.replyTo,
      replyInThread: checked.replyInThread,
      mentions: checked.mentions,
    });

    const durable = ledger?.findByKey(draftKey);
    if (
      durable &&
      (durable.status === "sent" ||
        durable.status === "committing" ||
        durable.status === "unknown")
    ) {
      const outcomeStatus = durable.status === "sent" ? "sent" : "unknown";
      const errorCode =
        outcomeStatus === "unknown"
          ? (durable.errorCode ?? "durable_unresolved")
          : undefined;
      return {
        status: outcomeStatus === "sent" ? "replayed" : "unknown",
        draftId: durable.draftId,
        reused: true,
        targetId: durable.targetId,
        errorCode,
        outcome: Promise.resolve({
          status: outcomeStatus,
          draftId: durable.draftId,
          targetId: durable.targetId,
          accountId: durable.accountId,
          nativeMessageId: durable.nativeMessageId,
          messageId: durable.messageId,
          clientMessageKey: durable.clientMessageKey,
          errorCode,
        }),
      };
    }

    const existing = this.pendingBySession.get(input.sessionId);
    if (existing && existing.active && existing.draftKey === draftKey && existing.openMessageId) {
      return {
        status: "pending",
        draftId: existing.draftId,
        reused: true,
        cardMessageId: existing.openMessageId,
        targetId: existing.request.targetId,
        targetLabel: existing.request.targetLabel,
        redacted: existing.redacted,
        outcome: existing.result,
      };
    }
    if (existing) await existing.cancel("superseded");

    const draftId = `pd_${randomUUID()}`;
    const request: PersonalSendRequest = {
      accountId: checked.accountId,
      targetId: checked.resolved.id,
      openChatId: checked.resolved.openChatId,
      targetLabel: checked.resolved.label,
      targetOrg: checked.resolved.organization,
      targetKind: checked.resolved.kind,
      text: checked.text,
      mentions: checked.mentions,
      replyTo: checked.replyTo,
      replyOpenMessageId: checked.replyOpenMessageId,
      rootId: checked.rootId,
      threadId: checked.threadId,
      replyInThread: checked.replyInThread,
      clientMessageKey,
    };

    let card;
    try {
      card = renderFeishuPersonalSendCard({
        draftId,
        accountId: request.accountId,
        accountLabel: this.options.accountLabel ?? personalTransport.accountLabel,
        targetId: request.targetId,
        targetLabel: request.targetLabel,
        targetOrg: request.targetOrg,
        targetKind: request.targetKind,
        mentions: request.mentions,
        replyTo: request.replyTo,
        rootId: request.rootId,
        threadId: request.threadId,
        replyInThread: request.replyInThread,
        text: request.text,
        redacted: checked.redacted,
        status: "pending",
        locale: this.options.locale,
      });
    } catch (error) {
      return {
        status: "failed",
        targetId: request.targetId,
        error: error instanceof Error ? error.message : String(error),
        errorCode: "card_budget_exceeded",
      };
    }

    let resolveOutcome!: (outcome: PersonalSendOutcome) => void;
    const result = new Promise<PersonalSendOutcome>((done) => {
      resolveOutcome = done;
    });
    const release = () => {
      slot.active = false;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      this.drafts.delete(draftId);
      if (this.pendingBySession.get(input.sessionId) === slot) {
        this.pendingBySession.delete(input.sessionId);
      }
    };

    const slot: DraftSlot = {
      draftId,
      draftKey,
      ownerActorId,
      accountId: request.accountId,
      confirmChatId: input.chatId,
      confirmThreadId: input.threadId,
      request,
      redacted: checked.redacted,
      active: true,
      result,
      cancel: async (status) => {
        if (!slot.active) return;
        release();
        ledger?.finish(draftId, status);
        const outcome: PersonalSendOutcome = {
          status,
          draftId,
          targetId: request.targetId,
          accountId: request.accountId,
        };
        await this.track(this.replaceEphemeralCard(slot, outcome));
        resolveOutcome(outcome);
      },
      decide: async (action) => {
        if (action.kind === "personal_send_cancel") {
          await slot.cancel("cancelled");
          return;
        }
        if (action.kind !== "personal_send_once") return;
        release();
        if (ledger && !ledger.claimCommit(draftId, clientMessageKey)) {
          const outcome: PersonalSendOutcome = {
            status: "failed",
            draftId,
            targetId: request.targetId,
            accountId: request.accountId,
            error: "Draft already claimed or closed",
            errorCode: "already_claimed",
          };
          await this.track(this.replaceEphemeralCard(slot, outcome));
          resolveOutcome(outcome);
          return;
        }
        const outcome = await this.track(this.runTransportSend(draftId, request));
        await this.track(this.replaceEphemeralCard(slot, outcome));
        resolveOutcome(outcome);
      },
    };

    const onAbort = () => {
      void slot.cancel("cancelled");
    };
    const timer = setTimeout(() => {
      void slot.cancel("expired");
    }, this.options.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS);
    timer.unref?.();
    input.signal?.addEventListener("abort", onAbort, { once: true });

    if (
      ledger &&
      !ledger.recordPending({
        draftId,
        draftKey,
        accountId: request.accountId,
        ownerActorId,
        targetId: request.targetId,
        clientMessageKey,
      })
    ) {
      release();
      return {
        status: "failed",
        targetId: request.targetId,
        error: "An active or unresolved record already exists for this draft",
        errorCode: "duplicate_draft_key",
      };
    }

    this.drafts.set(draftId, slot);
    this.pendingBySession.set(input.sessionId, slot);
    try {
      const cardId = await messenger.sendEphemeralCard(input.chatId, ownerActorId, card);
      slot.openMessageId = cardId;
      return {
        status: "pending",
        draftId,
        reused: false,
        cardMessageId: cardId,
        targetId: request.targetId,
        targetLabel: request.targetLabel,
        redacted: checked.redacted,
        outcome: result,
      };
    } catch (error) {
      release();
      ledger?.finish(draftId, "failed", { errorCode: "card_send_failed" });
      const msg = redact(error instanceof Error ? error.message : String(error));
      resolveOutcome({
        status: "failed",
        draftId,
        targetId: request.targetId,
        accountId: request.accountId,
        error: msg,
        errorCode: "card_send_failed",
      });
      return {
        status: "failed",
        draftId,
        targetId: request.targetId,
        error: msg,
        errorCode: "card_send_failed",
      };
    }
  }

  async sendAsMe(input: PersonalDraftRequest): Promise<PersonalSendOutcome> {
    const started = await this.draft(input);
    if (started.status === "failed" || !started.outcome) {
      return {
        status: "failed",
        draftId: started.draftId,
        targetId: started.targetId,
        error: started.error,
        errorCode: started.errorCode,
      };
    }
    return started.outcome;
  }
}
