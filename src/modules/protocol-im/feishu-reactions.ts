import type { KernelEvent } from "../../core/types.js";

export type FeishuStatusEmoji = "Get" | "OneSecond" | "OnIt";
export type FeishuReceiptEmoji = FeishuStatusEmoji | "OK";

export interface FeishuReactionTransport {
  addReaction(messageId: string, emojiType: string): Promise<string | undefined>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
}

export interface FeishuReactionStateMachineOptions {
  transport: FeishuReactionTransport;
  onError?(error: unknown): void;
  maxTrackedMessages?: number;
}

interface ReactionEntry {
  emoji: FeishuStatusEmoji;
  reactionId?: string;
  uncertain: boolean;
  retired: boolean;
  pendingAdd: boolean;
  pendingDelete: boolean;
}

/**
 * Per-message Feishu reaction state machine matching Avatar's receipt semantics:
 *   - Received / queued -> `Get`
 *   - Queued follow-up waiting on an active turn's inference / tool -> `OneSecond` / `OnIt`
 *   - Absorbed by the agent (turn started / steered) -> `OK` (retiring `Get`/`OneSecond`/`OnIt`;
 *     never flickers again while the turn executes)
 *   - Cancelled or failed before absorption -> withdrawn without adding `OK`
 *
 * Handles async in-flight race conditions safely: if a status reaction is retired before its
 * `addReaction` call resolves, the returned `reactionId` is immediately removed upon arrival.
 */
export class FeishuReactionStateMachine {
  private readonly tracked = new Map<string, ReactionEntry[]>();
  private readonly activeTools = new Map<string, Set<string>>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly maxTracked: number;

  constructor(private readonly options: FeishuReactionStateMachineOptions) {
    this.maxTracked = options.maxTrackedMessages ?? 256;
  }

  received(messageId?: string): void {
    if (!messageId) return;
    const active = this.activeEmoji(messageId);
    if (active) return;
    this.addStatus(messageId, "Get");
  }

  transition(messageId: string | undefined, emoji: FeishuStatusEmoji): void {
    if (!messageId) return;
    const active = this.activeEmoji(messageId);
    if (active === emoji) return;
    this.retireActive(messageId);
    this.addStatus(messageId, emoji);
  }

  blocked(messageId: string | undefined, phase: "inference" | "tool"): void {
    if (!messageId) return;
    this.transition(messageId, phase === "tool" ? "OnIt" : "OneSecond");
  }

  onBlockedKernelEvent(messageId: string | undefined, ev: KernelEvent): void {
    if (!messageId) return;
    if (ev.type === "turn_start") {
      this.activeTools.delete(messageId);
      this.blocked(messageId, "inference");
    } else if (ev.type === "tool_start") {
      let tools = this.activeTools.get(messageId);
      if (!tools) {
        tools = new Set();
        this.activeTools.set(messageId, tools);
      }
      tools.add(ev.callId);
      this.blocked(messageId, "tool");
    } else if (ev.type === "tool_end") {
      const tools = this.activeTools.get(messageId);
      tools?.delete(ev.callId);
      if (!tools || tools.size === 0) {
        this.activeTools.delete(messageId);
        this.blocked(messageId, "inference");
      }
    }
  }

  confirmed(messageId: string | undefined): void {
    if (!messageId) return;
    this.trackPromise(
      this.options.transport
        .addReaction(messageId, "OK")
        .then(() => undefined, (err) => this.options.onError?.(err)),
    );
    this.activeTools.delete(messageId);
    this.retireActive(messageId);
  }

  complete(messageId: string | undefined, outcome: "done" | "aborted" | "failed"): void {
    if (!messageId) return;
    if (outcome === "done") {
      this.confirmed(messageId);
    } else {
      this.retireActive(messageId);
    }
    this.activeTools.delete(messageId);
  }

  withdraw(messageId?: string): void {
    if (!messageId) return;
    this.activeTools.delete(messageId);
    this.retireActive(messageId);
  }

  async flush(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  private activeEmoji(messageId: string): FeishuStatusEmoji | undefined {
    const list = this.tracked.get(messageId);
    if (!list) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      if (!list[i]!.retired) return list[i]!.emoji;
    }
    return undefined;
  }

  private addStatus(messageId: string, emoji: FeishuStatusEmoji): void {
    let list = this.tracked.get(messageId);
    if (!list) {
      this.evictIfNeeded();
      list = [];
      this.tracked.set(messageId, list);
    }
    const entry: ReactionEntry = {
      emoji,
      uncertain: false,
      retired: false,
      pendingAdd: true,
      pendingDelete: false,
    };
    list.push(entry);

    this.trackPromise(
      this.options.transport.addReaction(messageId, emoji).then(
        (reactionId) => {
          entry.pendingAdd = false;
          if (typeof reactionId === "string" && reactionId) {
            entry.reactionId = reactionId;
            if (entry.retired) {
              this.removeEntry(messageId, entry);
            }
          } else {
            entry.uncertain = true;
            if (entry.retired) {
              this.cleanupUncertain(messageId, entry);
            }
          }
        },
        (err) => {
          entry.pendingAdd = false;
          entry.uncertain = true;
          this.options.onError?.(err);
          if (entry.retired) {
            this.cleanupUncertain(messageId, entry);
          }
        },
      ),
    );
  }

  private retireActive(messageId: string): void {
    const list = this.tracked.get(messageId);
    if (!list) return;
    for (const entry of [...list]) {
      if (entry.retired) continue;
      entry.retired = true;
      if (!entry.pendingAdd) {
        if (entry.reactionId) this.removeEntry(messageId, entry);
        else if (entry.uncertain) this.cleanupUncertain(messageId, entry);
        else this.dropEntry(messageId, entry);
      }
    }
  }

  private cleanupUncertain(messageId: string, entry: ReactionEntry): void {
    if (entry.pendingDelete) return;
    const list = this.tracked.get(messageId) ?? [];
    const stillActive = list.some(other => other !== entry && !other.retired && other.emoji === entry.emoji);
    if (stillActive) {
      this.dropEntry(messageId, entry);
      return;
    }
    entry.pendingDelete = true;
    this.trackPromise(
      this.options.transport.removeReaction(messageId, `emoji:${entry.emoji}`).then(
        () => {
          entry.pendingDelete = false;
          this.dropEntry(messageId, entry);
        },
        (err) => {
          entry.pendingDelete = false;
          this.dropEntry(messageId, entry);
          this.options.onError?.(err);
        },
      ),
    );
  }

  private removeEntry(messageId: string, entry: ReactionEntry): void {
    if (entry.pendingDelete || !entry.reactionId) return;
    entry.pendingDelete = true;
    const reactionId = entry.reactionId;
    this.trackPromise(
      this.options.transport.removeReaction(messageId, reactionId).then(
        () => {
          entry.pendingDelete = false;
          this.dropEntry(messageId, entry);
        },
        (err) => {
          entry.pendingDelete = false;
          this.dropEntry(messageId, entry);
          this.options.onError?.(err);
        },
      ),
    );
  }

  private dropEntry(messageId: string, entry: ReactionEntry): void {
    const list = this.tracked.get(messageId);
    if (!list) return;
    const idx = list.indexOf(entry);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) this.tracked.delete(messageId);
  }

  private evictIfNeeded(): void {
    while (this.tracked.size >= this.maxTracked) {
      const oldest = this.tracked.keys().next().value;
      if (oldest === undefined) break;
      this.tracked.delete(oldest);
      this.activeTools.delete(oldest);
    }
  }

  private trackPromise(p: Promise<void>): void {
    this.inflight.add(p);
    void p.finally(() => {
      this.inflight.delete(p);
    });
  }
}
