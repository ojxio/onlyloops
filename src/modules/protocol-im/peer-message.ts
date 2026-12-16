import { startsWithToken, mentionBoundary, mentionKey, trimMentionPrefix } from "./feishu-tokens.js";
import { readCard } from "./feishu-card-content.js";
import { redact } from "./redact.js";
import type { PeerInboundMessage, PeerSendRequest } from "../peer-exchange/index.js";

export type FeishuMessageKind =
  | "text"
  | "post"
  | "image"
  | "interactive"
  | "file"
  | "audio"
  | "media"
  | "sticker"
  | "merge_forward"
  | "share_chat"
  | "share_user"
  | "system"
  | "unknown";

const KNOWN_MESSAGE_KINDS = new Set<FeishuMessageKind>([
  "text",
  "post",
  "image",
  "interactive",
  "file",
  "audio",
  "media",
  "sticker",
  "merge_forward",
  "share_chat",
  "share_user",
  "system",
]);

export function classifyFeishuMessageKind(rawType: unknown): FeishuMessageKind {
  if (typeof rawType === "string" && KNOWN_MESSAGE_KINDS.has(rawType as FeishuMessageKind)) {
    return rawType as FeishuMessageKind;
  }
  return "unknown";
}

export function isSupportedFeishuInboundKind(
  kind: FeishuMessageKind,
): kind is "text" | "post" | "image" | "interactive" {
  return kind === "text" || kind === "post" || kind === "image" || kind === "interactive";
}

export interface FeishuNormalizedMention {
  key?: string;
  id?: string;
  name?: string;
}

type FeishuLeadingMention = FeishuNormalizedMention;

export interface ParsedFeishuInboundEvent {
  kind: FeishuMessageKind;
  chatId: string;
  chatType?: "group" | "p2p";
  messageId?: string;
  threadId?: string;
  rootId?: string;
  parentId?: string;
  senderId: string;
  senderType?: "app" | "bot" | "user";
  createdAtMs: number;
  mentions: FeishuNormalizedMention[];
  leadingMentions: FeishuLeadingMention[];
  postTitle?: string;
  rawText: string;
  bodyText: string;
  text: string;
  commandText: string;
  imageKeys: string[];
  isCard: boolean;
  isProgress: boolean;
  peerMessage?: PeerInboundMessage;
}

const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
function inlineMention(text: string) {
  if (!text.startsWith("<at ")) return;
  const end = text.indexOf(">");
  const close = text.indexOf("</at>", end);
  if (end < 0 || close < 0) return;
  const attr = text.slice(4, end).trimStart();
  if (!attr.startsWith("id=") && !attr.startsWith("user_id=")) return;
  const value = attr.slice(attr.indexOf("=") + 1);
  const quote = value[0];
  const id = quote === "'" || quote === '"' ? value.slice(1).split(quote, 1)[0] : value.split(" ", 1)[0];
  if (id) return { id, length: close + 5 };
}

function parseContentObject(content: unknown): Record<string, unknown> | undefined {
  if (content && typeof content === "object") return content as Record<string, unknown>;
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
      } catch {
        /* literal text */
      }
    }
  }
  return undefined;
}

interface ExtractedPostParts {
  addressedBody?: string;
  title: string;
  body: string;
  fullText: string;
  imageKeys: string[];
  leadingMentions: FeishuLeadingMention[];
}

function extractLeadingKeyMentions(
  rawText: string,
  byKey: ReadonlyMap<string, FeishuNormalizedMention>,
): { mentions: FeishuLeadingMention[]; remainder: string } {
  const out: FeishuLeadingMention[] = [];
  let rest = rawText;
  while (rest) {
    rest = trimMentionPrefix(rest);
    const key = mentionKey(rest);
    if (!key || !mentionBoundary(rest.slice(key.length))) break;
    const known = byKey.get(key);
    out.push({
      key,
      ...(known?.id ? { id: known.id } : {}),
      ...(known?.name ? { name: known.name } : {}),
    });
    rest = rest.slice(key.length);
  }
  return { mentions: out, remainder: trimMentionPrefix(rest) };
}

function extractInteractiveLeadingMentions(
  rawWithTags: string,
  byKey: ReadonlyMap<string, FeishuNormalizedMention>,
  byId: ReadonlyMap<string, FeishuNormalizedMention>,
): FeishuLeadingMention[] {
  const out: FeishuLeadingMention[] = [];
  let rest = rawWithTags;
  while (rest) {
    rest = trimMentionPrefix(rest);
    const atTag = inlineMention(rest);
    if (atTag) {
      const id = atTag.id;
      const known = byId.get(id);
      out.push({
        id,
        ...(known?.key ? { key: known.key } : {}),
        ...(known?.name ? { name: known.name } : {}),
      });
      rest = rest.slice(atTag.length);
      continue;
    }
    const key = mentionKey(rest);
    if (key && mentionBoundary(rest.slice(key.length))) {
      const known = byKey.get(key);
      out.push({
        key,
        ...(known?.id ? { id: known.id } : {}),
        ...(known?.name ? { name: known.name } : {}),
      });
      rest = rest.slice(key.length);
      continue;
    }
    break;
  }
  return out;
}

function extractPostParts(
  raw: Record<string, unknown>,
  byKey: ReadonlyMap<string, FeishuNormalizedMention>,
  self?: ReadonlySet<string>,
): ExtractedPostParts {
  const locale = record(raw.zh_cn ?? raw.en_us ?? raw.ja_jp ?? raw);
  const title = typeof locale.title === "string" ? locale.title.trim() : "";
  const bodyLines: string[] = [];
  const addressedLines: string[] = [];
  let nativePrefix = false;
  let consuming = Boolean(self?.size);
  const imageKeys: string[] = [];
  const leadingMentions: FeishuLeadingMention[] = [];
  let scanningLeading = true;

  const rows = Array.isArray(locale.content) ? locale.content : [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const line: string[] = [];
    let start = 0;
    for (const node of row) {
      if (!node || typeof node !== "object") continue;
      const n = node as Record<string, unknown>;
      if ((n.tag === "text" || n.tag === "md") && typeof n.text === "string") {
        if (trimMentionPrefix(n.text)) consuming = false;
        line.push(n.text);
        if (scanningLeading) {
          const { mentions, remainder } = extractLeadingKeyMentions(n.text, byKey);
          if (mentions.length > 0) leadingMentions.push(...mentions);
          if (remainder.length > 0) scanningLeading = false;
        }
      } else if (n.tag === "a" && typeof n.text === "string") {
        consuming = false;
        line.push(typeof n.href === "string" ? `[${n.text}](${n.href})` : n.text);
        if (n.text.trim()) scanningLeading = false;
      } else if (n.tag === "at") {
        const userId = typeof n.user_id === "string" && n.user_id.trim() ? n.user_id.trim() : undefined;
        const userName = typeof n.user_name === "string" && n.user_name.trim() ? n.user_name.trim() : undefined;
        const target = userId ? byKey.get(userId) : undefined;
        const label = userName ?? target?.name ?? userId ?? "";
        if (label) line.push(label.startsWith("@") ? label : `@${label}`);
        // Consume only a contiguous prefix of native self nodes. Once rendered,
        // two different participants may be indistinguishable by display name.
        if (consuming) {
          nativePrefix = true;
          const id = target?.id ?? userId;
          if (id && self?.has(id)) start = line.length;
          else consuming = false;
        }
        if (scanningLeading && (userId || userName)) {
          leadingMentions.push({
            ...(target ?? {}),
            ...(!target && userId ? { id: userId } : {}),
            ...(userName ? { name: userName } : {}),
          });
        }
      } else if (n.tag === "img" && typeof n.image_key === "string" && n.image_key.trim()) {
        consuming = false;
        imageKeys.push(n.image_key.trim());
      }
    }
    const addressed = line.slice(start).join("").trim();
    if (addressed) addressedLines.push(addressed);
    const joined = line.join("").trim();
    if (joined) {
      bodyLines.push(joined);
      scanningLeading = false;
    }
  }

  const body = bodyLines.join("\n");
  const fullText = [title, body].filter(Boolean).join("\n");
  const addressedBody = nativePrefix ? addressedLines.join("\n") : undefined;
  return { title, body, fullText, imageKeys, leadingMentions, addressedBody };
}

function cleanInteractiveText(rawWithTags: string): string {
  let start = 0, result = "";
  while (start < rawWithTags.length) {
    const open = rawWithTags.indexOf("<", start);
    if (open < 0) break;
    const close = rawWithTags.indexOf(">", open);
    if (close < 0) break;
    const tag = rawWithTags.slice(open + 1, close).toLowerCase();
    if (["at", "font", "card"].some(name => tag === "/" + name || startsWithToken(tag, name))) {
      result += rawWithTags.slice(start, open) + " ";
    } else result += rawWithTags.slice(start, close + 1);
    start = close + 1;
  }
  return (result + rawWithTags.slice(start)).split("\n").map(line => line.trimEnd()).join("\n").trim();
}

export function normalizeInboundMentions(mentions: unknown): FeishuNormalizedMention[] {
  if (!Array.isArray(mentions)) return [];
  const out: FeishuNormalizedMention[] = [];
  for (const m of mentions) {
    if (!m || typeof m !== "object") continue;
    const rec = m as Record<string, unknown>;
    const nestedId = rec.id && typeof rec.id === "object" ? (rec.id as { open_id?: unknown }).open_id : undefined;
    const id = typeof rec.id === "string" ? rec.id : typeof nestedId === "string" ? nestedId : typeof rec.open_id === "string" ? rec.open_id : "";
    const key = typeof rec.key === "string" ? rec.key.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    out.push({ ...(key ? { key } : {}), ...(id ? { id } : {}), ...(name ? { name } : {}) });
  }
  return out;
}

export function restoreMentionPlaceholders(text: string, mentions: unknown): string {
  if (!text) return text;
  return restoreNormalized(text, normalizeInboundMentions(mentions));
}

function restoreNormalized(text: string, list: ReadonlyArray<FeishuNormalizedMention>): string {
  if (list.length === 0) return text;
  const byKey = new Map<string, string>();
  for (const m of list) {
    if (m.key && m.name) byKey.set(m.key, `@${m.name}`);
  }
  if (byKey.size === 0) return text;
  let start = 0, result = "";
  for (let i = text.indexOf("@_user_"); i >= 0; i = text.indexOf("@_user_", i + 1)) {
    const key = mentionKey(text, i);
    if (!key) continue;
    result += text.slice(start, i) + (byKey.get(key) ?? key);
    start = i + key.length;
  }
  return result + text.slice(start);
}

function stripLeadingAndRestore(rawText: string, list: ReadonlyArray<FeishuNormalizedMention>, self?: ReadonlySet<string>): string {
  let text = trimMentionPrefix(rawText);
  const isSelf = (m: FeishuNormalizedMention) => Boolean(m.id && self?.has(m.id));
  const includesSelf = list.some(isSelf);
  // A compact name shared with another or unidentified recipient cannot prove
  // which mention we are stripping. Native keys still identify their targets.
  const otherNames = new Set(list.filter(m => !isSelf(m)).map(m => m.name));
  const addressed = includesSelf ? list.filter(isSelf) : list;
  const names = addressed
    .filter(m => !includesSelf || !otherNames.has(m.name))
    .filter(m => !m.key || !rawText.includes(m.key))
    .map(m => m.name ?? "").filter(Boolean).sort((a, b) => b.length - a.length);
  while (text) {
    const key = mentionKey(text);
    if (key && addressed.some(m => m.key === key)) {
      text = trimMentionPrefix(text.slice(key.length));
      continue;
    }
    const name = names.find(name => startsWithToken(text, `@${name}`));
    if (!name) break;
    text = trimMentionPrefix(text.slice(name.length + 1));
  }
  return restoreNormalized(text, list).trim();
}

/**
 * Single source of truth for extracting pre-normalized text from Feishu message content
 * across `text`, `post`, and `interactive` (Schema 1.0 & 2.0) messages.
 */
export function extractFeishuRawText(messageType: string, content: unknown): string {
  const kind = classifyFeishuMessageKind(messageType);
  if (kind === "image") return "";
  const parsed = parseContentObject(content);
  if (parsed) {
    if (kind === "post") {
      const post = extractPostParts(parsed, new Map());
      return post.fullText;
    }
    if (kind === "interactive") {
      return cleanInteractiveText(readCard(parsed).text);
    }
    if (typeof parsed.text === "string") return parsed.text;
    return "";
  }
  return typeof content === "string" ? content : "";
}

export function extractFeishuEventText(messageType: string, content: unknown, mentions?: unknown): string {
  const rawText = extractFeishuRawText(messageType, content);
  const list = normalizeInboundMentions(mentions);
  return stripLeadingAndRestore(rawText, list);
}

export function extractFeishuEventImages(messageType: string, content: unknown): string[] {
  const kind = classifyFeishuMessageKind(messageType);
  const parsed = parseContentObject(content);
  if (!parsed) return [];
  if (kind === "image") {
    return typeof parsed.image_key === "string" && parsed.image_key.trim() ? [parsed.image_key.trim()] : [];
  }
  if (kind === "post") {
    return extractPostParts(parsed, new Map()).imageKeys;
  }
  return [];
}

/**
 * Parse a Feishu inbound event or OpenAPI message row once into structured facts,
 * avoiding repeated JSON.parse calls and duplicate mention normalization.
 */
export function parseFeishuInboundEvent(raw: unknown, self?: ReadonlySet<string>): ParsedFeishuInboundEvent | undefined {
  const outer = record(raw);
  const row = outer.message && typeof outer.message === "object"
    ? { ...(outer.message as Record<string, unknown>), sender: outer.sender, sender_type: record(outer.sender).sender_type }
    : outer;
  if (row.deleted === true) return undefined;
  const sender = record(row.sender);
  const senderId =
    str(row.sender_id) ??
    str(sender.id) ??
    str(record(sender.sender_id).open_id) ??
    str(record(sender.sender_id).app_id);
  const chatId = str(row.chat_id);
  const messageId = str(row.message_id);
  if (!chatId || !senderId) return undefined;

  const kind = classifyFeishuMessageKind(row.message_type ?? row.msg_type);
  const rawContent = typeof row.content === "string" && !row.content.trim()
    ? record(row.body).content ?? row.content : row.content ?? record(row.body).content;
  const parsed = parseContentObject(rawContent);
  const mentions = normalizeInboundMentions(row.mentions);
  const byKey = new Map<string, FeishuNormalizedMention>();
  const byId = new Map<string, FeishuNormalizedMention>();
  for (const m of mentions) {
    if (m.key) byKey.set(m.key, m);
    if (m.id) byId.set(m.id, m);
  }

  let rawText = "";
  let bodyText = "";
  let postTitle: string | undefined;
  let addressedBody: string | undefined;
  let imageKeys: string[] = [];
  let leadingMentions: FeishuLeadingMention[] = [];
  const card = kind === "interactive" && parsed ? readCard(parsed) : undefined;

  if (kind === "image") {
    if (parsed && typeof parsed.image_key === "string" && parsed.image_key.trim()) {
      imageKeys = [parsed.image_key.trim()];
    }
  } else if (kind === "post") {
    if (parsed) {
      const post = extractPostParts(parsed, byKey, self);
      addressedBody = post.addressedBody;
      postTitle = post.title || undefined;
      rawText = post.fullText;
      bodyText = post.body;
      imageKeys = post.imageKeys;
      const titleMentions = extractLeadingKeyMentions(post.title, byKey).mentions;
      leadingMentions = titleMentions.length ? titleMentions : post.leadingMentions;
    } else if (typeof rawContent === "string") {
      rawText = rawContent;
      bodyText = rawContent;
      leadingMentions = extractLeadingKeyMentions(rawContent, byKey).mentions;
    }
  } else if (kind === "interactive") {
    if (card) {
      const rawWithTags = card.text;
      leadingMentions = extractInteractiveLeadingMentions(rawWithTags, byKey, byId);
      rawText = cleanInteractiveText(rawWithTags);
      bodyText = rawText;
    } else if (typeof rawContent === "string") {
      leadingMentions = extractInteractiveLeadingMentions(rawContent, byKey, byId);
      rawText = cleanInteractiveText(rawContent);
      bodyText = rawText;
    }
  } else if (kind === "text") {
    rawText = parsed ? str(parsed.text) ?? "" : typeof rawContent === "string" ? rawContent : "";
    bodyText = rawText;
    leadingMentions = extractLeadingKeyMentions(rawText, byKey).mentions;
  }

  const commandText = addressedBody !== undefined
    ? restoreNormalized(addressedBody, mentions).trim()
    : stripLeadingAndRestore(bodyText, mentions, self);
  const text = postTitle ? [restoreNormalized(postTitle, mentions), commandText].filter(Boolean).join("\n") : commandText;
  const restoredForPeer = restoreNormalized(rawText, mentions);
  const senderTypeRaw = row.sender_type ?? sender.sender_type;
  const senderType = senderTypeRaw === "app" || senderTypeRaw === "bot" || senderTypeRaw === "user" ? senderTypeRaw : undefined;
  const chatType = row.chat_type === "group" || row.chat_type === "p2p" ? row.chat_type : undefined;
  const threadId = str(row.thread_id);
  const rootId = str(row.root_id);
  const parentId = str(row.reply_to) ?? str(row.parent_id);
  const createdAtMs = Number(row.create_time ?? row.create_time_ms) || Date.now();
  const isCard = kind === "interactive";
  const isProgress = card?.progress ?? false;

  const peerMessage: PeerInboundMessage | undefined =
    messageId && (kind === "text" || kind === "interactive" || kind === "post")
      ? {
          messageId,
          chatId,
          chatType,
          senderId,
          senderType,
          messageType: kind,
          threadId,
          rootId,
          replyTo: parentId,
          text: restoredForPeer,
          isCard,
          ...(card?.final ? { isFinalCard: true } : {}),
          isProgress,
          createdAtMs,
        }
      : undefined;

  return {
    kind,
    chatId,
    chatType,
    messageId,
    threadId,
    rootId,
    parentId,
    senderId,
    senderType,
    createdAtMs,
    mentions,
    leadingMentions,
    postTitle,
    rawText,
    bodyText,
    text,
    commandText,
    imageKeys,
    isCard,
    isProgress,
    peerMessage,
  };
}

export function parsePeerMessage(raw: unknown): PeerInboundMessage | undefined {
  return parseFeishuInboundEvent(raw)?.peerMessage;
}

export function wireText(text: string, mentions?: PeerSendRequest["mentions"]) {
  const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const tags = (mentions ?? []).filter(m => m.id && m.id !== "all").map(m => `<at user_id="${escape(m.id)}">${escape(redact(m.name ?? m.id))}</at>`);
  return JSON.stringify({ text: [...tags, redact(text).replace(/<\s*at\b/gi, "&lt;at")].join(" ") });
}
