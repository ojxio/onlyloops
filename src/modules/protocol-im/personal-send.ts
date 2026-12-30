import { randomUUID } from "node:crypto";
import type { FeishuMessenger } from "./feishu-openapi.js";
import type { IMLocale } from "./i18n.js";
import { renderFeishuPersonalSendCard } from "./personal-send-cards.js";
import type { PersonalMentionRef, PersonalSendStore } from "./personal-send-store.js";
import type { IMCallbackAction } from "./primitives.js";
import { redact } from "./redact.js";
import {
  computeDraftKey,
  isReceiptVerified,
  PersonalSendPreconditionError,
  PersonalSendUnknownError,
  resolveAndVerifyPersonalRequest,
  type PersonalReplyAnchor,
  type PersonalResolvedTarget,
  type PersonalSendOutcome,
  type PersonalSendOutcomeStatus,
  type PersonalSendReceipt,
  type PersonalSendRequest,
  type PersonalTarget,
  type PersonalTransport,
} from "./personal-send-verify.js";

export {
  computeDraftKey,
  isReceiptVerified,
  PersonalSendPreconditionError,
  PersonalSendUnknownError,
  resolveAndVerifyPersonalRequest,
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

const MAX_ECHO_IDS = 1024;
const DEFAULT_CONFIRM_TIMEOUT_MS = 120_000;
const DEFAULT_SEND_TIMEOUT_MS = 30_000;

function addEcho(set: Set<string>, id?: string): void {
  if (!id) return;
  if (set.has(id)) {
    set.delete(id);
  } else if (set.size >= MAX_ECHO_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(id);
}

export interface PersonalDraftRequest {
  sessionId: string;
  turnKey?: string;
  accountId?: string;
  ownerActorId?: string;
  /** Chat where the owner-only confirmation card is delivered (independent of recipient). */
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  to: string;
  text: string;
  mentions?: PersonalMentionRef[];
  replyTo?: string;
  replyInThread?: boolean;
  /** Kept for API compatibility; always ignored (confirmation is always required). */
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

export type PersonalDecisionAction = Extract<IMCallbackAction, { draftId: string }>;

interface DraftSlot {
  draftId: string;
  draftKey: string;
  sessionId: string;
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
  store?: PersonalSendStore;
  locale?: IMLocale | string;
  timeoutMs?: number;
  sendTimeoutMs?: number;
  /** Predicate returning true if a chat is configured as mention-free auto-reply. */
  isAutoReplyGroup?(chatId: string): boolean;
  /** Predicate returning true if a thread is auto-taken-over by this bot. */
  isAnchoredBotThread?(threadId: string): boolean;
  onError?(error: unknown): void;
}


function isEphemeralMessenger(messenger: FeishuMessenger): messenger is FeishuMessenger & {
  sendEphemeralCard: NonNullable<FeishuMessenger["sendEphemeralCard"]>;
  deleteEphemeralCard: NonNullable<FeishuMessenger["deleteEphemeralCard"]>;
} {
  return typeof messenger.sendEphemeralCard === "function" && typeof messenger.deleteEphemeralCard === "function";
}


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
    options.store?.recoverOnStartup();
  }

  private resolveAccountId(explicit?: string): string {
    const id = explicit ?? this.options.accountId ?? this.options.personalTransport.accountId;
    if (!id?.trim()) {
      throw new PersonalSendPreconditionError("Personal account is not configured", "account_missing");
    }
    if (this.options.accountId && explicit && explicit !== this.options.accountId) {
      throw new PersonalSendPreconditionError("Personal account mismatch", "account_mismatch");
    }
    return id.trim();
  }

  private verifyOwner(ownerActorId?: string): string {
    if (!ownerActorId?.trim()) {
      throw new PersonalSendPreconditionError("Personal sends require a verified owner actor", "owner_missing");
    }
    if (this.ownerIds && !this.ownerIds.has(ownerActorId)) {
      throw new PersonalSendPreconditionError("Only the verified owner may initiate personal sends", "owner_unauthorized");
    }
    return ownerActorId.trim();
  }

  isOwnPersonalEcho(messageId?: string): boolean {
    return Boolean(messageId && this.echoIds.has(messageId));
  }

  recordSentEcho(receipt: { nativeMessageId?: string; messageId?: string }): void {
    addEcho(this.echoIds, receipt.nativeMessageId);
    addEcho(this.echoIds, receipt.messageId);
  }

  /** Always returns false: recipient allowlists are disabled on this channel. */
  isPersonalTargetAllowlisted(_id: string): boolean { return false; }
  revokePersonalTargetAllowlist(_id: string): boolean { return false; }
  listPersonalTargetAllowlist(): string[] { return []; }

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
    return promise.finally(() => { this.inFlight.delete(promise); });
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
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  /**
   * Handle a button callback from an owner-only ephemeral confirmation card.
   * Requires exact match on draftId, actorId, chatId, AND openMessageId.
   * Rejects `personal_send_allowlist` unconditionally.
   */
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

  /**
   * Create (or reuse for the same turn+fingerprint) a non-blocking owner-only
   * confirmation draft and return immediately once the private card is posted.
   */
  async draft(input: PersonalDraftRequest): Promise<PersonalDraftStartResult & { outcome?: Promise<PersonalSendOutcome> }> {
    if (!this.accepting) {
      return { status: "failed", error: "Personal send gate is draining", errorCode: "draining" };
    }
    if (input.signal?.aborted) {
      return { status: "failed", error: "Draft cancelled before creation", errorCode: "cancelled" };
    }
    const { messenger, personalTransport, store } = this.options;
    if (!isEphemeralMessenger(messenger)) {
      return {
        status: "failed",
        error: "Private confirmation cards require Feishu ephemeral messaging",
        errorCode: "ephemeral_unavailable",
      };
    }

    let ownerActorId: string;
    let accountId: string;
    try {
      ownerActorId = this.verifyOwner(input.ownerActorId);
      accountId = this.resolveAccountId(input.accountId);
    } catch (error) {
      return {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        errorCode: error instanceof PersonalSendPreconditionError ? error.code : "precondition_rejected",
      };
    }

    const clientMessageKey = `cmk_${randomUUID()}`;
    let verified: { request: PersonalSendRequest; redacted: boolean };
    try {
      verified = await resolveAndVerifyPersonalRequest(
        {
          accountId,
          to: input.to,
          text: input.text,
          mentions: input.mentions,
          replyTo: input.replyTo,
          replyInThread: input.replyInThread,
          clientMessageKey,
        },
        {
          transport: personalTransport,
          botIds: this.botIds,
          isAutoReplyGroup: this.options.isAutoReplyGroup,
          isAnchoredBotThread: this.options.isAnchoredBotThread,
        },
      );
    } catch (error) {
      return {
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        errorCode: error instanceof PersonalSendPreconditionError ? error.code : "precondition_rejected",
      };
    }

    const draftKey = computeDraftKey({
      sessionId: input.sessionId,
      turnKey: input.turnKey ?? input.replyToMessageId ?? input.sessionId,
      accountId,
      targetId: verified.request.targetId,
      text: verified.request.text,
      replyTo: verified.request.replyTo,
      replyInThread: verified.request.replyInThread,
      mentions: verified.request.mentions,
    });

    // Durable replay guard: never re-draft or resend a sent/committing/unknown ledger entry.
    const durable = store?.findDraftByKey(draftKey);
    if (durable && (durable.status === "sent" || durable.status === "committing" || durable.status === "unknown")) {
      const outcomeStatus = durable.status === "sent" ? "sent" : "unknown";
      const errorCode = outcomeStatus === "unknown" ? (durable.errorCode ?? "durable_unresolved") : undefined;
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

    // Same turn + identical draft reuses the existing pending private card.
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

    // Supersede any previous pending draft for this session before rendering the new one.
    if (existing) {
      await existing.cancel("superseded");
    }

    const draftId = `pd_${randomUUID()}`;
    let card;
    try {
      card = renderFeishuPersonalSendCard({
        draftId,
        accountId,
        accountLabel: this.options.accountLabel ?? personalTransport.accountLabel,
        targetId: verified.request.targetId,
        targetLabel: verified.request.targetLabel,
        targetOrg: verified.request.targetOrg,
        targetKind: verified.request.targetKind,
        mentions: verified.request.mentions,
        replyTo: verified.request.replyTo,
        rootId: verified.request.rootId,
        threadId: verified.request.threadId,
        replyInThread: verified.request.replyInThread,
        text: verified.request.text,
        redacted: verified.redacted,
        status: "pending",
        locale: this.options.locale,
      });
    } catch (error) {
      return {
        status: "failed",
        targetId: verified.request.targetId,
        error: error instanceof Error ? error.message : String(error),
        errorCode: "card_budget_exceeded",
      };
    }

    let resolveOutcome!: (outcome: PersonalSendOutcome) => void;
    const result = new Promise<PersonalSendOutcome>((done) => { resolveOutcome = done; });

    const release = () => {
      slot.active = false;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      this.drafts.delete(draftId);
      if (this.pendingBySession.get(input.sessionId) === slot) {
        this.pendingBySession.delete(input.sessionId);
      }
    };

    const executeSend = async (): Promise<void> => {
      // Claim and invalidate buttons BEFORE awaiting transport or card updates.
      release();
      if (store && !store.claimDraftCommit(draftId, verified.request.clientMessageKey)) {
        const outcome: PersonalSendOutcome = {
          status: "failed",
          draftId,
          targetId: verified.request.targetId,
          accountId,
          error: "Draft already claimed or closed",
          errorCode: "already_claimed",
        };
        await this.replaceEphemeralCard(slot, outcome);
        resolveOutcome(outcome);
        return;
      }

      const sendWork = (async (): Promise<PersonalSendOutcome> => {
        const sendTimeoutMs = this.options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
        let receipt: PersonalSendReceipt | null = null;
        let sendError: unknown;
        let timedOut = false;
        let timerId: NodeJS.Timeout | undefined;
        try {
          receipt = await Promise.race([
            personalTransport.sendAsMe(verified.request),
            new Promise<never>((_, reject) => {
              timerId = setTimeout(() => {
                timedOut = true;
                reject(new Error("Personal send timed out"));
              }, sendTimeoutMs);
            }),
          ]);
        } catch (error) {
          sendError = error;
        } finally {
          if (timerId) clearTimeout(timerId);
        }

        // Strict pre-send rejection only -> `failed`.
        if (sendError instanceof PersonalSendPreconditionError) {
          store?.finishDraft(draftId, "failed", { errorCode: sendError.code });
          return {
            status: "failed",
            draftId,
            targetId: verified.request.targetId,
            accountId,
            clientMessageKey: verified.request.clientMessageKey,
            error: redact(sendError.message),
            errorCode: sendError.code,
          };
        }

        // Strict read-back verification before marking `sent`.
        const expected = { accountId, targetId: verified.request.targetId, clientMessageKey: verified.request.clientMessageKey };
        let verifiedReceipt = isReceiptVerified(receipt, expected) ? receipt : null;

        if (!verifiedReceipt && personalTransport.verifyReceipt) {
          try {
            const readback = await personalTransport.verifyReceipt({
              clientMessageKey: verified.request.clientMessageKey,
              nativeMessageId: receipt?.nativeMessageId,
              targetId: verified.request.targetId,
              accountId,
            });
            if (isReceiptVerified(readback, expected)) {
              verifiedReceipt = readback;
            }
          } catch (error) {
            this.options.onError?.(error);
          }
        }

        if (verifiedReceipt) {
          addEcho(this.echoIds, verifiedReceipt.nativeMessageId);
          addEcho(this.echoIds, verifiedReceipt.messageId);
          store?.finishDraft(draftId, "sent", {
            nativeMessageId: verifiedReceipt.nativeMessageId,
            messageId: verifiedReceipt.messageId,
            clientMessageKey: verifiedReceipt.clientMessageKey ?? verified.request.clientMessageKey,
          });
          return {
            status: "sent",
            draftId,
            targetId: verified.request.targetId,
            accountId,
            nativeMessageId: verifiedReceipt.nativeMessageId,
            messageId: verifiedReceipt.messageId,
            clientMessageKey: verifiedReceipt.clientMessageKey ?? verified.request.clientMessageKey,
            rootId: verifiedReceipt.rootId,
            threadId: verifiedReceipt.threadId,
          };
        }

        // Entering outbound transport without verified receipt -> `unknown` (never retry or fallback!).
        const errorCode = timedOut
          ? "send_timeout"
          : sendError
            ? "send_ambiguous_error"
            : "receipt_unverified";
        const errorMsg = sendError instanceof Error
          ? redact(sendError.message)
          : "Delivery receipt could not be verified";
        store?.finishDraft(draftId, "unknown", {
          nativeMessageId: receipt?.nativeMessageId,
          messageId: receipt?.messageId,
          clientMessageKey: verified.request.clientMessageKey,
          errorCode,
        });
        return {
          status: "unknown",
          draftId,
          targetId: verified.request.targetId,
          accountId,
          nativeMessageId: receipt?.nativeMessageId,
          messageId: receipt?.messageId,
          clientMessageKey: verified.request.clientMessageKey,
          error: errorMsg,
          errorCode,
        };
      })();

      const outcome = await this.track(sendWork);
      await this.replaceEphemeralCard(slot, outcome);
      resolveOutcome(outcome);
    };

    const slot: DraftSlot = {
      draftId,
      draftKey,
      sessionId: input.sessionId,
      ownerActorId,
      accountId,
      confirmChatId: input.chatId,
      request: verified.request,
      redacted: verified.redacted,
      active: true,
      result,
      async cancel(status) {
        if (!slot.active) return;
        release();
        store?.finishDraft(draftId, status);
        const outcome: PersonalSendOutcome = {
          status,
          draftId,
          targetId: verified.request.targetId,
          accountId,
        };
        await replaceCardBound(slot, outcome);
        resolveOutcome(outcome);
      },
      async decide(action) {
        if (action.kind === "personal_send_cancel") {
          await slot.cancel("cancelled");
          return;
        }
        if (action.kind === "personal_send_once") {
          await executeSend();
        }
      },
    };
    const replaceCardBound = (s: DraftSlot, o: PersonalSendOutcome) => this.track(this.replaceEphemeralCard(s, o));

    const onAbort = () => { void slot.cancel("cancelled"); };
    const timer = setTimeout(() => { void slot.cancel("expired"); }, this.options.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS);
    timer.unref?.();
    input.signal?.addEventListener("abort", onAbort, { once: true });

    // Record durable pending draft & register slot before posting ephemeral card.
    store?.recordDraft({
      draftId,
      draftKey,
      accountId,
      ownerActorId,
      targetId: verified.request.targetId,
      confirmChatId: input.chatId,
      clientMessageKey: verified.request.clientMessageKey,
    });
    this.drafts.set(draftId, slot);
    this.pendingBySession.set(input.sessionId, slot);

    try {
      const cardId = await messenger.sendEphemeralCard(input.chatId, ownerActorId, card);
      slot.openMessageId = cardId;
      store?.setDraftCardId(draftId, cardId);
      return {
        status: "pending",
        draftId,
        reused: false,
        cardMessageId: cardId,
        targetId: verified.request.targetId,
        targetLabel: verified.request.targetLabel,
        redacted: verified.redacted,
        outcome: result,
      };
    } catch (error) {
      release();
      store?.finishDraft(draftId, "failed", { errorCode: "card_send_failed" });
      resolveOutcome({
        status: "failed",
        draftId,
        targetId: verified.request.targetId,
        accountId,
        error: redact(error instanceof Error ? error.message : String(error)),
        errorCode: "card_send_failed",
      });
      return {
        status: "failed",
        draftId,
        targetId: verified.request.targetId,
        error: redact(error instanceof Error ? error.message : String(error)),
        errorCode: "card_send_failed",
      };
    }
  }

  /** Convenience wrapper that drafts an ephemeral card and awaits its terminal outcome. */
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
