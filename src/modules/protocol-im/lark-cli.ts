import { historyParams, parseHistoryPage } from "./feishu-history-api.js";
import type { FeishuHistoryScope } from "./feishu-openapi.js";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { PeerInboundMessage, PeerSendRequest } from "../peer-exchange/index.js";
import {
  extractFeishuEventImages,
  extractFeishuEventText,
  parseFeishuInboundEvent,
  parsePeerMessage,
  wireText,
} from "./peer-message.js";
import { createInterface } from "node:readline";
import type { FeishuCotEvent, FeishuCotHandle } from "./feishu-cot.js";
import { classifyFeishuError } from "./feishu-openapi.js";
import type { FeishuMessenger } from "./feishu-bridge.js";
import { addBounded } from "./feishu-anchors.js";
import { FeishuInbox, fromParsedEvent, type AdmittedMessage } from "./feishu-inbox.js";
import type { FeishuCard } from "./feishu-cards.js";

export type LarkCliRunner = (args: string[], input: string, opts?: { cwd?: string; signal?: AbortSignal }) => Promise<string>;
function historyErrorCode(result: { data?: { code?: unknown }; error?: { code?: unknown }; code?: unknown }) {
  return [result?.data?.code, result?.error?.code, result?.code].find(
    value => (typeof value === "number" || typeof value === "string") && /^[1-9]\d*$/.test(String(value)),
  );
}

const run: LarkCliRunner = (args, input, opts) => new Promise((resolve, reject) => {
  const child = execFile("lark-cli", args, { cwd: opts?.cwd, signal: opts?.signal, timeout: 30000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (!error) return resolve(stdout);
    const failure = new Error(`lark-cli ${args.slice(0, 2).join(" ")} exited ${error.code ?? error.signal}: ${stderr.trim() || error.message}`, { cause: error });
    // Preserve structured API errors independently of localized CLI diagnostics.
    if (!error.killed && !error.signal && args[0] === "api") {
      for (const output of [stderr, stdout]) {
        try {
          const response = JSON.parse(output);
          if (args[1] === "GET") {
            const code = historyErrorCode(response);
            if (code !== undefined) return reject(classifyFeishuError(new Error(`Feishu GET failed (${code})`), code));
            continue;
          }
          const code = response?.error?.code ?? response?.code;
          if (Number.isInteger(code) && code > 0) {
            return reject(classifyFeishuError(failure, code));
          }
        } catch { /* Plain diagnostic, no API code available. */ }
      }
    }
    reject(failure);
  });
  child.stdin?.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") reject(error); });
  child.stdin?.end(input);
});
const profileArgs = (profile?: string) => profile ? ["--profile", profile] : [];

export { extractFeishuEventImages, extractFeishuEventText };

export class LarkCliMessenger implements FeishuMessenger {
  constructor(private readonly options: { profile?: string; appId?: string; runner?: LarkCliRunner } = {}) {}
  private execute(args: string[], input: string, opts?: { cwd?: string; signal?: AbortSignal }) {
    const runner = this.options.runner ?? run;
    const fullArgs = [...args, ...profileArgs(this.options.profile)];
    return opts ? runner(fullArgs, input, opts) : runner(fullArgs, input);
  }
  private async post(args: string[], body: object) {
    const output = await this.execute(["api", "POST", ...args, "--as", "bot", "--data", "-"], JSON.stringify(body));
    const result = JSON.parse(output);
    const data = result.data?.data ?? result.data ?? result;
    const id = data.message_id;
    if (typeof id !== "string" || !id) throw new Error("lark-cli message response missing message_id");
    return { messageId: id, rootId: typeof data.root_id === "string" ? data.root_id : undefined, threadId: typeof data.thread_id === "string" ? data.thread_id : undefined };
  }
  sendCard(chatId: string, card: FeishuCard, opts?: { uuid?: string }) {
    return this.post(["/open-apis/im/v1/messages", "--params", '{"receive_id_type":"chat_id"}'], {
      receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card), ...(opts?.uuid && { uuid: opts.uuid }),
    }).then(r => r.messageId);
  }
  replyCard(messageId: string, card: FeishuCard, opts?: { uuid?: string; replyInThread?: boolean }) {
    return this.post([`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`], {
      msg_type: "interactive", content: JSON.stringify(card), ...(opts?.replyInThread && { reply_in_thread: true }), ...(opts?.uuid && { uuid: opts.uuid }),
    }).then(r => r.messageId);
  }
  async deleteMessage(messageId: string) {
    await this.execute(["api", "DELETE", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, "--as", "bot"], "");
  }
  sendText(chatId: string, text: string, opts?: Pick<PeerSendRequest, "mentions">) {
    return this.post(["/open-apis/im/v1/messages", "--params", '{"receive_id_type":"chat_id"}'], {
      receive_id: chatId, msg_type: "text", content: wireText(text, opts?.mentions),
    });
  }
  replyText(messageId: string, text: string, opts?: Pick<PeerSendRequest, "mentions" | "replyInThread">) {
    return this.post([`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`], {
      msg_type: "text", content: wireText(text, opts?.mentions), reply_in_thread: opts?.replyInThread,
    });
  }
  private async get(path: string, params?: object, signal?: AbortSignal) {
    const output = await this.execute(["api", "GET", path, ...(params ? ["--params", JSON.stringify(params)] : []), "--as", "bot"], "", signal ? { signal } : undefined);
    const result = JSON.parse(output);
    const code = historyErrorCode(result);
    if (code !== undefined) throw classifyFeishuError(new Error(`Feishu GET failed (${code})`), code);
    if (result.ok === false) throw new Error("Feishu GET failed");
    return result.data?.data ?? result.data ?? result;
  }
  listBotChats(limit: number, cursor?: string) {
    return this.get("/open-apis/im/v1/chats", {
      sort_type: "ByActiveTimeDesc", page_size: limit, page_token: cursor,
    });
  }
  private async readMessage(messageId: string, signal?: AbortSignal) {
    const data = await this.get(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, { card_msg_content_type: "user_card_content" }, signal);
    return data.items?.[0];
  }
  async getMessage(messageId: string) {
    return parsePeerMessage(await this.readMessage(messageId));
  }
  async getInboundSnapshot(messageId: string, signal?: AbortSignal) {
    return parseFeishuInboundEvent(await this.readMessage(messageId, signal));
  }
  private async historyPage(type: "thread" | "chat", id: string, pageToken?: string, signal?: AbortSignal) {
    const data = await this.get("/open-apis/im/v1/messages", historyParams(type, id, pageToken), signal);
    return parseHistoryPage(data);
  }
  listScopeMessages({ chatId, threadId }: FeishuHistoryScope, pageToken?: string, signal?: AbortSignal) {
    return this.historyPage(threadId ? "thread" : "chat", threadId ?? chatId, pageToken, signal);
  }
  async listThreadMessages(threadId: string) {
    return (await this.historyPage("thread", threadId)).items.reverse();
  }
  async downloadResource(messageId: string, fileKey: string, type: "image" | "file", destPath: string): Promise<string> {
    const resolved = path.resolve(destPath);
    const dir = path.dirname(resolved);
    const fileName = path.basename(resolved);
    fs.mkdirSync(dir, { recursive: true });
    await this.execute([
      "im",
      "+messages-resources-download",
      "--message-id",
      messageId,
      "--file-key",
      fileKey,
      "--type",
      type,
      "--output",
      fileName,
      "--as",
      "bot",
    ], "", { cwd: dir });
    return resolved;
  }
  async isBotInChat(chatId: string) {
    const data = await this.get(`/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`);
    if (typeof data.is_in_chat !== "boolean") throw new Error("Bot membership response missing is_in_chat");
    return data.is_in_chat;
  }
  async patchCard(messageId: string, card: FeishuCard) {
    await this.execute(["api", "PATCH", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, "--as", "bot", "--data", "-"], JSON.stringify({ content: JSON.stringify(card) }));
  }
  async sendEphemeralCard(chatId: string, openId: string, card: FeishuCard): Promise<string> {
    const output = await this.execute(
      ["api", "POST", "/open-apis/ephemeral/v1/send", "--as", "bot", "--data", "-"],
      JSON.stringify({ chat_id: chatId, open_id: openId, msg_type: "interactive", card }),
    );
    const result = JSON.parse(output);
    const data = result.data?.data ?? result.data ?? result;
    const id = data.message_id;
    if (typeof id !== "string" || !id) throw new Error("lark-cli ephemeral send response missing message_id");
    return id;
  }
  async deleteEphemeralCard(messageId: string): Promise<void> {
    try {
      await this.execute(
        ["api", "POST", "/open-apis/ephemeral/v1/delete", "--as", "bot", "--data", "-"],
        JSON.stringify({ message_id: messageId }),
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
      if (msg.includes("already deleted") || msg.includes("not found") || msg.includes("does not exist") || msg.includes("recalled")) {
        return;
      }
      throw error;
    }
  }
  async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    const output = await this.execute(
      ["api", "POST", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, "--as", "bot", "--data", "-"],
      JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
    );
    const result = JSON.parse(output);
    const data = result.data?.data ?? result.data ?? result;
    return typeof data.reaction_id === "string" && data.reaction_id ? data.reaction_id : undefined;
  }
  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    const base = `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`;
    if (reactionId.startsWith("emoji:")) {
      const emoji = reactionId.slice("emoji:".length);
      if (!emoji) return;
      let pageToken: string | undefined;
      for (let page = 0; page < 5; page++) {
        const data = await this.get(base, { reaction_type: emoji, ...(pageToken ? { page_token: pageToken } : {}) });
        const items: Array<{ reaction_id?: string; operator?: { operator_id?: string; operator_type?: string } }> = data.items ?? [];
        for (const item of items) {
          if (item.operator?.operator_type !== "app" || !item.reaction_id) continue;
          if (this.options.appId && item.operator.operator_id && item.operator.operator_id !== this.options.appId) continue;
          try {
            await this.execute(["api", "DELETE", `${base}/${encodeURIComponent(item.reaction_id)}`, "--as", "bot"], "");
          } catch {
            // Another app's reaction in a multi-bot chat cannot be deleted; continue cleaning up ours.
          }
        }
        if (!data.has_more || typeof data.page_token !== "string" || !data.page_token) break;
        pageToken = data.page_token;
      }
      return;
    }
    await this.execute(["api", "DELETE", `${base}/${encodeURIComponent(reactionId)}`, "--as", "bot"], "");
  }
  async createCot(chatId: string, opts?: { originMessageId?: string; replyInThread?: boolean }): Promise<FeishuCotHandle> {
    const body: Record<string, unknown> = {
      receive_id: chatId,
      enable_badge: false,
      update_feed_rank: false,
      cot_hidden: false,
    };
    if (opts?.originMessageId) {
      body.origin_message_id = opts.originMessageId;
      body.reply_in_thread = opts.replyInThread ?? true;
    }
    const output = await this.execute(
      ["api", "POST", "/open-apis/im/v1/message_cot", "--params", '{"receive_id_type":"chat_id"}', "--as", "bot", "--data", "-"],
      JSON.stringify(body),
    );
    const result = JSON.parse(output);
    const data = result.data?.data ?? result.data ?? result;
    const messageId = data.message_id;
    const cotId = data.cot_id;
    if (typeof messageId !== "string" || !messageId || typeof cotId !== "string" || !cotId) {
      throw new Error("lark-cli message_cot response missing message_id or cot_id");
    }
    return { messageId, cotId };
  }
  async appendCot(cotId: string, messageId: string, events: FeishuCotEvent[]): Promise<void> {
    await this.execute(
      ["api", "PUT", "/open-apis/im/v1/message_cot", "--as", "bot", "--data", "-"],
      JSON.stringify({ cot_id: cotId, message_id: messageId, events }),
    );
  }
  async completeCot(cotId: string, messageId: string, reason: "done" | "error"): Promise<void> {
    await this.execute(
      [
        "api",
        "POST",
        `/open-apis/im/v1/message_cot/complete/${encodeURIComponent(cotId)}`,
        "--params",
        JSON.stringify({ message_id: messageId, reason }),
        "--as",
        "bot",
      ],
      "",
    );
  }
}

export interface LarkCliEventHandlers {
  handleMessage(message: AdmittedMessage): unknown;
  handleCardCallback(payload: unknown): unknown;
}
export type FeishuSubscription = (callbacks: {
  ready(): void;
  event(key: "im.message.receive_v1" | "card.action.trigger", payload: unknown): void;
  disconnected(): void;
}) => () => void;

export interface LarkCliEventOptions {
  subscribe?: FeishuSubscription;
  messagesOnly?: boolean;
  profile?: string;
  botIds?: string[];
  spawn?: (command: string, args: string[]) => ChildProcessWithoutNullStreams;
  onError?(error: unknown): void;
  onReady?(eventKey: string, line: string): void;
  onEvent?(eventKey: string, event: Record<string, unknown>): void;
  onExit?(eventKey: string, code: number | null, signal: NodeJS.Signals | null): void;
  onPeerMessage?(msg: PeerInboundMessage): unknown;
  shouldCapturePeer?(msg: PeerInboundMessage): boolean;
  authorize(chatId: string, actorId: string): boolean;
}
// An unexpected consumer exit stops both streams and reports through onError.
// The host owns reconnect timing and backoff. Reusing this source retains recent IDs.
export class LarkCliEventSource {
  private readonly inbox = new FeishuInbox();
  private readonly cardEvents = new Set<string>();
  private unsubscribe?: () => void;
  private readonly consumers = new Map<ChildProcessWithoutNullStreams, () => void>();
  constructor(private readonly options: LarkCliEventOptions) {}
  start(handlers: LarkCliEventHandlers, inbox = this.inbox) {
    if (this.consumers.size || this.unsubscribe) return;
    const botIds = new Set(this.options.botIds ?? []);
    const report = this.options.onError ?? console.error;
    const receive = (key: string, line: string) => {
      try {
        const payload = JSON.parse(line);
        if (payload.header?.event_type && payload.header.event_type !== key) return;
        const raw = payload.event ?? payload;
        const event = raw.message ? { ...raw.message, sender: raw.sender, sender_type: raw.sender?.sender_type } : raw;
        if (key === "card.action.trigger" && event?.context) {
          event.chat_id ??= event.context.open_chat_id;
          event.open_message_id ??= event.context.open_message_id;
        }
        if (event && typeof event === "object") {
          try { this.options.onEvent?.(key, event as Record<string, unknown>); } catch (err) { report(err); }
        }
        if (key === "im.message.receive_v1" && inbox.seenMessage(event.chat_id, event.message_id)) return;
        const parsed = key === "im.message.receive_v1" ? parseFeishuInboundEvent(event, botIds) : undefined;
        const peer = parsed?.peerMessage;
        // A human stop must go through authorization and admission even during a peer wait.
        const stop = parsed?.senderType === "user" && (parsed.kind === "text" || parsed.kind === "post") && parsed.commandText === "/stop";
        if (!stop && peer && this.options.onPeerMessage && this.options.shouldCapturePeer?.(peer)) {
          if (inbox.claim(peer)) Promise.resolve(this.options.onPeerMessage(peer)).catch(report);
          return;
        }
        const actor =
          key === "card.action.trigger"
            ? (event.operator_id ?? event.operator?.open_id)
            : (parsed?.senderId ?? event.sender_id ?? event.sender?.id ?? event.sender?.sender_id?.open_id ?? event.sender?.sender_id?.app_id);
        if (typeof event.chat_id !== "string" || typeof actor !== "string" || !this.options.authorize(event.chat_id, actor)) return;
        let handled: unknown;
        if (key === "card.action.trigger") {
          const rawAction = event.action && typeof event.action === "object" ? (event.action as Record<string, unknown>) : {};
          const rawVal = event.action_value ?? rawAction.value;
          const value = typeof rawVal === "string" ? JSON.parse(rawVal) : rawVal;
          const rawForm = event.form_value ?? rawAction.form_value;
          const formValue =
            typeof rawForm === "string"
              ? (rawForm.trim() ? JSON.parse(rawForm) : undefined)
              : rawForm;
          if (typeof event.event_id === "string" && event.event_id) {
            if (this.cardEvents.has(event.event_id)) return;
            addBounded(this.cardEvents, event.event_id, 1024);
          }
          handled = handlers.handleCardCallback({
            ...event,
            action: { ...rawAction, value, ...(formValue ? { form_value: formValue } : {}) },
            operator: { open_id: actor },
          });
        } else if (parsed && (event.content !== undefined || event.body?.content !== undefined)) {
          const message = fromParsedEvent(parsed, botIds);
          if (!message) return;
          const result = inbox.admit(message);
          if (result.status === "ignored") return;
          handled = handlers.handleMessage(result.message);
        }
        Promise.resolve(handled).catch(report);
      } catch (error) { report(error); }
    };
    const keys = ["im.message.receive_v1", "card.action.trigger"];
    if (this.options.subscribe) {
      let active = true;
      let close: (() => void) | undefined;
      this.unsubscribe = () => { active = false; close?.(); };
      try {
        close = this.options.subscribe({
          ready: () => {
            for (const key of keys) if (active && (!this.options.messagesOnly || key === keys[0])) this.options.onReady?.(key, "");
          },
          event: (key, payload) => {
            if (active && keys.includes(key) && (!this.options.messagesOnly || key === keys[0])) receive(key, JSON.stringify(payload));
          },
          disconnected: () => {
            if (!active) return;
            this.stop();
            this.options.onExit?.("subscription", null, null);
          },
        });
        if (!active) close();
      } catch (error) { this.stop(); throw error; }
      return;
    }
    try {
      for (const key of keys) {
        if (this.options.messagesOnly && key === "card.action.trigger") continue;
        const child = (this.options.spawn ?? spawn)("lark-cli", ["event", "consume", key, "--as", "bot", ...profileArgs(this.options.profile)]);
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        this.consumers.set(child, () => { lines.close(); child.stdin.end(); child.kill(); });
        let diagnostic = "";
        let readyFired = false;
        child.stderr.setEncoding("utf8").on("data", chunk => {
          diagnostic = (diagnostic + chunk).slice(-2000);
          if (this.consumers.has(child) && !readyFired && this.options.onReady) {
            for (const errLine of diagnostic.split(/\r?\n/)) {
              if (errLine.includes("[event] ready")) {
                readyFired = true;
                try { this.options.onReady(key, errLine.trim()); } catch (err) { report(err); }
                break;
              }
            }
          }
        });
        child.on("error", report);
        child.once("close", (code, signal) => {
          if (this.consumers.delete(child)) {
            this.stop();
            try { this.options.onExit?.(key, code, signal); } catch (err) { report(err); }
            report(new Error(`lark-cli event consume ${key} exited ${code ?? signal}: ${diagnostic.trim()}`));
          }
        });
        lines.on("line", line => {
          if (!line.trim() || !this.consumers.has(child)) return;
          receive(key, line);
        });
      }
    } catch (error) { this.stop(); throw error; }
  }
  stop() {
    const close = this.unsubscribe;
    this.unsubscribe = undefined;
    close?.();
    for (const [child, close] of this.consumers) { this.consumers.delete(child); close(); }
  }
}
