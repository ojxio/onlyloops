/**
 * Minimal zero-dependency protobuf wire codec for the native Feishu/Lark Web
 * IM gateway subset (Packet, PutMessageRequest/Response, RichText segments,
 * PutChat, PullChatsByIds, PullMessagesByIds, UniversalSearch).
 */

export interface WireField {
  field: number;
  wireType: number;
  varint?: bigint;
  bytes?: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeVarint(value: number | bigint): Uint8Array {
  let v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n) v = BigInt.asUintN(64, v);
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Uint8Array.from(out);
}

export function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function encTag(field: number, wireType: number): Uint8Array {
  return encodeVarint((field << 3) | wireType);
}

export function encVarintField(field: number, value: number | bigint | boolean): Uint8Array {
  const num = typeof value === "boolean" ? (value ? 1 : 0) : value;
  return concatBytes(encTag(field, 0), encodeVarint(num));
}

export function encBytesField(field: number, bytes: Uint8Array): Uint8Array {
  return concatBytes(encTag(field, 2), encodeVarint(bytes.length), bytes);
}

export function encStringField(field: number, value: string): Uint8Array {
  return encBytesField(field, encoder.encode(value));
}

export function encMapEntry(field: number, key: string, valueBytes: Uint8Array): Uint8Array {
  return encBytesField(field, concatBytes(encStringField(1, key), encBytesField(2, valueBytes)));
}

export function encMapStringEntry(field: number, key: string, value: string): Uint8Array {
  return encBytesField(field, concatBytes(encStringField(1, key), encStringField(2, value)));
}

export function decodeFields(buf: Uint8Array): WireField[] {
  let i = 0;
  const out: WireField[] = [];
  const readVarint = (): bigint => {
    let shift = 0n;
    let value = 0n;
    while (i < buf.length) {
      const b = buf[i++]!;
      value |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return value;
      shift += 7n;
      if (shift > 63n) throw new Error("Protobuf varint overflow");
    }
    throw new Error("Truncated protobuf varint");
  };
  while (i < buf.length) {
    const tag = Number(readVarint());
    const field = tag >>> 3;
    const wireType = tag & 7;
    if (field === 0) throw new Error("Invalid protobuf field number 0");
    if (wireType === 0) {
      out.push({ field, wireType, varint: readVarint() });
    } else if (wireType === 2) {
      const len = Number(readVarint());
      if (len < 0 || i + len > buf.length) throw new Error("Truncated protobuf length-delimited field");
      out.push({ field, wireType, bytes: buf.subarray(i, i + len) });
      i += len;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) throw new Error("Truncated protobuf 32-bit field");
      out.push({ field, wireType, bytes: buf.subarray(i, i + 4) });
      i += 4;
    } else if (wireType === 1) {
      if (i + 8 > buf.length) throw new Error("Truncated protobuf 64-bit field");
      out.push({ field, wireType, bytes: buf.subarray(i, i + 8) });
      i += 8;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
  return out;
}

function getString(fields: WireField[], field: number): string {
  const found = fields.find((f) => f.field === field && f.bytes !== undefined);
  return found?.bytes ? decoder.decode(found.bytes) : "";
}

function getVarint(fields: WireField[], field: number): number {
  const found = fields.find((f) => f.field === field && f.varint !== undefined);
  return found?.varint !== undefined ? Number(found.varint) : 0;
}

function getBytes(fields: WireField[], field: number): Uint8Array | undefined {
  return fields.find((f) => f.field === field && f.bytes !== undefined)?.bytes;
}

export function encodePacket(cmd: number, cid: string, payload: Uint8Array): Uint8Array {
  return concatBytes(
    encVarintField(2, 1), // payloadType = PB (1)
    encVarintField(3, cmd),
    encBytesField(5, payload),
    encStringField(6, cid),
  );
}

export interface DecodedPacket {
  payloadType: number;
  cmd: number;
  status: number;
  payload: Uint8Array;
  cid: string;
}

export function decodePacket(buf: Uint8Array): DecodedPacket {
  const fields = decodeFields(buf);
  return {
    payloadType: getVarint(fields, 2),
    cmd: getVarint(fields, 3),
    status: getVarint(fields, 4),
    payload: getBytes(fields, 5) ?? new Uint8Array(0),
    cid: getString(fields, 6),
  };
}

export type PersonalSegment =
  | { kind: "text"; text: string; bold?: boolean }
  | { kind: "link"; text: string; url: string }
  | { kind: "mention"; userId: string; text: string }
  | { kind: "emoji"; key: string };

export interface PutMessageInput {
  chatId: string;
  cid: string;
  text: string;
  segments?: PersonalSegment[];
  replyTo?: string;
  rootId?: string;
  replyInThread?: boolean;
}

export function encodePutMessageRequest(input: PutMessageInput): Uint8Array {
  const segments: PersonalSegment[] = input.segments?.length
    ? input.segments
    : [{ kind: "text", text: input.text }];
  const elementIds: Uint8Array[] = [];
  const dictEntries: Uint8Array[] = [];
  const atIds: Uint8Array[] = [];
  let innerText = "";

  segments.forEach((seg, idx) => {
    const id = String(idx + 1);
    const styleParts: Uint8Array[] = [];
    let tag: number;
    let property: Uint8Array;
    if (seg.kind === "text") {
      tag = 1;
      if (seg.bold) styleParts.push(encMapStringEntry(2, "fontWeight", "bold"));
      innerText += seg.text;
      property = encStringField(1, seg.text);
    } else if (seg.kind === "link") {
      tag = 6;
      innerText += seg.text;
      property = concatBytes(encStringField(1, seg.url), encStringField(2, seg.text));
    } else if (seg.kind === "mention") {
      tag = 5;
      innerText += seg.text;
      atIds.push(encStringField(6, id));
      property = concatBytes(encStringField(1, seg.userId), encStringField(2, seg.text));
    } else {
      tag = 10;
      innerText += `[${seg.key}]`;
      property = encStringField(1, seg.key);
    }
    const element = concatBytes(
      encVarintField(1, tag),
      ...styleParts,
      encBytesField(3, property),
    );
    elementIds.push(encStringField(1, id));
    dictEntries.push(encMapEntry(1, id, element));
  });

  const richText = concatBytes(
    ...elementIds,
    encStringField(2, innerText),
    encBytesField(3, concatBytes(...dictEntries)),
    ...atIds,
  );
  const content = encBytesField(14, richText);
  const rootId = (input.rootId && input.rootId.trim()) || input.replyTo || "";
  const parentId = input.replyTo || "";

  const parts: Uint8Array[] = [
    encVarintField(1, 4), // Message.Type.POST = 4
    encBytesField(2, content),
    encStringField(3, input.chatId),
    ...(rootId ? [encStringField(4, rootId)] : []),
    ...(parentId ? [encStringField(5, parentId)] : []),
    encStringField(6, input.cid),
    encVarintField(7, true), // isNotified
    encVarintField(9, 1), // version
    ...(input.replyInThread ? [encVarintField(12, true)] : []),
  ];
  return concatBytes(...parts);
}

export interface NativeMessageInfo {
  id: string;
  fromId: string;
  createTime: number;
  rootId: string;
  parentId: string;
  chatId: string;
  position: number;
  threadId: string;
}

function decodeNativeMessage(buf: Uint8Array): NativeMessageInfo {
  const fields = decodeFields(buf);
  return {
    id: getString(fields, 1),
    fromId: getString(fields, 3),
    createTime: getVarint(fields, 4),
    rootId: getString(fields, 8),
    parentId: getString(fields, 9),
    chatId: getString(fields, 10),
    position: getVarint(fields, 13),
    threadId: getString(fields, 20),
  };
}

export function decodePutMessageResponse(buf: Uint8Array): NativeMessageInfo | undefined {
  const msgBytes = getBytes(decodeFields(buf), 1);
  return msgBytes ? decodeNativeMessage(msgBytes) : undefined;
}

export function encodePutChatRequest(chatterId: string): Uint8Array {
  return concatBytes(encVarintField(1, 1), encStringField(6, chatterId));
}

export function decodePutChatResponse(buf: Uint8Array): string | undefined {
  const chatBytes = getBytes(decodeFields(buf), 1);
  if (!chatBytes) return undefined;
  const id = getString(decodeFields(chatBytes), 1);
  return id || undefined;
}

export function encodeDeleteMessageRequest(messageId: string): Uint8Array {
  return encStringField(1, messageId);
}

export function encodePullMessagesRequest(messageIds: string[]): Uint8Array {
  return concatBytes(...messageIds.map((id) => encStringField(1, id)));
}

export function encodePullMessagesByPositionsRequest(
  chatId: string,
  positions: ReadonlyArray<number>,
): Uint8Array {
  return concatBytes(
    encStringField(1, chatId),
    ...positions.map((pos) => encVarintField(2, pos)),
  );
}

export function decodePullMessagesResponse(buf: Uint8Array): Map<string, NativeMessageInfo> {
  const map = new Map<string, NativeMessageInfo>();
  for (const f of decodeFields(buf)) {
    if (f.field !== 1 || !f.bytes) continue;
    const entry = decodeFields(f.bytes);
    const varintKey = entry.find((ef) => ef.field === 1 && ef.varint !== undefined)?.varint;
    const key = getString(entry, 1) || (varintKey !== undefined ? varintKey.toString() : "");
    const valBytes = getBytes(entry, 2);
    if (key && valBytes) map.set(key, decodeNativeMessage(valBytes));
  }
  return map;
}

export interface NativeChatInfo {
  id: string;
  name: string;
  chatMode: number;
  lastMessagePosition: number;
}

export function encodePullChatsRequest(chatIds: string[]): Uint8Array {
  return concatBytes(...chatIds.map((id) => encStringField(1, id)));
}

export function decodePullChatsResponse(buf: Uint8Array): Map<string, NativeChatInfo> {
  const map = new Map<string, NativeChatInfo>();
  for (const f of decodeFields(buf)) {
    if (f.field !== 1 || !f.bytes) continue;
    const entry = decodeFields(f.bytes);
    const key = getString(entry, 1);
    const valBytes = getBytes(entry, 2);
    if (!key || !valBytes) continue;
    const chatFields = decodeFields(valBytes);
    map.set(key, {
      id: getString(chatFields, 1) || key,
      name: getString(chatFields, 4),
      chatMode: getVarint(chatFields, 39),
      lastMessagePosition: getVarint(chatFields, 15),
    });
  }
  return map;
}

export function encodeSearchRequest(input: { id: string; query: string; scopeKind: 1 | 3; locale: string }): Uint8Array {
  const scope = input.scopeKind === 3
    ? concatBytes(encVarintField(1, 3), encBytesField(2, encBytesField(1, new Uint8Array(0))))
    : encVarintField(1, input.scopeKind);
  const options = concatBytes(
    encStringField(1, "SMART_SEARCH"),
    encBytesField(2, scope),
    encStringField(5, "messenger"),
  );
  const header = concatBytes(
    encStringField(1, input.id),
    encVarintField(2, 1),
    encStringField(3, input.query),
    encBytesField(5, options),
    encStringField(6, input.locale),
  );
  return encBytesField(1, header);
}

export interface NativeSearchItem {
  id: string;
  kind: number;
  title: string;
}

function stripHighlightTags(raw: string): string {
  let clean = "";
  let rest = raw;
  while (true) {
    const start = rest.indexOf("<");
    if (start < 0) return clean + rest;
    clean += rest.slice(0, start);
    const tail = rest.slice(start + 1);
    const end = tail.indexOf(">");
    if (end > 0) rest = tail.slice(end + 1);
    else {
      clean += "<";
      rest = tail;
    }
  }
}

export function decodeSearchResponse(buf: Uint8Array): NativeSearchItem[] {
  const out: NativeSearchItem[] = [];
  for (const f of decodeFields(buf)) {
    if (f.field !== 2 || !f.bytes) continue;
    const fields = decodeFields(f.bytes);
    const id = getString(fields, 1);
    if (!id) continue;
    out.push({
      id,
      kind: getVarint(fields, 2),
      title: stripHighlightTags(getString(fields, 3)),
    });
  }
  return out;
}
