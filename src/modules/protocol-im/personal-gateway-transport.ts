import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { FeishuMessenger } from "./feishu-openapi.js";
import {
  decodePacket,
  decodePullChatsResponse,
  decodePullMessagesResponse,
  decodePutChatResponse,
  decodePutMessageResponse,
  decodeSearchResponse,
  encodeDeleteMessageRequest,
  encodePacket,
  encodePullChatsRequest,
  encodePullMessagesByPositionsRequest,
  encodePullMessagesRequest,
  encodePutChatRequest,
  encodePutMessageRequest,
  encodeSearchRequest,
  type NativeSearchItem,
  type PersonalSegment,
} from "./personal-proto.js";
import type {
  PersonalReplyAnchor,
  PersonalResolvedTarget,
  PersonalSendReceipt,
  PersonalSendRequest,
  PersonalTransport,
} from "./personal-send.js";

export interface PersonalCookieEntry {
  name: string;
  value: string;
  domain: string;
  path?: string;
}

export interface PersonalGatewayCredentials {
  region?: "feishu" | "lark";
  user_id: string;
  cookies: PersonalCookieEntry[];
  device_id?: string;
  app_key?: string;
}

/** Definite pre-send rejection: guaranteed zero outbound message sent. */
export class PersonalSendDefiniteError extends Error {
  constructor(message: string, readonly code = "definite_rejection") {
    super(message);
    this.name = "PersonalSendDefiniteError";
  }
}

/** Ambiguous post-dispatch error: message may already have been sent; never retry. */
export class PersonalSendAmbiguousError extends Error {
  constructor(message: string, readonly code = "ambiguous_send") {
    super(message);
    this.name = "PersonalSendAmbiguousError";
  }
}

const DEFAULT_USER_AGENT = "Mozilla/5.0 Chrome/150.0.0.0 Safari/537.36";
const DEFAULT_APP_ID = "161471";

export function loadPersonalCredentialsFile(filePath: string): PersonalGatewayCredentials {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    throw new PersonalSendDefiniteError("Could not read personal credentials file", "credentials_unreadable");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PersonalSendDefiniteError("Invalid personal credentials JSON", "credentials_invalid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PersonalSendDefiniteError("Personal credentials must be a JSON object", "credentials_invalid");
  }
  const rec = parsed as Record<string, unknown>;
  const userId = typeof rec.user_id === "string" ? rec.user_id.trim() : "";
  if (!userId) {
    throw new PersonalSendDefiniteError("Personal credentials missing user_id", "credentials_missing_user");
  }
  if (!Array.isArray(rec.cookies) || rec.cookies.length === 0) {
    throw new PersonalSendDefiniteError("Personal credentials missing cookies", "credentials_missing_cookies");
  }
  const cookies: PersonalCookieEntry[] = [];
  for (const item of rec.cookies) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    if (typeof c.name === "string" && typeof c.value === "string" && typeof c.domain === "string") {
      cookies.push({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: typeof c.path === "string" && c.path ? c.path : "/",
      });
    }
  }
  if (!cookies.length) {
    throw new PersonalSendDefiniteError("Personal credentials contain no valid cookies", "credentials_missing_cookies");
  }
  const region = rec.region === "lark" ? "lark" : "feishu";
  return {
    region,
    user_id: userId,
    cookies,
    device_id: typeof rec.device_id === "string" ? rec.device_id : undefined,
    app_key: typeof rec.app_key === "string" ? rec.app_key : undefined,
  };
}

/** Build a Cookie header filtered strictly by host suffix and path boundary. */
export function buildCookieHeader(cookies: PersonalCookieEntry[], targetUrl: string): string {
  const u = new URL(targetUrl);
  const host = u.hostname;
  const reqPath = u.pathname;
  const matched = cookies
    .filter((c) => {
      const domain = c.domain.replace(/^\.+/, "");
      if (!domain) return false;
      const hostMatch = host === domain || (host.endsWith(`.${domain}`));
      const cPath = c.path || "/";
      const pathMatch = reqPath === cPath || (
        reqPath.startsWith(cPath) && (cPath.endsWith("/") || reqPath[cPath.length] === "/")
      );
      return hostMatch && pathMatch;
    })
    .sort((a, b) => (b.path || "/").length - (a.path || "/").length);
  if (!matched.length) {
    throw new PersonalSendDefiniteError("No matching cookies for personal gateway endpoint", "cookies_unmatched");
  }
  return matched.map((c) => `${c.name}=${c.value}`).join("; ");
}

function extractTeaAppId(html: string): string | undefined {
  const m = /["']?teaAppId["']?\s*:\s*["']?(\d+)/.exec(html);
  return m?.[1];
}

function distinctThreadId(msg: { id: string; threadId?: string }): string | undefined {
  return msg.threadId && msg.threadId !== msg.id ? msg.threadId : undefined;
}

function isNativeNumericId(id: string): boolean {
  return id.length > 0 && /^\d+$/.test(id);
}

export function buildSegments(text: string, mentions?: Array<{ id: string; name?: string }>): PersonalSegment[] {
  if (!mentions?.length) return [{ kind: "text", text }];
  const segments: PersonalSegment[] = [];
  const remainingMentions = mentions.map((m) => ({
    id: m.id,
    label: m.name ? `@${m.name}` : undefined,
    used: false,
  }));
  let cursor = 0;
  while (cursor < text.length) {
    let bestIdx = -1;
    let bestItem: (typeof remainingMentions)[number] | undefined;
    for (const item of remainingMentions) {
      if (item.used || !item.label) continue;
      const idx = text.indexOf(item.label, cursor);
      if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
        bestIdx = idx;
        bestItem = item;
      }
    }
    if (!bestItem || bestIdx < 0 || !bestItem.label) break;
    if (bestIdx > cursor) segments.push({ kind: "text", text: text.slice(cursor, bestIdx) });
    segments.push({ kind: "mention", userId: bestItem.id, text: bestItem.label });
    bestItem.used = true;
    cursor = bestIdx + bestItem.label.length;
  }
  const trailing = text.slice(cursor);
  const unused = remainingMentions.filter((m) => !m.used);
  if (unused.length) {
    const prefix: PersonalSegment[] = [];
    for (const item of unused) {
      prefix.push({ kind: "mention", userId: item.id, text: item.label ?? `@${item.id}` });
      prefix.push({ kind: "text", text: " " });
    }
    segments.unshift(...prefix);
  }
  if (trailing) segments.push({ kind: "text", text: trailing });
  return segments;
}

export interface PersonalOpenApiMessageRef {
  messageId: string;
  chatId: string;
  createTimeMs: number;
  rootId?: string;
  threadId?: string;
  senderId?: string;
  senderType?: string;
  text?: string;
}

export interface PersonalOpenApiLookup {
  getMessage(openMessageId: string): Promise<PersonalOpenApiMessageRef | undefined>;
  listChatMessages?(openChatId: string, threadId?: string): Promise<PersonalOpenApiMessageRef[]>;
}

/** Build a read-only bot OpenAPI lookup adapter for strict `om_...` <-> native ID pairing. */
export function createMessengerOpenApiLookup(
  messenger: Pick<FeishuMessenger, "getInboundSnapshot" | "listScopeMessages">,
): PersonalOpenApiLookup {
  return {
    async getMessage(openMessageId) {
      if (!messenger.getInboundSnapshot) return undefined;
      const snap = await messenger.getInboundSnapshot(openMessageId);
      if (!snap?.messageId || !snap.chatId || !snap.createdAtMs) return undefined;
      return {
        messageId: snap.messageId,
        chatId: snap.chatId,
        createTimeMs: snap.createdAtMs,
        rootId: snap.rootId,
        threadId: snap.threadId,
        senderId: snap.senderId,
        senderType: snap.senderType,
        text: snap.text || snap.rawText || undefined,
      };
    },
    async listChatMessages(openChatId, threadId) {
      if (!messenger.listScopeMessages) return [];
      const page = await messenger.listScopeMessages({ chatId: openChatId, ...(threadId ? { threadId } : {}) });
      return page.items.map((msg) => ({
        messageId: msg.messageId,
        chatId: msg.chatId,
        createTimeMs: msg.createdAtMs,
        rootId: msg.rootId,
        threadId: msg.threadId,
        senderId: msg.senderId,
        senderType: msg.senderType,
        text: msg.text,
      }));
    },
  };
}

export interface NativeFeishuPersonalTransportOptions {
  /** Either pass pre-loaded credentials or a path to read on demand (never eagerly read by default). */
  credentials?: PersonalGatewayCredentials;
  credentialsPath?: string;
  /** Optional explicit mapping from OpenAPI chat IDs (oc_...) or aliases to native numeric chat IDs. */
  chatMap?: Record<string, string>;
  /** Optional read-only bot OpenAPI lookup for pairing `om_...` reply targets and `omt_...` jump links. */
  openApiLookup?: PersonalOpenApiLookup;
  /** Optional label shown on owner-only confirmation cards. */
  accountLabel?: string;
  /** Override base URLs for local testing / custom deployments. */
  openUrl?: string;
  gatewayUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Pure TypeScript, zero-dependency PersonalTransport talking directly to the
 * native Feishu/Lark Web IM protobuf gateway over HTTPS. Requires neither
 * Python nor any Avatar runtime binary, and never uses OpenAPI `--as user`.
 */
export class NativeFeishuPersonalTransport implements PersonalTransport {
  readonly accountLabel?: string;
  private credentials?: PersonalGatewayCredentials;
  private appId?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly chatMap: Map<string, string>;
  private readonly reverseChatMap: Map<string, string>;

  constructor(private readonly options: NativeFeishuPersonalTransportOptions) {
    if (!options.credentials && !options.credentialsPath) {
      throw new Error("NativeFeishuPersonalTransport requires credentials or credentialsPath");
    }
    this.credentials = options.credentials;
    this.accountLabel = options.accountLabel;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.chatMap = new Map(Object.entries(options.chatMap ?? {}));
    this.reverseChatMap = new Map();
    for (const [key, val] of this.chatMap.entries()) {
      if (key.startsWith("oc_") && isNativeNumericId(val)) {
        this.reverseChatMap.set(val, key);
      }
    }
  }

  get accountId(): string {
    return this.credentials?.user_id ?? "";
  }

  async getAccountId(): Promise<string> {
    return this.getCredentials().user_id;
  }

  private getCredentials(): PersonalGatewayCredentials {
    if (!this.credentials) {
      this.credentials = loadPersonalCredentialsFile(this.options.credentialsPath!);
    }
    return this.credentials;
  }

  private endpoints(creds: PersonalGatewayCredentials) {
    const domain = creds.region === "lark" ? "larksuite.com" : "feishu.cn";
    const openOrigin = (this.options.openUrl ?? `https://open-dev.${domain}`).replace(/\/+$/, "");
    const gatewayUrl = this.options.gatewayUrl ?? `https://internal-api-lark-api.${domain}/im/gateway/`;
    const locale = creds.region === "lark" ? "en_US" : "zh_CN";
    return { openOrigin, messengerUrl: `${openOrigin}/messenger/`, gatewayUrl, locale };
  }

  private async ensureAppId(creds: PersonalGatewayCredentials): Promise<string> {
    if (this.appId) return this.appId;
    const { messengerUrl } = this.endpoints(creds);
    const cookie = buildCookieHeader(creds.cookies, messengerUrl);
    try {
      const res = await this.fetchImpl(messengerUrl, {
        method: "GET",
        headers: { "user-agent": DEFAULT_USER_AGENT, cookie },
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if ((res.status >= 300 && res.status < 400) || res.status === 401 || res.status === 403) {
        throw new PersonalSendDefiniteError(`Personal session expired or unauthorized (HTTP ${res.status})`, "auth_expired");
      }
      if (!res.ok) {
        throw new PersonalSendDefiniteError(`Personal messenger bootstrap returned HTTP ${res.status}`, "bootstrap_failed");
      }
      const html = await res.text();
      this.appId = extractTeaAppId(html) ?? DEFAULT_APP_ID;
      return this.appId;
    } catch (error) {
      if (error instanceof PersonalSendDefiniteError) throw error;
      throw new PersonalSendDefiniteError("Personal messenger bootstrap request failed", "bootstrap_failed");
    }
  }

  private async call(
    cmd: number,
    payload: Uint8Array,
    phase: "pre_send" | "send" | "readback",
  ): Promise<Uint8Array> {
    const creds = this.getCredentials();
    const appId = await this.ensureAppId(creds);
    const { openOrigin, gatewayUrl } = this.endpoints(creds);
    const cookie = buildCookieHeader(creds.cookies, gatewayUrl);
    const packet = encodePacket(cmd, randomUUID(), payload);

    let res: Response;
    try {
      res = await this.fetchImpl(gatewayUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-protobuf",
          accept: "*/*",
          origin: openOrigin,
          referer: `${openOrigin}/`,
          "user-agent": DEFAULT_USER_AGENT,
          cookie,
          "x-appid": appId,
          "x-command": String(cmd),
          "x-command-version": "5.7.0",
          "x-lgw-os-type": "1",
          "x-lgw-terminal-type": "2",
          "x-source": "web",
          "x-web-version": "3.9.32",
          "x-request-id": randomUUID(),
        },
        body: Buffer.from(packet),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (phase === "pre_send") {
        throw new PersonalSendDefiniteError(`Personal gateway command ${cmd} failed before send: ${msg}`, "gateway_pre_send_failed");
      }
      throw new PersonalSendAmbiguousError(`Personal gateway command ${cmd} outcome unknown: ${msg}`, "gateway_ambiguous");
    }

    if (!res.ok) {
      if (phase === "pre_send") {
        throw new PersonalSendDefiniteError(`Personal gateway command ${cmd} returned HTTP ${res.status}`, "gateway_http_rejected");
      }
      throw new PersonalSendAmbiguousError(`Personal gateway command ${cmd} returned HTTP ${res.status}`, "gateway_http_ambiguous");
    }

    let decoded;
    try {
      const body = new Uint8Array(await res.arrayBuffer());
      decoded = decodePacket(body);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (phase === "pre_send") {
        throw new PersonalSendDefiniteError(`Personal gateway command ${cmd} returned invalid packet: ${msg}`, "gateway_bad_packet");
      }
      throw new PersonalSendAmbiguousError(`Personal gateway command ${cmd} response unreadable: ${msg}`, "gateway_bad_packet");
    }
    if (decoded.status !== 0) {
      if (phase === "pre_send") {
        throw new PersonalSendDefiniteError(`Personal gateway command ${cmd} rejected with native status ${decoded.status}`, "gateway_native_rejected");
      }
      throw new PersonalSendAmbiguousError(`Personal gateway command ${cmd} returned native status ${decoded.status}`, "gateway_native_ambiguous");
    }
    return decoded.payload;
  }

  async searchGroups(query: string): Promise<NativeSearchItem[]> {
    const creds = this.getCredentials();
    const { locale } = this.endpoints(creds);
    const req = encodeSearchRequest({ id: randomUUID().replaceAll("-", ""), query, scopeKind: 3, locale });
    const payload = await this.call(11021, req, "pre_send");
    return decodeSearchResponse(payload).filter((item) => item.kind === 3);
  }

  async searchPeople(query: string): Promise<NativeSearchItem[]> {
    const creds = this.getCredentials();
    const { locale } = this.endpoints(creds);
    const req = encodeSearchRequest({ id: randomUUID().replaceAll("-", ""), query, scopeKind: 1, locale });
    const payload = await this.call(11021, req, "pre_send");
    return decodeSearchResponse(payload).filter((item) => item.kind === 1);
  }

  private async verifyChatOwnership(nativeChatId: string, openChatId?: string): Promise<PersonalResolvedTarget | null> {
    const payload = await this.call(64, encodePullChatsRequest([nativeChatId]), "pre_send");
    const chat = decodePullChatsResponse(payload).get(nativeChatId);
    if (!chat || chat.id !== nativeChatId) return null;
    const resolvedOpenChatId = openChatId ?? this.reverseChatMap.get(chat.id);
    return {
      id: chat.id,
      openChatId: resolvedOpenChatId,
      label: chat.name || resolvedOpenChatId || chat.id,
      kind: "chat",
      ownershipVerified: true,
    };
  }

  async resolveTarget(to: string): Promise<PersonalResolvedTarget | PersonalResolvedTarget[] | null> {
    const trimmed = to.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("user:")) {
      const uid = trimmed.slice(5).trim();
      if (!uid || !isNativeNumericId(uid)) return null;
      const chatPayload = await this.call(13, encodePutChatRequest(uid), "pre_send");
      const resolvedChatId = decodePutChatResponse(chatPayload);
      if (!resolvedChatId || !isNativeNumericId(resolvedChatId)) return null;
      return { id: resolvedChatId, label: `DM (${uid})`, kind: "dm", ownershipVerified: true };
    }
    const mapped = this.chatMap.get(trimmed);
    if (mapped && isNativeNumericId(mapped)) {
      return this.verifyChatOwnership(mapped, trimmed.startsWith("oc_") ? trimmed : undefined);
    }
    if (isNativeNumericId(trimmed)) {
      return this.verifyChatOwnership(trimmed);
    }
    if (trimmed.startsWith("oc_")) {
      // Never pass an OpenAPI oc_ ID directly as a native chat ID.
      return null;
    }
    const groups = await this.searchGroups(trimmed);
    if (groups.length) {
      const verified: PersonalResolvedTarget[] = [];
      for (const g of groups.slice(0, 10)) {
        const checked = await this.verifyChatOwnership(g.id);
        if (checked) {
          verified.push({ ...checked, label: checked.label || g.title || g.id });
        }
      }
      return verified.length ? verified : null;
    }
    const people = await this.searchPeople(trimmed);
    if (!people.length) return null;
    if (people.length > 1) {
      return people.slice(0, 10).map((p) => ({
        id: p.id,
        label: p.title || p.id,
        kind: "dm" as const,
        ownershipVerified: false,
      }));
    }
    const person = people[0]!;
    if (!isNativeNumericId(person.id)) return null;
    const dmPayload = await this.call(13, encodePutChatRequest(person.id), "pre_send");
    const dmChatId = decodePutChatResponse(dmPayload);
    if (!dmChatId || !isNativeNumericId(dmChatId)) return null;
    return {
      id: dmChatId,
      label: person.title || `DM (${person.id})`,
      kind: "dm",
      ownershipVerified: true,
    };
  }

  async resolveMentions(
    mentions: Array<{ id: string; name?: string }>,
  ): Promise<Array<{ id: string; name?: string; isBot?: boolean }>> {
    const out: Array<{ id: string; name?: string; isBot?: boolean }> = [];
    for (const m of mentions) {
      const rawId = m.id.trim();
      if (isNativeNumericId(rawId)) {
        out.push({ id: rawId, ...(m.name ? { name: m.name } : {}) });
        continue;
      }
      if (rawId.startsWith("ou_")) {
        throw new PersonalSendDefiniteError(
          `OpenAPI user ID "${rawId}" cannot be used for native mention; pass a numeric UID or exact person name.`,
          "mention_id_invalid",
        );
      }
      const query = (m.name?.trim() || rawId).trim();
      const people = await this.searchPeople(query);
      const exact = people.filter((p) => p.title === query);
      const matches = exact.length === 1 ? exact : people;
      if (matches.length !== 1 || !isNativeNumericId(matches[0]!.id)) {
        throw new PersonalSendDefiniteError(
          `Mention "${query}" matched ${matches.length} people; specify a native numeric UID.`,
          matches.length > 1 ? "mention_ambiguous" : "mention_unresolved",
        );
      }
      out.push({ id: matches[0]!.id, name: matches[0]!.title || query, isBot: false });
    }
    return out;
  }

  private async findNativeByTimestamp(
    nativeChatId: string,
    targetCreateTimeSec: number,
  ): Promise<{ id: string; fromId: string; rootId: string; chatId: string; threadId: string } | null> {
    const chatPayload = await this.call(64, encodePullChatsRequest([nativeChatId]), "pre_send");
    const lastPos = decodePullChatsResponse(chatPayload).get(nativeChatId)?.lastMessagePosition ?? 0;
    if (lastPos <= 0) return null;
    const matches: Array<{ id: string; fromId: string; rootId: string; chatId: string; threadId: string }> = [];
    const maxScan = 200;
    const chunkSize = 50;
    for (let high = lastPos; high >= Math.max(1, lastPos - maxScan + 1); high -= chunkSize) {
      const low = Math.max(1, high - chunkSize + 1);
      const positions: number[] = [];
      for (let p = low; p <= high; p++) positions.push(p);
      const resp = await this.call(43, encodePullMessagesByPositionsRequest(nativeChatId, positions), "pre_send");
      let minChunkTime = Number.POSITIVE_INFINITY;
      let maxChunkTime = 0;
      for (const msg of decodePullMessagesResponse(resp).values()) {
        if (msg.chatId && msg.chatId !== nativeChatId) continue;
        if (msg.createTime > 0) {
          if (msg.createTime < minChunkTime) minChunkTime = msg.createTime;
          if (msg.createTime > maxChunkTime) maxChunkTime = msg.createTime;
        }
        if (msg.createTime === targetCreateTimeSec) matches.push(msg);
      }
      if (matches.length > 1) return null;
      if (matches.length === 1 && (minChunkTime < targetCreateTimeSec || low === 1)) {
        return matches[0]!;
      }
      if (matches.length === 0 && maxChunkTime > 0 && maxChunkTime < targetCreateTimeSec) {
        break;
      }
    }
    return null;
  }

  async resolveReply(replyTo: string, target: PersonalResolvedTarget): Promise<PersonalReplyAnchor | null> {
    const trimmed = replyTo.trim();
    const creds = this.getCredentials();
    if (isNativeNumericId(trimmed)) {
      const payload = await this.call(8, encodePullMessagesRequest([trimmed]), "pre_send");
      const msg = decodePullMessagesResponse(payload).get(trimmed);
      if (!msg || msg.id !== trimmed) return null;
      if (msg.chatId && msg.chatId !== target.id) return null;
      return {
        nativeMessageId: msg.id,
        rootNativeMessageId: msg.rootId || msg.id,
        threadId: distinctThreadId(msg),
        targetChatId: msg.chatId || target.id,
        authorId: msg.fromId || undefined,
        authorVerified: Boolean(msg.fromId),
        replyInThread: Boolean(distinctThreadId(msg)),
        mentionsBot: msg.fromId === creds.user_id ? false : undefined,
      };
    }
    if (trimmed.startsWith("om_") && this.options.openApiLookup) {
      const openMsg = await this.options.openApiLookup.getMessage(trimmed);
      if (!openMsg || !openMsg.createTimeMs) return null;
      const expectedOpenChat = target.openChatId ?? this.reverseChatMap.get(target.id);
      if (!expectedOpenChat || openMsg.chatId !== expectedOpenChat) return null;
      let resolvedOpenId = trimmed;
      let matchedOpenSenderId = openMsg.senderId;
      let matched = await this.findNativeByTimestamp(target.id, Math.floor(openMsg.createTimeMs / 1000));
      // Only fall back to rootId for messages already inside a thread; main-timeline quotes must fail closed.
      if (!matched && openMsg.threadId && openMsg.rootId && openMsg.rootId !== trimmed) {
        const rootMsg = await this.options.openApiLookup.getMessage(openMsg.rootId);
        if (rootMsg && rootMsg.chatId === expectedOpenChat && rootMsg.createTimeMs) {
          const rootMatched = await this.findNativeByTimestamp(target.id, Math.floor(rootMsg.createTimeMs / 1000));
          if (rootMatched) {
            matched = rootMatched;
            resolvedOpenId = openMsg.rootId;
            matchedOpenSenderId = rootMsg.senderId;
          }
        }
      }
      if (!matched) return null;
      return {
        openMessageId: resolvedOpenId,
        nativeMessageId: matched.id,
        rootNativeMessageId: matched.rootId || matched.id,
        threadId: openMsg.threadId || distinctThreadId(matched),
        targetChatId: matched.chatId || target.id,
        authorId: matched.fromId || matchedOpenSenderId || undefined,
        authorVerified: Boolean(matched.fromId),
        replyInThread: Boolean(openMsg.threadId || distinctThreadId(matched)),
        mentionsBot: matched.fromId === creds.user_id ? false : undefined,
      };
    }
    return null;
  }

  async recallMessage(nativeMessageId: string): Promise<void> {
    const trimmed = nativeMessageId.trim();
    if (!isNativeNumericId(trimmed)) {
      throw new PersonalSendDefiniteError("Native numeric message ID is required to recall", "message_id_invalid");
    }
    await this.call(9, encodeDeleteMessageRequest(trimmed), "send");
  }

  async verifyReceipt(query: { nativeMessageId?: string; targetId: string; accountId: string }): Promise<PersonalSendReceipt | null> {
    if (!query.nativeMessageId || !isNativeNumericId(query.nativeMessageId)) return null;
    const payload = await this.call(8, encodePullMessagesRequest([query.nativeMessageId]), "readback");
    const msg = decodePullMessagesResponse(payload).get(query.nativeMessageId);
    if (!msg || msg.id !== query.nativeMessageId || msg.chatId !== query.targetId) return null;
    const creds = this.getCredentials();
    if (msg.fromId && msg.fromId !== creds.user_id) return null;
    return {
      nativeMessageId: msg.id,
      targetId: msg.chatId,
      accountId: query.accountId,
      rootId: msg.rootId || undefined,
      threadId: distinctThreadId(msg),
    };
  }

  async sendAsMe(request: PersonalSendRequest): Promise<PersonalSendReceipt> {
    const creds = this.getCredentials();
    let chatId = request.targetId.trim();
    if (!chatId) throw new PersonalSendDefiniteError("Missing destination chatId", "target_missing");

    if (!isNativeNumericId(chatId)) {
      throw new PersonalSendDefiniteError("Native numeric chat ID is required", "chat_id_invalid");
    }
    if (request.mentions?.some((m) => !isNativeNumericId(m.id))) {
      throw new PersonalSendDefiniteError("Personal mention userId must be a native numeric ID", "mention_id_invalid");
    }

    // Advisory topic-group check (cmd=64): topic groups (chatMode=3) reject isReplyInThread=true.
    let replyInThread = Boolean(request.replyInThread && request.replyTo);
    if (replyInThread) {
      try {
        const chatsPayload = await this.call(64, encodePullChatsRequest([chatId]), "pre_send");
        if (decodePullChatsResponse(chatsPayload).get(chatId)?.chatMode === 3) {
          replyInThread = false;
        }
      } catch {
        // Advisory lookup failure preserves original request flags.
      }
    }

    // Advisory nested-reply root resolution (cmd=8): resolve true rootId without changing quote.
    let rootId = request.rootId || request.replyTo || "";
    if (request.replyTo && rootId === request.replyTo && isNativeNumericId(request.replyTo)) {
      try {
        const parentPayload = await this.call(8, encodePullMessagesRequest([request.replyTo]), "pre_send");
        const parent = decodePullMessagesResponse(parentPayload).get(request.replyTo);
        if (parent && parent.id === request.replyTo && (!parent.chatId || parent.chatId === chatId) && parent.rootId) {
          rootId = parent.rootId;
        }
      } catch {
        // Advisory lookup failure keeps caller-provided rootId.
      }
    }

    const cid = request.clientMessageKey.replace(/[^A-Za-z0-9]/g, "").slice(0, 10) || randomUUID().slice(0, 10);
    const segments = buildSegments(request.text, request.mentions);
    const renderedText = segments.map((seg) => (seg.kind === "emoji" ? "" : seg.text)).join("").trim();
    const wire = encodePutMessageRequest({
      chatId,
      cid,
      text: request.text,
      segments,
      replyTo: request.replyTo,
      rootId,
      replyInThread,
    });

    // Entering cmd=5: any error/timeout/invalid response/readback mismatch is AMBIGUOUS (unknown).
    const putPayload = await this.call(5, wire, "send");
    const sentMsg = decodePutMessageResponse(putPayload);
    const nativeId = sentMsg?.id ?? "";
    if (!nativeId || nativeId.startsWith("-") || !isNativeNumericId(nativeId)) {
      throw new PersonalSendAmbiguousError("Personal send returned no valid server message ID", "missing_native_id");
    }

    // Mandatory post-send readback via cmd=8.
    const readbackPayload = await this.call(8, encodePullMessagesRequest([nativeId]), "readback");
    const verified = decodePullMessagesResponse(readbackPayload).get(nativeId);
    if (!verified || verified.id !== nativeId || verified.chatId !== chatId || (verified.fromId && verified.fromId !== creds.user_id)) {
      throw new PersonalSendAmbiguousError("Personal send readback did not match message, chat, and sender", "readback_mismatch");
    }

    const verifiedThread = distinctThreadId(verified);
    let openMessageId: string | undefined;
    let openThreadId: string | undefined = request.threadId?.startsWith("omt_") ? request.threadId : undefined;
    const resolvedOpenChat = request.openChatId ?? this.reverseChatMap.get(verified.chatId);
    const isThreadSend = replyInThread || Boolean(verifiedThread) || Boolean(openThreadId);
    if (isThreadSend && this.options.openApiLookup) {
      try {
        // Feishu OpenAPI lists thread replies under container_id_type=thread, not chat.
        // Reading the parent om_... message after cmd=5 immediately reveals the assigned omt_... ID.
        if (!openThreadId && request.replyOpenMessageId) {
          const parentOpen = await this.options.openApiLookup.getMessage(request.replyOpenMessageId);
          if (parentOpen?.threadId?.startsWith("omt_")) {
            openThreadId = parentOpen.threadId;
          }
        }
        if (resolvedOpenChat && this.options.openApiLookup.listChatMessages) {
          const recent = await this.options.openApiLookup.listChatMessages(resolvedOpenChat, openThreadId);
          const candidates = recent.filter(
            (m) => {
              const msgText = m.text?.trim();
              return (
                m.senderType === "user" &&
                m.chatId === resolvedOpenChat &&
                Math.abs(Math.floor(m.createTimeMs / 1000) - verified.createTime) <= 2 &&
                (!msgText || msgText === request.text.trim() || msgText === renderedText)
              );
            },
          );
          if (candidates.length === 1) {
            openMessageId = candidates[0]!.messageId;
            openThreadId = candidates[0]!.threadId || openThreadId;
          }
        }
      } catch {
        // Advisory OpenAPI pairing failure never downgrades a verified cmd=8 send.
      }
    }

    return {
      nativeMessageId: verified.id,
      ...(openMessageId ? { messageId: openMessageId } : {}),
      targetId: verified.chatId,
      accountId: request.accountId,
      clientMessageKey: request.clientMessageKey,
      rootId: verified.rootId || undefined,
      threadId: openThreadId ?? verifiedThread,
    };
  }
}
