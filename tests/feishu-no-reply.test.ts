import { describe, expect, it, vi } from "vitest";
import type { KernelEvent } from "../src/core/types.js";
import {
  ApprovalGate,
  FEISHU_NO_REPLY_TOKEN,
  FeishuSessionBridge,
  createFeishuChatProfileModule,
  isFeishuNoReply,
  type FeishuCard,
  type FeishuCotEvent,
  type FeishuMessage,
  type FeishuSessionHost,
} from "../src/modules/protocol-im/index.js";

function makeBridge(runImpl: () => Promise<{ text: string; stopReason: "completed" | "max_turns" | "cancelled" }>, opts?: { nativeCot?: boolean }) {
  const sentCards: FeishuCard[] = [];
  const cotCompleted: Array<{ reason: "done" | "error" }> = [];
  const cotEvents: FeishuCotEvent[] = [];
  const reactions: string[] = [];
  const onError = vi.fn();

  const messenger = {
    sendCard: vi.fn(async (_chatId: string, card: FeishuCard) => {
      sentCards.push(card);
      return `om_card_${sentCards.length}`;
    }),
    replyCard: vi.fn(async (_messageId: string, card: FeishuCard) => {
      sentCards.push(card);
      return `om_card_${sentCards.length}`;
    }),
    patchCard: vi.fn(async () => {}),
    addReaction: vi.fn(async (_mid: string, emoji: string) => {
      reactions.push(`+${emoji}`);
      return `rx_${reactions.length}`;
    }),
    removeReaction: vi.fn(async (_mid: string, id: string) => {
      reactions.push(`-${id}`);
    }),
    ...(opts?.nativeCot
      ? {
          createCot: vi.fn(async () => ({ cotId: "cot_1", messageId: "om_cot_1" })),
          appendCot: vi.fn(async (_cotId: string, _mid: string, events: FeishuCotEvent[]) => {
            cotEvents.push(...events);
          }),
          completeCot: vi.fn(async (_cotId: string, _mid: string, reason: "done" | "error") => {
            cotCompleted.push({ reason });
          }),
        }
      : {}),
  };

  const listeners = new Set<(ev: KernelEvent) => void>();
  const host: FeishuSessionHost = {
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    async run() {
      return runImpl();
    },
    abort() {},
  };

  const bridge = new FeishuSessionBridge({
    gate: new ApprovalGate(),
    messenger,
    replyInThread: true,
    nativeCot: opts?.nativeCot ?? false,
    onError,
    createSession: () => host,
  });

  const sendMessage = (id: string, text: string) =>
    bridge.handleMessage({
      messageId: id,
      chatId: "oc_test",
      chatType: "p2p",
      senderId: "ou_user",
      senderType: "user",
      messageType: "text",
      text,
      mentioned: true,
    } satisfies FeishuMessage);

  return { bridge, sendMessage, sentCards, cotCompleted, cotEvents, reactions, onError, messenger };
}

describe("Feishu NO_REPLY silent suppression", () => {
  it("matches only the exact trimmed sentinel", () => {
    expect(FEISHU_NO_REPLY_TOKEN).toBe("NO_REPLY");
    expect(isFeishuNoReply("NO_REPLY")).toBe(true);
    expect(isFeishuNoReply("  NO_REPLY\n")).toBe(true);
    expect(isFeishuNoReply("`NO_REPLY`")).toBe(false);
    expect(isFeishuNoReply("Use NO_REPLY when quiet.")).toBe(false);
    expect(isFeishuNoReply("no_reply")).toBe(false);
    expect(isFeishuNoReply("")).toBe(false);
  });

  it("suppresses outbound card delivery on exact NO_REPLY while settling reactions and CoT", async () => {
    const ctx = makeBridge(async () => ({ text: "  NO_REPLY \n", stopReason: "completed" }), { nativeCot: true });
    await ctx.sendMessage("om_1", "daily retro ping");
    await ctx.bridge.waitForBackgroundTasks();

    expect(ctx.sentCards).toHaveLength(0);
    expect(ctx.messenger.sendCard).not.toHaveBeenCalled();
    expect(ctx.messenger.replyCard).not.toHaveBeenCalled();
    expect(ctx.cotCompleted).toEqual([{ reason: "done" }]);
    expect(ctx.reactions.some((r) => r === "+OK")).toBe(true);
    expect(ctx.onError).not.toHaveBeenCalled();
    ctx.bridge.stop();
  });

  it("still delivers cards when NO_REPLY appears in prose, wrapped, cancelled, max_turns, or errors", async () => {
    for (const [label, fn] of [
      ["prose", async () => ({ text: "Reply with NO_REPLY to stay silent.", stopReason: "completed" as const })],
      ["backtick", async () => ({ text: "`NO_REPLY`", stopReason: "completed" as const })],
      ["cancelled", async () => ({ text: "NO_REPLY", stopReason: "cancelled" as const })],
      ["max_turns", async () => ({ text: "NO_REPLY", stopReason: "max_turns" as const })],
      ["error", async () => { throw new Error("NO_REPLY"); }],
    ] as const) {
      const ctx = makeBridge(fn);
      await ctx.sendMessage(`om_${label}`, "check");
        await ctx.bridge.waitForBackgroundTasks();
      expect(ctx.sentCards.length, `${label} should still send a card`).toBe(1);
      ctx.bridge.stop();
    }
  });

  it("documents NO_REPLY in the Feishu card format hint only when enabled", () => {
    const on = createFeishuChatProfileModule({ cardFormatHint: true }).promptFragment?.() ?? "";
    const off = createFeishuChatProfileModule({ cardFormatHint: false }).promptFragment?.() ?? "";
    expect(on).toContain("`NO_REPLY`");
    expect(off).not.toContain("NO_REPLY");
  });
});
