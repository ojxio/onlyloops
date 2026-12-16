import type { BotDetails } from "./feishu-auth.js";
import { randomBytes } from "node:crypto";
import { LarkCliEventSource, parseFeishuInboundEvent, type LarkCliEventOptions } from "./index.js";

export const consoleSteps = [
  "Feishu developer console (https://open.feishu.cn/app): enable Bot and make it available to you.",
  "Under Events & Callbacks, use long connections. Add event im.message.receive_v1 and callback card.action.trigger.",
  "Grant message permissions (including im:message.p2p_msg:readonly for DMs and im:message:send_as_bot), then publish the version.",
].join("\n");

type Match = { user: string; chat: string; type: "p2p" | "group" };

export function discoverIds(profile: string, details: BotDetails, mode: "pair" | "ids",
  spawn?: LarkCliEventOptions["spawn"], signals: NodeJS.EventEmitter = process, subscribe?: LarkCliEventOptions["subscribe"],
  onReady?: (code: string) => void) {
  const code = `onlyloops-${randomBytes(8).toString("hex")}`;
  const { botIds } = details;
  const self = new Set(botIds);
  const hint = "Check the profile, published im.message.receive_v1 event and message permissions, then retry the same command.";
  return new Promise<Match>((resolve, reject) => {
    let listening = false;
    function ready() {
      if (listening) return;
      listening = true;
      clearTimeout(timer);
      timer = setTimeout(() => finish(new Error(`No matching message in 5 minutes. ${hint}`)), 300_000);
      if (onReady) return onReady(code);
      console.error(`Profile ${profile}: open the bot's private chat.`);
      if (details.chatUrl) console.error(details.chatUrl);
      if (details.name) console.error(`Search for "${details.name}" in Feishu.`);
      console.error("Send this exact text within 5 minutes:");
      if (mode === "ids") console.error("For a group ID, add the bot to the group and @mention it followed by this text instead.");
      console.error(code);
    }
    const source = new LarkCliEventSource({
      onReady: ready,
      profile, botIds, spawn, subscribe, messagesOnly: true,
      // Discovery must never dispatch messages to a session.
      authorize: () => false,
      onEvent(_, event) {
        if (!listening) return;
        const msg = parseFeishuInboundEvent(event, self);
        if (!msg?.messageId || msg.senderType !== "user" || msg.kind !== "text" || self.has(msg.senderId) ||
            !/^ou_[\w-]+$/.test(msg.senderId) || !/^oc_[\w-]+$/.test(msg.chatId)) return;
        if (msg.chatType === "group" && mode === "ids") {
          if (!msg.mentions.some(m => m.id && self.has(m.id)) || msg.text.trim() !== code) return;
        } else if (msg.chatType !== "p2p" || msg.rawText.trim() !== code) return;
        finish({ user: msg.senderId, chat: msg.chatId, type: msg.chatType });
      },
      onExit(_, status, signal) { finish(new Error(`Feishu listener exited (${signal ?? status}). ${hint}`)); },
      onError() { finish(new Error(`Feishu listener failed. ${hint}`)); },
    });
    const cancel = () => finish(new Error("Feishu discovery cancelled."));
    let timer = setTimeout(() => finish(new Error(`Feishu listener did not become ready in 30 seconds. ${hint}`)), 30_000);
    function finish(result: Match | Error) {
      clearTimeout(timer);
      signals.off("SIGINT", cancel);
      signals.off("SIGTERM", cancel);
      source.stop();
      if (result instanceof Error) reject(result);
      else resolve(result);
    }
    signals.once("SIGINT", cancel);
    signals.once("SIGTERM", cancel);
    try {
      if (!onReady) console.error("Connecting to Feishu. Wait for the code before sending a message.");
      source.start({ handleMessage() {}, handleCardCallback() {} });
    } catch { finish(new Error(`Cannot start Feishu listener. ${hint}`)); }
  });
}

export function showIds({ user, chat, type }: Match) {
  console.log(`Sender open_id: ${user}\n${type === "group" ? "Group" : "Private"} chat_id: ${chat}`);
  console.log(`To restrict access to this sender in this chat: --allow-user ${user} --allow-chat ${chat}`);
}
