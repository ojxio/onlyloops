import { historyParams, parseHistoryPage } from "./feishu-history-api.js";
import { parseFeishuInboundEvent, wireText, type ParsedFeishuInboundEvent } from "./peer-message.js";
import type { PeerInboundMessage, PeerSendRequest } from "../peer-exchange/index.js";
import type { FeishuCard } from "./feishu-cards.js";
import type { FeishuCotEvent, FeishuCotHandle } from "./feishu-cot.js";

/** Classify only a structured Feishu API response, never a process exit or diagnostic. */
export function classifyFeishuError(error: Error, code: unknown): Error & { code?: number; feishuReason?: "message_recalled" } {
  const numeric = typeof code === "number"
    ? code
    : typeof code === "string" && /^[1-9]\d*$/.test(code) ? Number(code) : undefined;
  if (numeric === 230011) return Object.assign(error, { code: 230011, feishuReason: "message_recalled" as const });
  if (numeric !== undefined && Number.isSafeInteger(numeric) && numeric > 0) return Object.assign(error, { code: numeric });
  return error;
}

export interface FeishuQuotedMessage {
  messageId: string;
  senderId?: string;
  senderType?: PeerInboundMessage["senderType"];
  messageType?: string;
  text: string;
  imageKeys?: string[];
  replyTo?: string;
  isProgress?: boolean;
  isCard?: boolean;
}

export interface FeishuHistoryScope { chatId: string; threadId?: string }
export interface FeishuHistoryPage { items: PeerInboundMessage[]; next?: string }

export interface FeishuMessenger {
  sendCard(chatId: string, card: FeishuCard, opts?: { uuid?: string }): Promise<string>;
  patchCard(messageId: string, card: FeishuCard): Promise<void>;
  replyCard(messageId: string, card: FeishuCard, opts?: { uuid?: string; replyInThread?: boolean }): Promise<string>;
  sendText?(chatId: string, text: string, opts?: Pick<PeerSendRequest, "mentions">): Promise<{ messageId: string }>;
  replyText?(messageId: string, text: string, opts?: Pick<PeerSendRequest, "mentions" | "replyInThread">): Promise<{ messageId: string }>;
  deleteMessage?(messageId: string): Promise<void>;
  sendEphemeralCard?(chatId: string, openId: string, card: FeishuCard): Promise<string>;
  deleteEphemeralCard?(messageId: string): Promise<void>;
  getInboundSnapshot?(messageId: string, signal?: AbortSignal): Promise<ParsedFeishuInboundEvent | undefined>;
  getMessage?(messageId: string): Promise<FeishuQuotedMessage | undefined>;
  /** Newest first. Continue with the opaque token for the same container. */
  listScopeMessages?(scope: FeishuHistoryScope, pageToken?: string, signal?: AbortSignal): Promise<FeishuHistoryPage>;
  listThreadMessages?(threadId: string): Promise<PeerInboundMessage[]>;
  downloadResource?(messageId: string, fileKey: string, type: "image" | "file", destPath: string): Promise<string>;
  addReaction?(messageId: string, emojiType: string): Promise<string | undefined>;
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  createCot?(chatId: string, opts?: { originMessageId?: string; replyInThread?: boolean }): Promise<FeishuCotHandle>;
  appendCot?(cotId: string, messageId: string, events: FeishuCotEvent[]): Promise<void>;
  completeCot?(cotId: string, messageId: string, reason: "done" | "error"): Promise<void>;
}
export interface FeishuClientOptions { appId: string; appSecret: string; baseUrl?: string; fetch?: typeof fetch }
export class FeishuOpenApiClient implements FeishuMessenger {
  private readonly base: string;
  private readonly fetch: typeof fetch;
  private token?: { value: string; refreshAt: number };
  private refreshing?: Promise<string>;
  constructor(private readonly options: FeishuClientOptions) {
    this.base = (options.baseUrl ?? "https://open.feishu.cn/open-apis").replace(/\/$/, "");
    this.fetch = options.fetch ?? fetch;
  }
  private async request(path: string, method: string, body?: object, token?: string, signal?: AbortSignal) {
    const response = await this.fetch(this.base + path, {
      method, signal,
      headers: { ...(body !== undefined && { "Content-Type": "application/json" }), ...(token && { Authorization: `Bearer ${token}` }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const failure = new Error(`Feishu ${method} ${path.split("?")[0]} returned HTTP ${response.status}`);
      const detail = await response.json().catch(() => undefined) as { code?: unknown } | undefined;
      throw classifyFeishuError(failure, detail?.code);
    }
    const result = await response.json() as {
      code: number;
      msg?: string;
      tenant_access_token?: string;
      expire?: number;
      data?: {
        message_id?: string;
        reaction_id?: string;
        cot_id?: string;
        items?: Array<{ reaction_id?: string; operator?: { operator_id?: string; operator_type?: string } }>;
        has_more?: boolean;
        page_token?: string;
      };
    };
    if (result.code !== 0) {
      const message = `Feishu ${path.split("?")[0]} returned ${result.code}`;
      throw classifyFeishuError(new Error(method === "GET" ? message : `${message}: ${result.msg}`), result.code);
    }
    return result;
  }
  private async refreshToken() {
    const r = await this.request("/auth/v3/tenant_access_token/internal", "POST", { app_id: this.options.appId, app_secret: this.options.appSecret });
    if (!r.tenant_access_token) throw new Error("Feishu token response missing tenant_access_token");
    const ttl = (r.expire ?? 0) * 1000;
    this.token = { value: r.tenant_access_token, refreshAt: Date.now() + ttl - Math.min(60000, ttl / 2) };
    return this.token.value;
  }
  private accessToken() {
    if (this.token && this.token.refreshAt > Date.now()) return this.token.value;
    return this.refreshing ??= this.refreshToken().finally(() => { this.refreshing = undefined; });
  }
  async listScopeMessages({ chatId, threadId }: FeishuHistoryScope, pageToken?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const params = historyParams(threadId ? "thread" : "chat", threadId ?? chatId, pageToken);
    const query = new URLSearchParams({ ...params, page_size: String(params.page_size) });
    const response = await this.request(`/im/v1/messages?${query}`, "GET", undefined, await this.accessToken(), signal);
    return parseHistoryPage(response.data ?? {});
  }
  async getInboundSnapshot(messageId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const path = `/im/v1/messages/${encodeURIComponent(messageId)}?card_msg_content_type=user_card_content`;
    const response = await this.request(path, "GET", undefined, await this.accessToken(), signal);
    return parseFeishuInboundEvent(response.data?.items?.[0]);
  }
  private async post(path: string, card: FeishuCard, fields: object) {
    const r = await this.request(path, "POST", { ...fields, msg_type: "interactive", content: JSON.stringify(card) }, await this.accessToken());
    if (!r.data?.message_id) throw new Error("Feishu response missing message_id");
    return r.data.message_id;
  }
  sendCard(chatId: string, card: FeishuCard, opts?: { uuid?: string }) {
    return this.post("/im/v1/messages?receive_id_type=chat_id", card, { receive_id: chatId, uuid: opts?.uuid });
  }
  async patchCard(messageId: string, card: FeishuCard) {
    await this.request(`/im/v1/messages/${encodeURIComponent(messageId)}`, "PATCH", { content: JSON.stringify(card) }, await this.accessToken());
  }
  async deleteMessage(messageId: string) {
    await this.request(`/im/v1/messages/${encodeURIComponent(messageId)}`, "DELETE", undefined, await this.accessToken());
  }
  replyCard(messageId: string, card: FeishuCard, opts?: { uuid?: string; replyInThread?: boolean }) {
    return this.post(`/im/v1/messages/${encodeURIComponent(messageId)}/reply`, card, { uuid: opts?.uuid, reply_in_thread: opts?.replyInThread });
  }
  async sendText(chatId: string, text: string, opts?: Pick<PeerSendRequest, "mentions">) {
    const r = await this.request(
      "/im/v1/messages?receive_id_type=chat_id",
      "POST",
      { receive_id: chatId, msg_type: "text", content: wireText(text, opts?.mentions) },
      await this.accessToken(),
    );
    if (!r.data?.message_id) throw new Error("Feishu response missing message_id");
    return { messageId: r.data.message_id };
  }
  async replyText(messageId: string, text: string, opts?: Pick<PeerSendRequest, "mentions" | "replyInThread">) {
    const r = await this.request(
      `/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      "POST",
      { msg_type: "text", content: wireText(text, opts?.mentions), reply_in_thread: opts?.replyInThread },
      await this.accessToken(),
    );
    if (!r.data?.message_id) throw new Error("Feishu response missing message_id");
    return { messageId: r.data.message_id };
  }
  async sendEphemeralCard(chatId: string, openId: string, card: FeishuCard): Promise<string> {
    const r = await this.request(
      "/ephemeral/v1/send",
      "POST",
      { chat_id: chatId, open_id: openId, msg_type: "interactive", card },
      await this.accessToken(),
    );
    if (!r.data?.message_id) throw new Error("Feishu ephemeral send response missing message_id");
    return r.data.message_id;
  }
  async deleteEphemeralCard(messageId: string): Promise<void> {
    try {
      await this.request("/ephemeral/v1/delete", "POST", { message_id: messageId }, await this.accessToken());
    } catch (error) {
      const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
      if (msg.includes("already deleted") || msg.includes("not found") || msg.includes("does not exist") || msg.includes("recalled")) {
        return;
      }
      throw error;
    }
  }
  async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    const r = await this.request(
      `/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      "POST",
      { reaction_type: { emoji_type: emojiType } },
      await this.accessToken(),
    );
    return r.data?.reaction_id;
  }
  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    const base = `/im/v1/messages/${encodeURIComponent(messageId)}/reactions`;
    const token = await this.accessToken();
    if (reactionId.startsWith("emoji:")) {
      const emoji = reactionId.slice("emoji:".length);
      if (!emoji) return;
      let pageToken: string | undefined;
      for (let page = 0; page < 5; page++) {
        const qs = new URLSearchParams({ reaction_type: emoji, ...(pageToken ? { page_token: pageToken } : {}) });
        const r = await this.request(`${base}?${qs.toString()}`, "GET", undefined, token);
        for (const item of r.data?.items ?? []) {
          if (item.operator?.operator_type !== "app" || !item.reaction_id) continue;
          if (item.operator.operator_id && item.operator.operator_id !== this.options.appId) continue;
          try {
            await this.request(`${base}/${encodeURIComponent(item.reaction_id)}`, "DELETE", undefined, token);
          } catch {
            // Another app's reaction in a multi-bot chat cannot be deleted; continue cleaning up ours.
          }
        }
        if (!r.data?.has_more || !r.data.page_token) break;
        pageToken = r.data.page_token;
      }
      return;
    }
    await this.request(`${base}/${encodeURIComponent(reactionId)}`, "DELETE", undefined, token);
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
    const r = await this.request("/im/v1/message_cot?receive_id_type=chat_id", "POST", body, await this.accessToken());
    if (!r.data?.message_id || !r.data?.cot_id) throw new Error("Feishu message_cot response missing message_id or cot_id");
    return { messageId: r.data.message_id, cotId: r.data.cot_id };
  }
  async appendCot(cotId: string, messageId: string, events: FeishuCotEvent[]): Promise<void> {
    await this.request("/im/v1/message_cot", "PUT", { cot_id: cotId, message_id: messageId, events }, await this.accessToken());
  }
  async completeCot(cotId: string, messageId: string, reason: "done" | "error"): Promise<void> {
    const qs = new URLSearchParams({ message_id: messageId, reason });
    await this.request(`/im/v1/message_cot/complete/${encodeURIComponent(cotId)}?${qs.toString()}`, "POST", undefined, await this.accessToken());
  }
}
