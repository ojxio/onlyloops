import type { Conversation } from "./feishu-conversation.js";
import type { PersonalSendGate } from "./personal-send.js";
import type { RecallPersonalMessageFn, StartPersonalDraftFn } from "./personal-send-command.js";

/**
 * Bind `onlyloops feishu send --as me` and `recall --as me` strictly to the
 * active turn's immutable snapshot (`turnId`, `anchor`, `threadId`, `senderId`).
 * The model cannot forge or override any authority field.
 */
export function buildPersonalSessionHooks(
  gate: PersonalSendGate | undefined,
  getConversation: () => Conversation | undefined,
  sessionId: string,
  chatId: string,
): { draftPersonalSend?: StartPersonalDraftFn; recallPersonalSend?: RecallPersonalMessageFn } {
  if (!gate) return {};
  return {
    draftPersonalSend: async (payload, signal) => {
      const act = getConversation()?.active;
      if (!act?.senderId) {
        return {
          status: "failed",
          error: "No active verified owner turn",
          errorCode: "owner_missing",
        };
      }
      const out = await gate.draft({
        ...payload,
        sessionId,
        turnKey: act.turnId,
        ownerActorId: act.senderId,
        chatId,
        threadId: act.threadId,
        replyToMessageId: act.anchor,
        signal,
      });
      if (out.status === "pending") act.personalDraftCreated = true;
      const { outcome: _ignored, ...summary } = out;
      return summary;
    },
    recallPersonalSend: async (nativeMessageId) => {
      const act = getConversation()?.active;
      if (!act?.senderId) {
        return {
          status: "failed",
          error: "No active verified owner turn",
          errorCode: "owner_missing",
        };
      }
      return gate.recall(nativeMessageId, act.senderId);
    },
  };
}
