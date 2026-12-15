import { redact } from "./redact.js";
import { randomUUID } from "node:crypto";
import type { FeishuMessenger } from "./feishu-bridge.js";
import { renderFeishuPersonalSendCard, type PersonalSendCardState } from "./feishu-cards.js";
import type { IMCallbackAction } from "./primitives.js";

export interface PersonalTarget { id: string; label?: string }
export interface PersonalSendRequest {
  mentions?: { id: string; name?: string }[];
  targetId: string;
  targetLabel?: string;
  text: string;
  replyTo?: string;
  replyInThread?: boolean;
}
export interface PersonalSendResult { messageId?: string; rootId?: string; threadId?: string }
export interface PersonalTransport {
  resolveTarget?(to: string): Promise<PersonalTarget | null>;
  sendAsMe(request: PersonalSendRequest): Promise<PersonalSendResult>;
}
export interface PersonalDraftRequest extends Pick<PersonalSendRequest, "mentions" | "text" | "replyTo" | "replyInThread"> {
  sessionId: string;
  ownerActorId?: string;
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  to: string;
  requireConfirmation?: boolean;
  signal?: AbortSignal;
}
export interface PersonalSendOutcome extends PersonalSendResult {
  status: "sent" | "failed" | "cancelled" | "superseded";
  targetId?: string;
  allowlisted?: boolean;
  error?: string;
}
type Decision = Extract<IMCallbackAction, { draftId: string }>;
interface Slot {
  ownerActorId?: string;
  cancel(status: "cancelled" | "superseded"): void;
  decide(action: Decision): Promise<void>;
}
export interface PersonalSendGateOptions {
  initialAllowlist?: string[];
  personalTransport: PersonalTransport;
  messenger: FeishuMessenger;
  timeoutMs?: number;
  onError?(error: unknown): void;
}
export class PersonalSendGate {
  private readonly allowed = new Set<string>();
  private readonly resolving = new Map<string, Slot>();
  private readonly pending = new Map<string, Slot>();
  private readonly drafts = new Map<string, Slot>();
  constructor(private readonly options: PersonalSendGateOptions) {
    for (const id of options.initialAllowlist ?? []) this.allowed.add(id);
  }
  isPersonalTargetAllowlisted(id: string) { return this.allowed.has(id); }
  revokePersonalTargetAllowlist(id: string) { return this.allowed.delete(id); }
  listPersonalTargetAllowlist() { return [...this.allowed]; }
  cancelSession(id: string) {
    this.resolving.get(id)?.cancel("cancelled");
    this.pending.get(id)?.cancel("cancelled");
  }
  async handleAction(action: Decision) {
    const slot = this.drafts.get(action.draftId);
    if (!slot || (slot.ownerActorId !== undefined && action.actorId !== slot.ownerActorId)) return false;
    await slot.decide(action);
    return true;
  }
  sendAsMe(input: PersonalDraftRequest): Promise<PersonalSendOutcome> {
    const { messenger, personalTransport } = this.options;
    const { sessionId, signal } = input;
    if (signal?.aborted) return Promise.resolve({ status: "cancelled" });
    this.resolving.get(sessionId)?.cancel("superseded");
    const draftId = randomUUID();
    let resolve!: (outcome: PersonalSendOutcome) => void;
    const result = new Promise<PersonalSendOutcome>(done => { resolve = done; });
    let request: PersonalSendRequest | undefined;
    let cardId: string | undefined;
    let terminal: PersonalSendOutcome | undefined;
    let active = true;
    const release = () => {
      active = false;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      this.drafts.delete(draftId);
      if (this.resolving.get(sessionId) === slot) this.resolving.delete(sessionId);
      if (this.pending.get(sessionId) === slot) this.pending.delete(sessionId);
    };
    const patch = async (outcome: PersonalSendOutcome) => {
      if (!cardId || !request) return;
      const status: PersonalSendCardState["status"] = outcome.status === "sent" && outcome.allowlisted ? "allowlisted_sent" : outcome.status;
      try { await messenger.patchCard(cardId, renderFeishuPersonalSendCard({ ...request, ...outcome, targetId: request.targetId, draftId, status })); }
      catch (error) { this.options.onError?.(error); }
    };
    const finish = async (outcome: PersonalSendOutcome) => {
      terminal = outcome;
      await patch(outcome);
      resolve(outcome);
    };
    const send = async (mode: "once" | "remember" | "allowlisted") => {
      release(); // Claim before awaiting transport so duplicate callbacks cannot replay a send.
      const targetId = request!.targetId;
      try {
        const receipt = await personalTransport.sendAsMe(request!);
        if (mode === "remember") this.allowed.add(targetId);
        await finish({ status: "sent", targetId, allowlisted: mode !== "once", ...receipt });
      } catch (error) { await finish({ status: "failed", targetId, error: String(error) }); }
    };
    const slot: Slot = {
      ownerActorId: input.ownerActorId,
      cancel(status) { release(); void finish({ status, targetId: request?.targetId }); },
      decide: async action => {
        if (action.kind === "personal_send_cancel") { slot.cancel("cancelled"); await result; return; }
        await send(action.kind === "personal_send_allowlist" ? "remember" : "once");
      },
    };
    const abort = () => slot.cancel("cancelled");
    const timer = setTimeout(abort, this.options.timeoutMs ?? 120_000);
    signal?.addEventListener("abort", abort, { once: true });
    this.resolving.set(sessionId, slot);
    const prepare = async () => {
      const target = personalTransport.resolveTarget ? await personalTransport.resolveTarget(input.to) : { id: input.to, label: input.to };
      if (!active) return;
      if (!target?.id) throw new Error("Personal recipient could not be resolved");
      request = { targetId: target.id, targetLabel: target.label, text: redact(input.text), mentions: input.mentions, replyTo: input.replyTo, replyInThread: input.replyInThread };
      if (!input.requireConfirmation && this.allowed.has(target.id)) return send("allowlisted");
      const card = renderFeishuPersonalSendCard({ ...request, draftId, status: "pending" });
      if (input.threadId && !input.replyToMessageId) throw new Error("Thread confirmation requires a replyToMessageId");
      this.pending.get(sessionId)?.cancel("superseded");
      this.resolving.delete(sessionId);
      this.pending.set(sessionId, slot);
      this.drafts.set(draftId, slot);
      cardId = input.replyToMessageId ? await messenger.replyCard(input.replyToMessageId, card, { replyInThread: !!input.threadId }) : await messenger.sendCard(input.chatId, card);
      if (terminal) await patch(terminal); // Delivery may finish after cancellation or a fast callback.
    };
    void prepare().catch(error => {
      if (active) { release(); void finish({ status: "failed", targetId: request?.targetId, error: String(error) }); }
    });
    return result;
  }
}
