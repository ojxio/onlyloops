import { getIMMessages, type IMLocale } from "./i18n.js";
import { redact } from "./redact.js";
import { FEISHU_CARD_MAX_BYTES, type FeishuCard } from "./feishu-cards.js";

export type PersonalSendCardStatus =
  | "pending"
  | "sent"
  | "failed"
  | "unknown"
  | "cancelled"
  | "superseded"
  | "expired";

export interface PersonalSendCardState {
  draftId: string;
  accountLabel?: string;
  accountId?: string;
  mentions?: { id: string; name?: string }[];
  targetId: string;
  openChatId?: string;
  region?: "feishu" | "lark";
  jumpUrl?: string;
  targetLabel?: string;
  targetOrg?: string;
  targetKind?: "chat" | "dm";
  text: string;
  redacted?: boolean;
  replyTo?: string;
  rootId?: string;
  threadId?: string;
  replyInThread?: boolean;
  status: PersonalSendCardStatus;
  error?: string;
  nativeMessageId?: string;
  messageId?: string;
  locale?: IMLocale | string;
}

function byteLen(obj: unknown): number {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

function clipText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}

function headerColor(status: PersonalSendCardStatus): string {
  if (status === "pending") return "orange";
  if (status === "unknown") return "red";
  if (status === "sent") return "green";
  return "grey";
}

function makeButton(
  label: string,
  value: Record<string, unknown>,
  type: "primary" | "default" = "default",
) {
  return {
    tag: "button",
    text: { tag: "plain_text", content: clipText(label, 80) },
    type,
    size: "small",
    behaviors: [{ type: "callback", value }],
  };
}

export function buildPersonalJumpUrl(target: {
  openChatId?: string;
  targetId: string;
  threadId?: string;
  region?: "feishu" | "lark";
}): string | undefined {
  const host = target.region === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
  if (target.openChatId && target.threadId?.startsWith("omt_")) {
    return `https://${host}/client/thread/open?open_chat_id=${encodeURIComponent(target.openChatId)}&open_thread_id=${encodeURIComponent(target.threadId)}`;
  }
  if (target.openChatId) {
    return `https://${host}/client/chat/open?openChatId=${encodeURIComponent(target.openChatId)}`;
  }
  if (/^\d+$/.test(target.targetId)) {
    return `https://${host}/client/chat/open?chatId=${encodeURIComponent(target.targetId)}`;
  }
  return undefined;
}

/**
 * Render an owner-only ephemeral confirmation / receipt card for a personal send.
 * Never includes an "always allow" bypass button.
 */
export function renderFeishuPersonalSendCard(draft: PersonalSendCardState): FeishuCard {
  const m = getIMMessages(draft.locale);
  const safeText = redact(draft.text);
  const wasRedacted = Boolean(draft.redacted) || safeText !== draft.text;
  const lines: string[] = [m.personalSendStatusLabel(draft.status)];

  if (draft.accountLabel || draft.accountId) {
    const label = draft.accountLabel ?? draft.accountId;
    lines.push(`${m.personalSendAccountLabel}: ${label}${draft.accountLabel && draft.accountId ? ` (${draft.accountId})` : ""}`);
  }
  const targetMeta = [draft.targetOrg, draft.targetId].filter(Boolean).join(" · ");
  lines.push(`${m.personalSendToLabel}: ${draft.targetLabel ?? draft.targetId}${targetMeta ? ` (${targetMeta})` : ""}`);
  if (draft.mentions?.length) {
    lines.push(`${m.personalSendMentionsLabel}: ${draft.mentions.map((x) => (x.name ? `${x.name} (${x.id})` : x.id)).join(", ")}`);
  }
  if (draft.replyTo) lines.push(`${m.personalSendReplyToLabel}: ${draft.replyTo}`);
  if (draft.rootId) lines.push(`${m.personalSendRootLabel}: ${draft.rootId}`);
  if (draft.replyInThread !== undefined) lines.push(`${m.personalSendInThreadLabel}: ${String(draft.replyInThread)}`);
  if (draft.nativeMessageId) lines.push(`${m.personalSendNativeIdLabel}: ${draft.nativeMessageId}`);
  if (draft.messageId) lines.push(`${m.personalSendOpenIdLabel}: ${draft.messageId}`);
  else if (draft.status === "sent" && draft.nativeMessageId) lines.push(m.personalSendUntrackedHint);
  if (wasRedacted) lines.push(m.personalSendRedactedNotice);
  if (draft.status === "unknown") lines.push(m.personalSendUnknownWarning);
  if (draft.error) lines.push(clipText(redact(draft.error), 160));

  const elements: unknown[] = [
    { tag: "div", text: { tag: "plain_text", content: [...lines, "", safeText].join("\n") } },
  ];
  if (draft.status === "pending") {
    elements.push(
      makeButton(m.personalSendConfirmBtn, { onlyloops_action: "personal_send_once", draftId: draft.draftId }, "primary"),
      makeButton(m.personalSendCancelBtn, { onlyloops_action: "personal_send_cancel", draftId: draft.draftId }, "default"),
    );
  } else if (draft.status === "sent") {
    const jumpUrl = draft.jumpUrl ?? buildPersonalJumpUrl({
      openChatId: draft.openChatId,
      targetId: draft.targetId,
      threadId: draft.threadId,
      region: draft.region,
    });
    if (jumpUrl) {
      elements.push({
        tag: "button",
        text: { tag: "plain_text", content: clipText(m.personalSendJumpBtn, 80) },
        type: "default",
        size: "small",
        behaviors: [{ type: "open_url", default_url: jumpUrl }],
      });
    }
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
