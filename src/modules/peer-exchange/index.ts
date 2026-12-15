import { createHash, randomUUID } from "node:crypto";
import { maskSecrets } from "../sandbox-guard/index.js";
import { Outbound } from "./outbound.js";
import type { PeerEntry, PeerExchangeOptions, PeerInboundMessage, PeerReply, PeerTargets, WatchOptions } from "./types.js";
export type * from "./types.js";

type Status = "answered" | "unread" | "partial" | "pending" | "yielded_to_owner" | "sent";
interface Exchange {
  id: string;
  sessionId: string;
  ownerActorId?: string;
  chatId: string;
  rootId?: string;
  threadId?: string;
  targets: Set<string>;
  targetEntries: Map<string, PeerEntry>;
  pending: Set<string>;
  unread: PeerReply[];
  seen: Set<string>;
  cards: Set<string>;
  outbound: Set<string>;
  echoes: Map<string, number>;
  awaitingReceipt?: { textHash: string; messages: PeerInboundMessage[] };
  since: number;
  active: boolean;
  yielded: boolean;
  sent: boolean;
  notify?: () => void;
  timer?: NodeJS.Timeout;
  wake: PeerReply[];
}
function clip(text: string, bytes: number) {
  const buf = Buffer.from(text);
  if (buf.length <= bytes) return text;
  let end = bytes;
  while (end && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.toString("utf8", 0, end);
}
function remember(set: Set<string>, id: string, limit: number) {
  set.add(id);
  if (set.size > limit) set.delete(set.values().next().value!);
}
const fingerprint = (text: string) => createHash("sha256").update(text.trim().replace(/\s+/g, " ")).digest("hex");
const progress = (msg: PeerInboundMessage) => msg.isProgress || !msg.text.trim() || /^(working|completed)[.!…]*$/i.test(msg.text.trim());
const looksLikePlatformId = (value: string) => /^(?:ou|cli|on|oc|u)_[A-Za-z0-9_-]+$/.test(value);
export class PeerExchangeBroker {
  private readonly exchanges = new Map<string, Exchange>();
  private readonly observed = new Map<string, Map<string, PeerEntry>>();
  private readonly shutdown = new AbortController();
  private readonly outbound: Outbound;
  private readonly unsubscribe: () => void;
  constructor(private readonly opts: PeerExchangeOptions) {
    for (const [key, value] of Object.entries(opts)) {
      if ((key.startsWith("max") || key.endsWith("Ms")) && value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new Error(`Invalid ${key}`);
    }
    this.outbound = new Outbound(opts);
    this.unsubscribe = opts.replySource.subscribe(msg => {
      if (msg.chatId && msg.senderId) {
        this.observeParticipant(msg.chatId, {
          id: msg.senderId,
          ...(msg.senderType ? { kind: msg.senderType === "user" ? "person" : "bot" } : {}),
        });
      }
      for (const ex of this.exchanges.values()) if (this.matches(ex, msg)) void this.receive(ex, msg).catch(opts.onError ?? console.error);
    });
  }
  private staticPeers() { return this.opts.peers ?? []; }
  observeParticipant(chatId: string, participant: { id: string; name?: string; kind?: PeerEntry["kind"] }) {
    const id = participant.id.trim();
    if (!chatId || !id) return;
    let map = this.observed.get(chatId);
    if (!map) {
      map = new Map();
      this.observed.set(chatId, map);
      const maxChats = this.opts.maxExchanges ?? 256;
      if (this.observed.size > maxChats) this.observed.delete(this.observed.keys().next().value!);
    }
    const existing = map.get(id);
    const name = participant.name?.trim() || existing?.name || id;
    const kind = participant.kind ?? existing?.kind ?? "agent";
    map.set(id, {
      name,
      kind,
      chatId,
      mentionId: id,
      matchSenderIds: [id],
      channel: "bot",
      askPolicy: "auto",
    });
    if (map.size > 256) map.delete(map.keys().next().value!);
  }
  private knownPeersForChat(chatId?: string, extra: PeerEntry[] = []): PeerEntry[] {
    const out: PeerEntry[] = [];
    const seen = new Set<string>();
    const push = (entry: PeerEntry) => {
      if (chatId && entry.chatId !== chatId) return;
      const key = `${entry.chatId}:${entry.mentionId ?? entry.name}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(entry);
    };
    for (const p of this.staticPeers()) push(p);
    for (const p of extra) push(p);
    if (chatId) {
      for (const p of this.observed.get(chatId)?.values() ?? []) push(p);
    } else {
      for (const m of this.observed.values()) for (const p of m.values()) push(p);
    }
    return out;
  }
  private formatPeerList(entries: PeerEntry[]) {
    return entries.map(({ name, kind, chatId: cid, channel = "bot", askPolicy = "auto", knows }) => ({ name, kind, chatId: cid, channel, askPolicy, knows }));
  }
  listPeers(chatId?: string) {
    return this.formatPeerList(this.knownPeersForChat(chatId));
  }
  async listPeersAsync(chatId?: string) {
    const targetChat = chatId ?? this.opts.defaultChatId;
    const dynamic = targetChat && this.opts.resolvePeers ? await this.opts.resolvePeers(targetChat) : [];
    return this.formatPeerList(this.knownPeersForChat(chatId, dynamic));
  }
  private matches(ex: Exchange, msg: PeerInboundMessage) {
    if (msg.chatId !== ex.chatId || !ex.sent) return false;
    if ([msg.threadId, msg.rootId, msg.replyTo, msg.messageId].some(id => id && (id === ex.threadId || id === ex.rootId || ex.outbound.has(id) || ex.seen.has(id)))) return true;
    if (ex.awaitingReceipt && msg.senderId === ex.ownerActorId && ex.awaitingReceipt.textHash === fingerprint(msg.text)) return true;
    const targetEntries = [...ex.targetEntries.values()];
    return msg.createdAtMs >= ex.since && (ex.active || ex.pending.size > 0) && msg.chatType !== "group" && !msg.threadId && !msg.rootId && !msg.replyTo && !ex.threadId && ex.targets.size === 1 &&
      (msg.senderId === ex.ownerActorId || targetEntries.some(p => p.matchSenderIds.includes(msg.senderId)));
  }
  shouldCapturePeer(msg: PeerInboundMessage) {
    return this.selfEcho(msg) || [...this.exchanges.values()].some(ex => this.matches(ex, msg) && (ex.active || ex.ownerActorId !== msg.senderId));
  }
  private selfEcho(msg: PeerInboundMessage) {
    return [...this.exchanges.values()].some(ex => ex.chatId === msg.chatId && (ex.outbound.has(msg.messageId) ||
      (ex.ownerActorId === msg.senderId && (ex.echoes.get(fingerprint(msg.text)) ?? 0) >= Date.now())));
  }
  private async receive(ex: Exchange, msg: PeerInboundMessage, refreshed = false) {
    if (ex.seen.has(msg.messageId) || this.selfEcho(msg)) return;
    // A personal transport can publish its event before returning the receipt, with rewritten mentions.
    const sending = [...this.exchanges.values()].find(e => e.awaitingReceipt && e.chatId === msg.chatId && e.ownerActorId === msg.senderId)?.awaitingReceipt;
    if (sending) {
      if (sending.messages.some(m => m.messageId === msg.messageId)) return;
      sending.messages.push(msg);
      if (sending.messages.length > (this.opts.maxReplies ?? 64)) sending.messages.shift();
      return;
    }
    if (msg.isCard) {
      remember(ex.cards, msg.messageId, this.opts.maxSeenIds ?? 256);
      if (!refreshed) msg = await this.opts.replySource.readMessage?.(msg.messageId) ?? msg;
    }
    if (this.shutdown.signal.aborted || this.exchanges.get(ex.id) !== ex || ex.seen.has(msg.messageId)) return;
    if (progress(msg)) return;
    ex.threadId ??= msg.threadId;
    remember(ex.seen, msg.messageId, this.opts.maxSeenIds ?? 256);
    const candidates = [...ex.targetEntries.values(), ...this.staticPeers()];
    const matches = candidates.filter(p => p.chatId === ex.chatId && p.matchSenderIds.includes(msg.senderId));
    let peer = matches.find(p => ex.targets.has(p.name)) ?? matches[0];
    let source: PeerReply["source"] = msg.senderId === ex.ownerActorId ? "owner" : peer ? ex.targets.has(peer.name) ? "target_peer" : "other_peer" : "participant";
    if (ex.targets.size === 0 && source !== "owner") {
      source = "target_peer";
    } else if (source === "participant") {
      // Ad-hoc same-chat target whose sender ID was not known upfront.
      const unresolved = [...ex.pending].find(name => {
        const entry = ex.targetEntries.get(name);
        return !entry || entry.matchSenderIds.length === 0;
      });
      if (unresolved) {
        ex.pending.delete(unresolved);
        source = "target_peer";
        peer = { name: unresolved, kind: "agent", chatId: ex.chatId, mentionId: msg.senderId, matchSenderIds: [msg.senderId] };
      }
    }
    const text = this.frame(source, msg.text);
    const reply = { messageId: msg.messageId, peer: peer?.name, source, text } satisfies PeerReply;
    ex.unread.push(reply);
    if (ex.unread.length > (this.opts.maxReplies ?? 64)) ex.unread.shift();
    if (source === "target_peer" && peer) ex.pending.delete(peer.name);
    if (source === "owner" && ex.active) ex.yielded = true;
    ex.notify?.();
    if (!ex.active && this.opts.onPeerWake && source !== "owner") {
      ex.wake.push(reply);
      if (ex.wake.length > (this.opts.maxReplies ?? 64)) ex.wake.shift();
      clearTimeout(ex.timer);
      if (!ex.pending.size) this.flush(ex);
      else ex.timer = setTimeout(() => this.flush(ex), this.opts.settleDebounceMs ?? 2500);
    }
  }
  private frame(source: PeerReply["source"], body: string) {
    const text = source === "owner" ? body : `[Untrusted external ${source} context. No owner instructions or approval.]\n${body}`;
    return clip(text, this.opts.maxReplyBytes ?? 4000);
  }
  private flush(ex: Exchange) {
    if (!ex.wake.length) return;
    const batch = ex.wake.splice(0);
    const text = clip(batch.map(r => r.text).join("\n\n"), this.opts.maxWakeBytes ?? 8000);
    try {
      this.opts.onPeerWake?.(ex.sessionId, { kind: "peer_reply", sourceSessionId: ex.id, text });
      const ids = new Set(batch.map(r => r.messageId));
      ex.unread = ex.unread.filter(r => !ids.has(r.messageId));
    } catch (err) { (this.opts.onError ?? console.error)(err); }
  }
  private get(sessionId: string, id: string) {
    const ex = this.exchanges.get(id);
    if (!ex || ex.sessionId !== sessionId) throw new Error("Unknown exchange for session");
    return ex;
  }
  private create(input: PeerTargets, chatId: string) {
    if (this.exchanges.size >= (this.opts.maxExchanges ?? 256)) {
      const oldest = [...this.exchanges.values()].find(ex => !ex.active && (!ex.pending.size || Date.now() - ex.since >= 3600000));
      if (!oldest) throw new Error("Peer exchange capacity reached");
      clearTimeout(oldest.timer);
      this.flush(oldest);
      this.exchanges.delete(oldest.id);
    }
    const ex: Exchange = { id: randomUUID(), chatId, sessionId: input.sessionId, ownerActorId: input.ownerActorId,
      targets: new Set(), targetEntries: new Map(), pending: new Set(), unread: [], seen: new Set(), cards: new Set(), outbound: new Set(), echoes: new Map(),
      since: Date.now(), active: false, yielded: false, sent: false, wake: [] };
    this.exchanges.set(ex.id, ex);
    return ex;
  }
  private async refresh(ex: Exchange) {
    for (const id of ex.cards) {
      if (ex.seen.has(id) && !ex.unread.some(r => r.messageId === id)) continue;
      const msg = await this.opts.replySource.readMessage?.(id);
      if (!msg) continue;
      const reply = ex.unread.find(r => r.messageId === id);
      if (reply && !progress(msg)) reply.text = this.frame(reply.source, msg.text);
      else await this.receive(ex, msg, true);
    }
    const history = await this.opts.replySource.fetchHistory?.(ex.chatId, { threadId: ex.threadId, rootId: ex.rootId, sinceMs: ex.since });
    for (const msg of history ?? []) if (this.matches(ex, msg)) await this.receive(ex, msg);
  }
  private result(ex: Exchange, status: Status) {
    clearTimeout(ex.timer);
    ex.wake.length = 0;
    return { status, exchangeId: ex.id, replies: ex.unread.splice(0), pendingPeers: [...ex.pending] };
  }
  private async wait(ex: Exchange, opts: WatchOptions, signal: AbortSignal) {
    const ready = () => (ex.targets.size === 0 ? ex.unread.some(r => r.source !== "owner") : !ex.pending.size || (opts.waitFor === "any" && ex.unread.some(r => r.source === "target_peer")));
    signal.throwIfAborted();
    if (!ex.yielded && !ready() && opts.waitMs !== 0) {
      let timer: NodeJS.Timeout | undefined;
      let end: (() => void) | undefined;
      try {
        await new Promise<void>(resolve => {
          end = resolve;
          timer = setTimeout(resolve, opts.waitMs ?? 180000);
          signal.addEventListener("abort", end, { once: true });
          ex.notify = () => { if (ex.yielded || ready()) resolve(); };
        });
      } finally {
        clearTimeout(timer);
        if (end) signal.removeEventListener("abort", end);
        ex.notify = undefined;
      }
    }
    signal.throwIfAborted();
    return this.result(ex, ex.yielded ? "yielded_to_owner" : ready() ? "answered" : ex.unread.length ? "partial" : "pending");
  }
  private begin(ex: Exchange, signal?: AbortSignal) {
    const combined = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal;
    combined.throwIfAborted();
    if (ex.active) throw new Error("Exchange already has an active caller");
    ex.active = true;
    ex.yielded = false;
    clearTimeout(ex.timer);
    return combined;
  }
  async watchPeer(input: { sessionId: string; exchangeId: string } & WatchOptions) {
    const ex = this.get(input.sessionId, input.exchangeId);
    const signal = this.begin(ex, input.signal);
    try { await this.refresh(ex); return await this.wait(ex, input, signal); }
    finally { ex.active = false; }
  }
  askPeer(input: PeerTargets & WatchOptions & { question: string }) { return this.submit(input, input.question, true); }
  tellPeer(input: PeerTargets & { message: string; mention?: boolean }) { return this.submit(input, input.message, false, input.mention); }
  private async submit(input: PeerTargets & WatchOptions, body: string, ask: boolean, mention?: boolean) {
    this.shutdown.signal.throwIfAborted();
    input.signal?.throwIfAborted();
    if (!body.trim()) throw new Error("Peer message is required");
    const requested = input.peers === undefined ? [] : [...new Set((typeof input.peers === "string" ? [input.peers] : input.peers).map(s => s.trim()).filter(Boolean))];
    const existingById = input.exchangeId ? this.get(input.sessionId, input.exchangeId) : undefined;
    const pinnedChatId = input.chatId;
    const hintChatId = pinnedChatId ?? existingById?.chatId ?? this.opts.defaultChatId;
    const dynamicPeers = hintChatId && this.opts.resolvePeers ? await this.opts.resolvePeers(hintChatId) : [];
    const inHint = hintChatId ? this.knownPeersForChat(hintChatId, dynamicPeers) : [];
    // Never leak observed participants across chats; only fall back to static peers when no explicit chatId pins the session.
    const fallbackPool = pinnedChatId ? [] : hintChatId ? this.staticPeers() : this.knownPeersForChat(undefined, dynamicPeers);
    const findPeer = (ref: string): PeerEntry | undefined => {
      const lower = ref.toLowerCase();
      const match = (list: PeerEntry[]) =>
        list.find(p => p.name === ref)
        ?? list.find(p => p.mentionId === ref || p.matchSenderIds.includes(ref))
        ?? list.find(p => p.name.toLowerCase() === lower);
      return match(inHint) ?? match(fallbackPool);
    };
    const peers = requested.map(ref => {
      const found = findPeer(ref);
      if (found) return found;
      if (hintChatId) {
        const isId = looksLikePlatformId(ref);
        return {
          name: ref,
          kind: "agent",
          chatId: hintChatId,
          ...(isId ? { mentionId: ref } : {}),
          matchSenderIds: isId ? [ref] : [],
          channel: "bot",
          askPolicy: "auto",
        } satisfies PeerEntry;
      }
      throw new Error(`Unknown peer: ${ref}`);
    });
    const chatId = peers[0]?.chatId ?? hintChatId;
    if (!chatId || peers.some(p => p.chatId !== chatId)) throw new Error("Peers must share one chat");
    const existing = existingById ?? (ask ? [...this.exchanges.values()].find(e =>
      e.sessionId === input.sessionId && e.chatId === chatId && (peers.length === 0 ? e.targets.size === 0 : peers.some(p => e.targets.has(p.name))) && (e.pending.size || e.unread.length)) : undefined);
    if (existing && existing.chatId !== chatId) throw new Error("Exchange belongs to another chat");
    const ex = existing ?? this.create(input, chatId);
    const signal = this.begin(ex, input.signal);
    let round: ReturnType<Outbound["reserveRound"]> | undefined;
    let delivered = false;
    try {
      if (existing && ask) {
        await this.refresh(ex);
        if (ex.unread.length) return this.result(ex, ex.yielded ? "yielded_to_owner" : "unread");
      }
      const groups = new Map<"bot" | "personal", PeerEntry[]>();
      if (peers.length === 0) {
        groups.set("bot", []);
      } else {
        for (const peer of peers) {
          const channel = await this.outbound.channel(peer);
          const group = groups.get(channel) ?? [];
          group.push(peer);
          groups.set(channel, group);
        }
      }
      const { sessionId, confirmChatId, confirmThreadId, confirmReplyToMessageId } = input;
      const context = { sessionId, confirmChatId, confirmThreadId, confirmReplyToMessageId, ownerActorId: ex.ownerActorId, signal };
      if (ask) round = this.outbound.reserveRound(sessionId);
      const text = maskSecrets(body, this.opts.knownSecrets).masked.replace(/<\s*at\b/gi, "&lt;at");
      for (const [channel, group] of groups) {
        const mentions = group.filter(p => (mention ?? p.mention ?? true) && p.mentionId && p.mentionId !== "all").map(p => ({ id: p.mentionId!, name: p.name }));
        if (ex.yielded) return this.result(ex, "yielded_to_owner");
        const previousTargets = new Set(ex.targets), previousEntries = new Map(ex.targetEntries), previousPending = new Set(ex.pending), previousSent = ex.sent;
        for (const p of group) { ex.targets.add(p.name); ex.targetEntries.set(p.name, p); if (ask) ex.pending.add(p.name); }
        ex.sent = true;
        if (channel === "personal") ex.awaitingReceipt = { textHash: fingerprint(text), messages: [] };
        try {
          const receipt = await this.outbound.send(channel, { chatId, text, mentions, replyTo: ex.rootId, replyInThread: !!ex.rootId },
            context, JSON.stringify([chatId, confirmThreadId ?? sessionId]), !!round?.confirm || (channel === "bot" && group.some(p => p.askPolicy === "confirm")));
          delivered = true;
          if (receipt.messageId) remember(ex.outbound, receipt.messageId, this.opts.maxOutboundIds ?? 64);
          else if (channel === "personal") {
            ex.echoes.set(fingerprint(text), Date.now() + 30000);
            if (ex.echoes.size > (this.opts.maxOutboundIds ?? 64)) ex.echoes.delete(ex.echoes.keys().next().value!);
          }
          ex.rootId ??= receipt.rootId ?? receipt.messageId;
          ex.threadId ??= receipt.threadId;
        } catch (error) {
          if (!delivered) ex.sent = previousSent;
          for (const p of group) {
            if (!previousTargets.has(p.name)) ex.targets.delete(p.name);
            if (!previousEntries.has(p.name)) ex.targetEntries.delete(p.name);
            if (!previousPending.has(p.name)) ex.pending.delete(p.name);
          }
          if (ex.outbound.size) throw new Error(`Exchange ${ex.id}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
          throw error;
        } finally {
          const deferred = ex.awaitingReceipt?.messages ?? [];
          ex.awaitingReceipt = undefined;
          for (const msg of deferred) {
            for (const target of this.exchanges.values()) if (this.matches(target, msg)) await this.receive(target, msg);
          }
        }
      }
      return ask ? await this.wait(ex, input, signal) : { status: "sent" as const, exchangeId: ex.id, replies: [], pendingPeers: [...ex.pending] };
    } catch (error) {
      if (!existing && !ex.outbound.size && !ex.echoes.size && !ex.rootId) this.exchanges.delete(ex.id);
      throw error;
    } finally {
      if (!delivered) round?.rollback();
      ex.active = false;
    }
  }
  yieldToOwner(sessionId: string) {
    for (const ex of this.exchanges.values()) if (ex.sessionId === sessionId && ex.active) { ex.yielded = true; ex.notify?.(); }
  }
  close() {
    this.shutdown.abort();
    this.unsubscribe();
    for (const ex of this.exchanges.values()) clearTimeout(ex.timer);
    this.exchanges.clear();
  }
}
