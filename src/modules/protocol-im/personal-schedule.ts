import type { FeishuMessenger } from "./feishu-openapi.js";
import type { IMLocale } from "./i18n.js";
import {
  isReceiptVerified,
  PersonalSendPreconditionError,
  resolveAndVerifyPersonalRequest,
  type PersonalSendReceipt,
  type PersonalTransport,
} from "./personal-send.js";
import { renderFeishuPersonalTaskCard } from "./personal-send-cards.js";
import {
  DEFAULT_MISS_GRACE_MS,
  type PersonalExecutionRecord,
  type PersonalMentionRef,
  type PersonalScheduleSpec,
  type PersonalSendStore,
  type PersonalTaskKind,
  type PersonalTaskRecord,
} from "./personal-send-store.js";
import type { IMCallbackAction } from "./primitives.js";
import { redact } from "./redact.js";

export type PersonalTaskCallbackAction = Extract<
  IMCallbackAction,
  { taskId: string }
>;

export interface PersonalScheduleRunnerOptions {
  store: PersonalSendStore;
  transport: PersonalTransport;
  messenger: FeishuMessenger;
  accountId: string;
  accountLabel?: string;
  ownerIds: string[];
  botIds?: string[];
  locale?: IMLocale | string;
  confirmTimeoutMs?: number;
  sendTimeoutMs?: number;
  missGraceMs?: number;
  now?: () => number;
  isAutoReplyGroup?: (chatId: string) => boolean;
  isAnchoredBotThread?: (threadId: string) => boolean;
  personalGate?: { recordSentEcho(receipt: { nativeMessageId?: string; messageId?: string }): void };
  onVerifiedSend?: (receipt: PersonalSendReceipt) => void;
  onError?: (error: unknown) => void;
  onExecution?: (execution: PersonalExecutionRecord, task: PersonalTaskRecord) => void;
}

const DEFAULT_CONFIRM_TTL_MS = 120_000;
const DEFAULT_SEND_TIMEOUT_MS = 30_000;

function isEphemeral(messenger: FeishuMessenger): messenger is FeishuMessenger & {
  sendEphemeralCard: NonNullable<FeishuMessenger["sendEphemeralCard"]>;
  deleteEphemeralCard: NonNullable<FeishuMessenger["deleteEphemeralCard"]>;
} {
  return typeof messenger.sendEphemeralCard === "function" && typeof messenger.deleteEphemeralCard === "function";
}

/**
 * Scheduled personal-send engine built on `PersonalSendStore` SQLite
 * `BEGIN IMMEDIATE` transactions. Drives due executions idempotently with
 * injectable clock (`now`) for deterministic testing.
 */
export class PersonalScheduleRunner {
  private readonly ownerIds: Set<string>;
  private readonly botIds: Set<string>;
  private readonly now: () => number;
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly reconcileCards = new Map<string, { taskId: string; chatId: string; cardMessageId: string }>();
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(private readonly options: PersonalScheduleRunnerOptions) {
    this.ownerIds = new Set(options.ownerIds);
    this.botIds = new Set(options.botIds ?? []);
    this.now = options.now ?? (() => Date.now());
  }

  private assertOwner(actorId?: string): string {
    if (!actorId || !this.ownerIds.has(actorId)) {
      throw new PersonalSendPreconditionError("Only the verified owner may manage scheduled personal sends", "owner_unauthorized");
    }
    return actorId;
  }

  async draftCreate(input: {
    ownerActorId: string;
    confirmChatId: string;
    kind: PersonalTaskKind;
    timezone: string;
    schedule: PersonalScheduleSpec;
    startAtUtcMs?: number;
    endAtUtcMs?: number;
    maxRuns?: number;
    to: string;
    text: string;
    mentions?: PersonalMentionRef[];
    replyTo?: string;
    replyInThread?: boolean;
  }): Promise<{ task: PersonalTaskRecord; cardMessageId: string }> {
    const owner = this.assertOwner(input.ownerActorId);
    if (!isEphemeral(this.options.messenger)) {
      throw new PersonalSendPreconditionError("Private confirmation cards require Feishu ephemeral messaging", "ephemeral_unavailable");
    }
    const verified = await resolveAndVerifyPersonalRequest(
      {
        accountId: this.options.accountId,
        to: input.to,
        text: input.text,
        mentions: input.mentions,
        replyTo: input.replyTo,
        replyInThread: input.replyInThread,
        clientMessageKey: "preview",
      },
      {
        transport: this.options.transport,
        botIds: this.botIds,
        isAutoReplyGroup: this.options.isAutoReplyGroup,
        isAnchoredBotThread: this.options.isAnchoredBotThread,
      },
    );
    const nowMs = this.now();
    const { task, version } = this.options.store.createTask({
      accountId: this.options.accountId,
      ownerActorId: owner,
      kind: input.kind,
      timezone: input.timezone,
      schedule: input.schedule,
      startAtUtcMs: input.startAtUtcMs ?? nowMs,
      endAtUtcMs: input.endAtUtcMs,
      maxRuns: input.maxRuns,
      missGraceMs: this.options.missGraceMs ?? DEFAULT_MISS_GRACE_MS,
      targetId: verified.request.targetId,
      targetLabel: verified.request.targetLabel,
      targetChatId: verified.request.openChatId ?? verified.request.targetId,
      payload: {
        text: verified.request.text,
        mentions: verified.request.mentions,
        replyTo: verified.request.replyTo,
        rootId: verified.request.rootId,
        threadId: verified.request.threadId,
        replyInThread: verified.request.replyInThread,
      },
      payloadRedacted: verified.redacted,
      confirmChatId: input.confirmChatId,
      confirmExpiresAtMs: nowMs + (this.options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TTL_MS),
      nowMs,
    });
    const card = renderFeishuPersonalTaskCard({
      taskId: task.taskId,
      version: version.version,
      mode: "create",
      accountId: task.accountId,
      accountLabel: this.options.accountLabel,
      targetId: version.targetId,
      targetLabel: version.targetLabel,
      kind: task.kind,
      timezone: task.timezone,
      schedule: task.schedule,
      endAtUtcMs: task.endAtUtcMs,
      textPreview: verified.request.text,
      redacted: verified.redacted,
      status: task.status,
      locale: this.options.locale,
    });
    const cardId = await this.options.messenger.sendEphemeralCard(input.confirmChatId, owner, card);
    this.options.store.setVersionCardId(task.taskId, version.version, cardId);
    return { task, cardMessageId: cardId };
  }

  async draftEdit(input: {
    taskId: string;
    ownerActorId: string;
    confirmChatId: string;
    to: string;
    text: string;
    mentions?: PersonalMentionRef[];
    replyTo?: string;
    replyInThread?: boolean;
    diffSummary?: string;
  }): Promise<{ ok: boolean; reason?: string; cardMessageId?: string }> {
    const owner = this.assertOwner(input.ownerActorId);
    if (!isEphemeral(this.options.messenger)) {
      throw new PersonalSendPreconditionError("Private confirmation cards require Feishu ephemeral messaging", "ephemeral_unavailable");
    }
    const verified = await resolveAndVerifyPersonalRequest(
      {
        accountId: this.options.accountId,
        to: input.to,
        text: input.text,
        mentions: input.mentions,
        replyTo: input.replyTo,
        replyInThread: input.replyInThread,
        clientMessageKey: "preview",
      },
      {
        transport: this.options.transport,
        botIds: this.botIds,
        isAutoReplyGroup: this.options.isAutoReplyGroup,
        isAnchoredBotThread: this.options.isAnchoredBotThread,
      },
    );
    const nowMs = this.now();
    const res = this.options.store.beginEditTask({
      taskId: input.taskId,
      actorId: owner,
      targetId: verified.request.targetId,
      targetLabel: verified.request.targetLabel,
      targetChatId: verified.request.openChatId ?? verified.request.targetId,
      payload: {
        text: verified.request.text,
        mentions: verified.request.mentions,
        replyTo: verified.request.replyTo,
        rootId: verified.request.rootId,
        threadId: verified.request.threadId,
        replyInThread: verified.request.replyInThread,
      },
      payloadRedacted: verified.redacted,
      confirmChatId: input.confirmChatId,
      confirmExpiresAtMs: nowMs + (this.options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TTL_MS),
      nowMs,
    });
    if (!res.ok || !res.task || !res.version) return { ok: false, reason: res.reason };
    const card = renderFeishuPersonalTaskCard({
      taskId: res.task.taskId,
      version: res.version.version,
      mode: "edit",
      accountId: res.task.accountId,
      accountLabel: this.options.accountLabel,
      targetId: res.version.targetId,
      targetLabel: res.version.targetLabel,
      kind: res.task.kind,
      timezone: res.task.timezone,
      schedule: res.task.schedule,
      endAtUtcMs: res.task.endAtUtcMs,
      textPreview: verified.request.text,
      redacted: verified.redacted,
      diffSummary: input.diffSummary,
      status: res.task.status,
      locale: this.options.locale,
    });
    const cardId = await this.options.messenger.sendEphemeralCard(input.confirmChatId, owner, card);
    this.options.store.setVersionCardId(res.task.taskId, res.version.version, cardId);
    return { ok: true, cardMessageId: cardId };
  }

  async handleCardAction(action: PersonalTaskCallbackAction): Promise<boolean> {
    if (!action.actorId || !this.ownerIds.has(action.actorId)) return false;
    const nowMs = this.now();
    const { store, messenger } = this.options;
    const deleteOld = async () => {
      if (action.cardMessageId && isEphemeral(messenger)) {
        try { await messenger.deleteEphemeralCard(action.cardMessageId); } catch (e) { this.options.onError?.(e); }
      }
    };

    if (action.kind === "personal_task_confirm") {
      const res = store.approveTaskVersion({
        taskId: action.taskId,
        version: action.version,
        actorId: action.actorId,
        accountId: this.options.accountId,
        confirmChatId: action.chatId,
        confirmCardId: action.cardMessageId,
        nowMs,
      });
      if (!res.ok) return false;
      await deleteOld();
      return true;
    }

    if (action.kind === "personal_task_cancel") {
      const task = store.getTask(action.taskId);
      if (!task || task.ownerActorId !== action.actorId) return false;
      const ver = store.getTaskVersion(action.taskId, action.version);
      if (
        !ver ||
        !ver.confirmChatId || !action.chatId || ver.confirmChatId !== action.chatId ||
        !ver.confirmCardId || !action.cardMessageId || ver.confirmCardId !== action.cardMessageId
      ) {
        return false;
      }
      const expired = store.expirePendingVersion(action.taskId, action.version, nowMs);
      if (expired) await deleteOld();
      return expired;
    }

    if (action.kind === "personal_task_reconcile_sent" || action.kind === "personal_task_reconcile_skip") {
      const bound = this.reconcileCards.get(action.executionId);
      if (
        !bound ||
        bound.taskId !== action.taskId ||
        !action.chatId || bound.chatId !== action.chatId ||
        !action.cardMessageId || bound.cardMessageId !== action.cardMessageId
      ) {
        return false;
      }
      const res = store.reconcileExecution({
        executionId: action.executionId,
        taskId: action.taskId,
        actorId: action.actorId,
        resolution: action.kind === "personal_task_reconcile_sent" ? "confirmed_sent" : "confirmed_not_sent_skip",
        source: "owner_card_action",
        nowMs,
      });
      if (res.ok) {
        this.reconcileCards.delete(action.executionId);
        await deleteOld();
      }
      return res.ok;
    }

    return false;
  }

  /** Run one deterministic tick over all due active tasks. Safe on repeated wakes. */
  async tick(): Promise<PersonalExecutionRecord[]> {
    if (this.ticking) return [];
    this.ticking = true;
    const processed: PersonalExecutionRecord[] = [];
    const run = (async () => {
      const nowMs = this.now();
      const due = this.options.store.listDueTasks(nowMs, this.options.accountId);
      for (const task of due) {
        if (task.nextRunAtUtcMs === undefined) continue;
        const activeVer = task.activeVersion !== undefined
          ? this.options.store.getTaskVersion(task.taskId, task.activeVersion)
          : undefined;
        let ownershipOk = true;
        if (activeVer && this.options.transport.resolveTarget) {
          try {
            const resolved = await this.options.transport.resolveTarget(activeVer.targetId, this.options.accountId);
            const single = Array.isArray(resolved) ? (resolved.length === 1 ? resolved[0] : null) : resolved;
            ownershipOk = Boolean(
              single && single.id === activeVer.targetId && single.ownershipVerified === true &&
              !single.isBotDm && !single.isMentionFreeGroup &&
              !this.botIds.has(single.id) &&
              !this.options.isAutoReplyGroup?.(single.id) &&
              !(single.openChatId && this.options.isAutoReplyGroup?.(single.openChatId)),
            );
          } catch (error) {
            this.options.onError?.(error);
            ownershipOk = false;
          }
        }
        const claim = this.options.store.claimOnce({
          taskId: task.taskId,
          scheduledAtUtcMs: task.nextRunAtUtcMs,
          accountId: this.options.accountId,
          nowMs,
          verifyTarget: (ver) =>
            ownershipOk &&
            !this.botIds.has(ver.targetId) &&
            !this.options.isAutoReplyGroup?.(ver.targetId) &&
            !(ver.targetChatId && this.options.isAutoReplyGroup?.(ver.targetChatId)) &&
            !(ver.payload?.threadId && this.options.isAnchoredBotThread?.(ver.payload.threadId)),
        });
        if (claim.outcome === "skipped_missed" && claim.execution && claim.task) {
          processed.push(claim.execution);
          this.options.onExecution?.(claim.execution, claim.task);
          continue;
        }
        if (claim.outcome !== "claimed" || !claim.execution || !claim.version?.payload || !claim.task) {
          continue;
        }
        const exec = claim.execution;
        const ver = claim.version;
        const clientMessageKey = exec.clientMessageKey ?? `cmk_${exec.executionId}`;
        const sendTimeoutMs = this.options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
        let receipt: PersonalSendReceipt | null = null;
        let sendError: unknown;
        let timerId: NodeJS.Timeout | undefined;
        try {
          receipt = await Promise.race([
            this.options.transport.sendAsMe({
              accountId: this.options.accountId,
              targetId: ver.targetId,
              targetLabel: ver.targetLabel,
              text: ver.payload!.text,
              mentions: ver.payload!.mentions,
              replyTo: ver.payload!.replyTo,
              rootId: ver.payload!.rootId,
              threadId: ver.payload!.threadId,
              replyInThread: ver.payload!.replyInThread,
              clientMessageKey,
            }),
            new Promise<never>((_, reject) => {
              timerId = setTimeout(() => reject(new Error("Scheduled personal send timed out")), sendTimeoutMs);
            }),
          ]);
        } catch (error) {
          sendError = error;
        } finally {
          if (timerId) clearTimeout(timerId);
        }

        let updated: PersonalExecutionRecord | undefined;
        if (sendError instanceof PersonalSendPreconditionError) {
          updated = this.options.store.completeExecution(exec.executionId, "failed", {
            clientMessageKey,
            errorCode: sendError.code,
          }, this.now());
        } else {
          const expected = { accountId: this.options.accountId, targetId: ver.targetId, clientMessageKey };
          let verified = isReceiptVerified(receipt, expected) ? receipt : null;
          if (!verified && this.options.transport.verifyReceipt) {
            try {
              const readback = await this.options.transport.verifyReceipt({
                clientMessageKey,
                nativeMessageId: receipt?.nativeMessageId,
                targetId: ver.targetId,
                accountId: this.options.accountId,
              });
              if (isReceiptVerified(readback, expected)) verified = readback;
            } catch (error) {
              this.options.onError?.(error);
            }
          }
          if (verified) {
            this.options.personalGate?.recordSentEcho(verified);
            this.options.onVerifiedSend?.(verified);
            updated = this.options.store.completeExecution(exec.executionId, "sent", {
              nativeMessageId: verified.nativeMessageId,
              messageId: verified.messageId,
              clientMessageKey: verified.clientMessageKey ?? clientMessageKey,
            }, this.now());
          } else {
            updated = this.options.store.completeExecution(exec.executionId, "unknown", {
              nativeMessageId: receipt?.nativeMessageId,
              messageId: receipt?.messageId,
              clientMessageKey,
              errorCode: sendError ? redact(sendError instanceof Error ? sendError.message : "send_error").slice(0, 64) : "receipt_unverified",
            }, this.now());
          }
        }
        if (updated) {
          processed.push(updated);
          this.options.onExecution?.(updated, this.options.store.getTask(task.taskId) ?? claim.task);
        }
      }
      this.options.store.pruneSensitivePayloads();
      return processed;
    })();
    this.inFlight.add(run);
    try {
      return await run;
    } finally {
      this.inFlight.delete(run);
      this.ticking = false;
    }
  }

  start(intervalMs = 15_000): void {
    this.stop();
    this.timer = setInterval(() => { void this.tick().catch((e) => this.options.onError?.(e)); }, intervalMs);
    this.timer.unref?.();
  }

  async draftReconcile(input: { executionId: string; ownerActorId: string; confirmChatId: string }): Promise<{ cardMessageId: string }> {
    const owner = this.assertOwner(input.ownerActorId);
    if (!isEphemeral(this.options.messenger)) {
      throw new PersonalSendPreconditionError("Private reconciliation cards require Feishu ephemeral messaging", "ephemeral_unavailable");
    }
    const exec = this.options.store.getExecution(input.executionId);
    if (!exec || exec.status !== "unknown") {
      throw new PersonalSendPreconditionError("Execution is not in unknown state", "not_unknown");
    }
    const task = this.options.store.getTask(exec.taskId);
    const ver = task ? this.options.store.getTaskVersion(exec.taskId, exec.version) : undefined;
    if (!task || !ver || task.ownerActorId !== owner) {
      throw new PersonalSendPreconditionError("Task not found or unauthorized", "owner_unauthorized");
    }
    const card = renderFeishuPersonalTaskCard({
      taskId: task.taskId, version: exec.version, mode: "reconcile", executionId: exec.executionId,
      accountId: task.accountId, accountLabel: this.options.accountLabel,
      targetId: ver.targetId, targetLabel: ver.targetLabel, kind: task.kind,
      timezone: task.timezone, schedule: task.schedule, status: "unknown", locale: this.options.locale,
    });
    const cardMessageId = await this.options.messenger.sendEphemeralCard(input.confirmChatId, owner, card);
    if (this.reconcileCards.size >= 1024) {
      const oldest = this.reconcileCards.keys().next().value;
      if (oldest !== undefined) this.reconcileCards.delete(oldest);
    }
    this.reconcileCards.set(exec.executionId, { taskId: task.taskId, chatId: input.confirmChatId, cardMessageId });
    return { cardMessageId };
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async drain(): Promise<void> {
    this.stop();
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }
}
