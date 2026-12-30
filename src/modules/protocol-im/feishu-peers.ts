import type { PeerInboundMessage, PeerOutboundTransport, PeerReplySource } from "../peer-exchange/index.js";
import { renderFeishuApprovalCard } from "./feishu-cards.js";
import type { LarkCliMessenger } from "./lark-cli.js";
import { PersonalSendUnknownError, type PersonalSendGate } from "./personal-send.js";
import type { ApprovalGate } from "./primitives.js";

export function createFeishuPeerTransport(options: {
  messenger: LarkCliMessenger; personalGate?: PersonalSendGate; approvalGate?: ApprovalGate;
}): PeerOutboundTransport {
  const { messenger, personalGate, approvalGate } = options;
  return {
    isBotInChat: id => messenger.isBotInChat(id),
    sendAsBot: req => req.replyTo ? messenger.replyText(req.replyTo, req.text, req) : messenger.sendText(req.chatId, req.text, req),
    async confirmBot(req) {
      if (!approvalGate || !req.ownerActorId || !req.confirmChatId) return false;
      return approvalGate.requestApproval({ sessionId: req.sessionId, signal: req.signal, ownerActorId: req.ownerActorId,
        command: req.text, reason: `Send a bot message to ${req.chatId}`, riskLevel: "medium" }, async approval => {
        const card = renderFeishuApprovalCard(approval);
        if (req.confirmReplyToMessageId) await messenger.replyCard(req.confirmReplyToMessageId, card, { replyInThread: !!req.confirmThreadId });
        else await messenger.sendCard(req.confirmChatId!, card);
      });
    },
    async sendAsPersonal(req) {
      if (!personalGate || !req.ownerActorId || !req.confirmChatId) throw new Error("Personal sends require an owner and confirmation chat");
      const result = await personalGate.sendAsMe({ ...req, to: req.chatId, chatId: req.confirmChatId,
        threadId: req.confirmThreadId, replyToMessageId: req.confirmReplyToMessageId });
      if (result.status === "unknown") {
        throw new PersonalSendUnknownError(result.error ?? "Personal send outcome is unknown; verify target chat before retrying.", result);
      }
      if (result.status !== "sent") throw new Error(result.error ?? `Personal send ${result.status}`);
      return result;
    },
  };
}
export function createFeishuPeerReplySource(messenger: LarkCliMessenger): PeerReplySource & { onPeerMessage(msg: PeerInboundMessage): void } {
  const listeners = new Set<(msg: PeerInboundMessage) => void>();
  return {
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    onPeerMessage(msg) { for (const fn of listeners) fn(msg); },
    readMessage: id => messenger.getMessage(id),
    async fetchHistory(_chatId, { threadId, rootId }) {
      const thread = threadId ?? (rootId && (await messenger.getMessage(rootId))?.threadId);
      return thread ? messenger.listThreadMessages(thread) : [];
    },
  };
}
