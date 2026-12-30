import type { PeerContext, PeerEntry, PeerExchangeOptions, PeerSendRequest, PeerReceipt } from "./types.js";

export class Outbound {
  private readonly membership = new Map<string, { present: boolean; expires: number }>();
  private readonly personalQueue = new Map<string, Promise<unknown>>();
  private readonly asks = new Map<string, number>();
  private readonly messages = new Map<string, { times: number[]; pending: number }>();
  constructor(private readonly opts: PeerExchangeOptions) {}

  async channel(peer: PeerEntry) {
    if (peer.channel !== "auto") return peer.channel ?? "bot";
    const cached = this.membership.get(peer.chatId);
    if (cached && cached.expires > Date.now()) return cached.present ? "bot" : "personal";
    const check = this.opts.transport.isBotInChat;
    if (!check) throw new Error("Bot membership lookup required for auto routing");
    const present = await check(peer.chatId);
    this.membership.set(peer.chatId, { present, expires: Date.now() + (this.opts.botMembershipTtlMs ?? 60000) });
    if (!present) {
      throw new Error("Bot is not in the target chat; automatic switching to personal send is disabled. Set channel: 'personal' explicitly.");
    }
    return "bot";
  }

  reserveRound(sessionId: string) {
    const count = this.asks.get(sessionId) ?? 0;
    const limit = this.opts.maxAsksPerSession ?? 5;
    // A full ledger conservatively requires confirmation for an untracked session.
    const tracked = count > 0 || this.asks.size < (this.opts.maxExchanges ?? 256);
    if (tracked) this.asks.set(sessionId, count + 1);
    return {
      confirm: !tracked || count >= limit,
      rollback: () => {
        if (!tracked) return;
        const remaining = (this.asks.get(sessionId) ?? 1) - 1;
        if (remaining) this.asks.set(sessionId, remaining);
        else this.asks.delete(sessionId);
      },
    };
  }

  async send(channel: "bot" | "personal", req: PeerSendRequest, ctx: PeerContext, budgetKey: string, confirm: boolean): Promise<PeerReceipt> {
    const now = Date.now();
    for (const [key, bucket] of this.messages) {
      while (bucket.times.length && bucket.times[0]! <= now - 3600000) bucket.times.shift();
      if (!bucket.times.length && !bucket.pending) this.messages.delete(key);
    }
    const bucket = this.messages.get(budgetKey) ?? { times: [], pending: 0 };
    const limit = this.opts.maxThreadMessagesPerHour ?? 6;
    const full = !this.messages.has(budgetKey) && this.messages.size >= (this.opts.maxExchanges ?? 256);
    const requireConfirmation = confirm || full || bucket.times.length + bucket.pending >= limit;
    if (!full) this.messages.set(budgetKey, bucket);
    // Count concurrent reservations, then charge only successful sends at receipt time.
    bucket.pending++;
    try {
      const receipt = await this.dispatch(channel, req, ctx, requireConfirmation);
      bucket.times.push(Date.now());
      if (bucket.times.length > limit) bucket.times.shift();
      return receipt;
    } finally { bucket.pending--; }
  }

  private async dispatch(channel: "bot" | "personal", req: PeerSendRequest, ctx: PeerContext, requireConfirmation: boolean) {
    const { transport } = this.opts;
    ctx.signal?.throwIfAborted();
    if (channel === "bot") {
      if (requireConfirmation && (!ctx.ownerActorId || !await transport.confirmBot?.({ ...ctx, ...req }))) throw new Error("Bot send requires owner approval");
      ctx.signal?.throwIfAborted();
      if (!transport.sendAsBot) throw new Error("Bot transport unavailable");
      return transport.sendAsBot(req);
    }
    const send = async () => {
      ctx.signal?.throwIfAborted();
      if (!transport.sendAsPersonal) throw new Error("Personal send gate unavailable");
      return transport.sendAsPersonal({ ...ctx, ...req, requireConfirmation });
    };
    const next = (this.personalQueue.get(ctx.sessionId) ?? Promise.resolve()).then(send, send);
    this.personalQueue.set(ctx.sessionId, next);
    try { return await next; }
    finally { if (this.personalQueue.get(ctx.sessionId) === next) this.personalQueue.delete(ctx.sessionId); }
  }
}
