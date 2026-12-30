import { getIMMessages, type IMLocale } from "./i18n.js";
import { redact } from "./redact.js";
import { FEISHU_CARD_MAX_BYTES, type FeishuCard } from "./feishu-cards.js";
import type { PersonalLedgerStatus, PersonalScheduleSpec, PersonalTaskKind, PersonalTaskStatus } from "./personal-send-store.js";

export interface PersonalSendCardState {
  draftId: string;
  accountLabel?: string;
  accountId?: string;
  mentions?: { id: string; name?: string }[];
  targetId: string;
  targetLabel?: string;
  targetOrg?: string;
  targetKind?: "chat" | "dm";
  text: string;
  redacted?: boolean;
  replyTo?: string;
  rootId?: string;
  threadId?: string;
  replyInThread?: boolean;
  status: PersonalLedgerStatus | "allowlisted_sent";
  error?: string;
  nativeMessageId?: string;
  messageId?: string;
  locale?: IMLocale | string;
}

export interface PersonalTaskCardState {
  taskId: string;
  version: number;
  mode: "create" | "edit" | "resume" | "status" | "reconcile";
  executionId?: string;
  accountLabel?: string;
  accountId?: string;
  targetId: string;
  targetLabel?: string;
  kind: PersonalTaskKind;
  timezone: string;
  schedule: PersonalScheduleSpec;
  nextRunAtUtcMs?: number;
  endAtUtcMs?: number;
  textPreview?: string;
  redacted?: boolean;
  status: PersonalTaskStatus | "unknown" | "skipped_missed" | "confirmed_sent" | "confirmed_not_sent_skip";
  diffSummary?: string;
  error?: string;
  locale?: IMLocale | string;
}

function byteLen(obj: unknown): number {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

function clipText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function formatScheduleLine(schedule: PersonalScheduleSpec, timeZone: string): string {
  const hhmm = (h: number, m: number) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  if (schedule.kind === "once") {
    const formatted = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(schedule.runAtUtcMs));
    return `${formatted} (${timeZone})`;
  }
  if (schedule.kind === "daily") {
    return `daily ${hhmm(schedule.hour, schedule.minute)} (${timeZone})`;
  }
  return `weekly [${schedule.weekdays.join(",")}] ${hhmm(schedule.hour, schedule.minute)} (${timeZone})`;
}

function headerColor(status: string): string {
  if (status === "pending" || status === "pending_confirm") return "orange";
  if (status === "unknown") return "red";
  if (status === "sent" || status === "active" || status === "confirmed_sent") return "green";
  return "grey";
}

function makeButton(
  label: string,
  value: Record<string, unknown>,
  type: "primary" | "danger" | "default" = "default",
) {
  return {
    tag: "button",
    text: { tag: "plain_text", content: clipText(label, 80) },
    type,
    size: "small",
    behaviors: [{ type: "callback", value }],
  };
}

/**
 * Render an owner-only ephemeral confirmation / receipt card for an immediate
 * personal send. Never includes an "always allow" button.
 */
export function renderFeishuPersonalSendCard(draft: PersonalSendCardState): FeishuCard {
  const m = getIMMessages(draft.locale);
  const safeText = redact(draft.text);
  const wasRedacted = Boolean(draft.redacted) || safeText !== draft.text;
  const headerLines: string[] = [];

  headerLines.push(m.personalSendStatusLabel(draft.status));
  if (draft.accountLabel || draft.accountId) {
    headerLines.push(`${m.personalSendAccountLabel}: ${draft.accountLabel ?? draft.accountId}${draft.accountId && draft.accountLabel ? ` (${draft.accountId})` : ""}`);
  }
  const targetMeta = [draft.targetOrg, draft.targetId].filter(Boolean).join(" · ");
  headerLines.push(`${m.personalSendToLabel}: ${draft.targetLabel ?? draft.targetId}${targetMeta ? ` (${targetMeta})` : ""}`);
  if (draft.mentions?.length) {
    const rendered = draft.mentions.map((x) => (x.name ? `${x.name} (${x.id})` : x.id)).join(", ");
    headerLines.push(`${m.personalSendMentionsLabel}: ${rendered}`);
  }
  if (draft.replyTo) {
    headerLines.push(`${m.personalSendReplyToLabel}: ${draft.replyTo}`);
  }
  if (draft.rootId) {
    headerLines.push(`${m.personalSendRootLabel}: ${draft.rootId}`);
  }
  if (draft.replyInThread !== undefined) {
    headerLines.push(`${m.personalSendInThreadLabel}: ${String(draft.replyInThread)}`);
  }
  if (draft.nativeMessageId) {
    headerLines.push(`${m.personalSendNativeIdLabel}: ${draft.nativeMessageId}`);
  }
  if (draft.messageId) {
    headerLines.push(`${m.personalSendOpenIdLabel}: ${draft.messageId}`);
  } else if (draft.status === "sent" && draft.nativeMessageId) {
    headerLines.push(m.personalSendUntrackedHint);
  }
  if (wasRedacted) {
    headerLines.push(m.personalSendRedactedNotice);
  }
  if (draft.status === "unknown") {
    headerLines.push(m.personalSendUnknownWarning);
  }
  if (draft.error) {
    headerLines.push(clipText(redact(draft.error), 160));
  }

  const elements: unknown[] = [
    { tag: "div", text: { tag: "plain_text", content: [...headerLines, "", safeText].join("\n") } },
  ];
  if (draft.status === "pending") {
    elements.push(
      makeButton(m.personalSendConfirmBtn, { onlyloops_action: "personal_send_once", draftId: draft.draftId }, "primary"),
      makeButton(m.personalSendCancelBtn, { onlyloops_action: "personal_send_cancel", draftId: draft.draftId }, "default"),
    );
  }

  const card = {
    schema: "2.0",
    config: { width_mode: "default" },
    header: {
      template: headerColor(draft.status),
      title: { tag: "plain_text", content: clipText(m.personalSendCardTitle, 100) },
    },
    body: { elements },
  } as FeishuCard;

  if (byteLen(card) > FEISHU_CARD_MAX_BYTES) {
    throw new Error("Personal message exceeds the confirmation card budget");
  }
  return card;
}

/**
 * Render an owner-only ephemeral card for scheduled task creation, revision,
 * resume confirmation, or manual reconciliation of an `unknown` execution.
 */
export function renderFeishuPersonalTaskCard(state: PersonalTaskCardState): FeishuCard {
  const m = getIMMessages(state.locale);
  const lines: string[] = [
    `${m.personalTaskIdLabel}: ${state.taskId} (v${state.version})`,
    m.personalSendStatusLabel(state.status),
  ];
  if (state.accountLabel || state.accountId) {
    lines.push(`${m.personalSendAccountLabel}: ${state.accountLabel ?? state.accountId}`);
  }
  lines.push(`${m.personalSendToLabel}: ${state.targetLabel ?? state.targetId} (${state.targetId})`);
  lines.push(`${m.personalTaskScheduleLabel}: ${formatScheduleLine(state.schedule, state.timezone)}`);
  if (state.endAtUtcMs !== undefined) {
    lines.push(`${m.personalTaskExpiresLabel}: ${new Date(state.endAtUtcMs).toISOString()}`);
  }
  if (state.diffSummary) {
    lines.push(`${m.personalTaskDiffLabel}: ${redact(clipText(state.diffSummary, 240))}`);
  }
  if (state.redacted) {
    lines.push(m.personalSendRedactedNotice);
  }
  if (state.status === "unknown") {
    lines.push(m.personalSendUnknownWarning);
  }
  if (state.error) {
    lines.push(clipText(redact(state.error), 160));
  }
  if (state.textPreview !== undefined) {
    lines.push("", redact(state.textPreview));
  }

  const elements: unknown[] = [
    { tag: "div", text: { tag: "plain_text", content: lines.join("\n") } },
  ];

  if (state.mode === "create" || state.mode === "edit" || state.mode === "resume") {
    elements.push(
      makeButton(m.personalTaskConfirmBtn, {
        onlyloops_action: "personal_task_confirm",
        taskId: state.taskId,
        version: state.version,
      }, "primary"),
      makeButton(m.personalSendCancelBtn, {
        onlyloops_action: "personal_task_cancel",
        taskId: state.taskId,
        version: state.version,
      }, "default"),
    );
  } else if (state.mode === "reconcile" && state.executionId) {
    elements.push(
      makeButton(m.personalTaskReconcileSentBtn, {
        onlyloops_action: "personal_task_reconcile_sent",
        taskId: state.taskId,
        executionId: state.executionId,
      }, "primary"),
      makeButton(m.personalTaskReconcileSkipBtn, {
        onlyloops_action: "personal_task_reconcile_skip",
        taskId: state.taskId,
        executionId: state.executionId,
      }, "danger"),
    );
  }

  const title = state.mode === "reconcile"
    ? m.personalTaskReconcileTitle
    : state.mode === "edit"
      ? m.personalTaskEditTitle
      : state.mode === "resume"
        ? m.personalTaskResumeTitle
        : m.personalTaskCardTitle;

  const card = {
    schema: "2.0",
    config: { width_mode: "default" },
    header: {
      template: headerColor(state.status),
      title: { tag: "plain_text", content: clipText(title, 100) },
    },
    body: { elements },
  } as FeishuCard;

  if (byteLen(card) > FEISHU_CARD_MAX_BYTES) {
    throw new Error("Personal task card exceeds the confirmation card budget");
  }
  return card;
}
