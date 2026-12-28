import { currentText, envelope } from "./feishu-input.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { KernelEvent, UserPromptInput } from "../src/core/types.js";
import {
  ApprovalGate,
  ChatBindingStore,
  FeishuNativeCotSession,
  FeishuOpenApiClient,
  FeishuReactionStateMachine,
  FeishuSessionBridge,
  LarkCliEventSource,
  LarkCliMessenger,
  createFeishuChatProfileModule,
  extractFeishuEventImages,
  extractFeishuEventText,
  isFeishuAddressedElsewhere,
  renderFeishuFinalCard,
  resolveFeishuChatProfilePath,
  resolveFeishuCardMentions,
  sanitizeDisplayTitle,
  type FeishuCard,
  type FeishuCotEvent,
  type FeishuMessage,
  type FeishuSessionHost,
} from "../src/modules/protocol-im/index.js";
import { parsePeerMessage } from "../src/modules/protocol-im/peer-message.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("FeishuReactionStateMachine", () => {
  it("transitions queued messages Get -> OneSecond -> OnIt -> OneSecond -> OK when blocked, retiring previous status reactions", async () => {
    let seq = 0;
    const ops: string[] = [];
    const sm = new FeishuReactionStateMachine({
      transport: {
        async addReaction(mid, emoji) {
          const id = `rx_${++seq}`;
          ops.push(`+${mid}:${emoji}=${id}`);
          return id;
        },
        async removeReaction(mid, reactionId) {
          ops.push(`-${mid}:${reactionId}`);
        },
      },
    });

    sm.received("om_1");
    await sm.flush();
    sm.onBlockedKernelEvent("om_1", { type: "turn_start", sessionId: "s", turn: 1, providerId: "p", model: "m" });
    await sm.flush();
    sm.onBlockedKernelEvent("om_1", { type: "tool_start", sessionId: "s", turn: 1, callId: "c1", command: "ls" });
    await sm.flush();
    sm.onBlockedKernelEvent("om_1", {
      type: "tool_end",
      sessionId: "s",
      turn: 1,
      callId: "c1",
      result: { output: "ok", exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 1, backend: "local" },
    });
    await sm.flush();
    sm.confirmed("om_1");
    await sm.flush();

    expect(ops).toEqual([
      "+om_1:Get=rx_1",
      "-om_1:rx_1",
      "+om_1:OneSecond=rx_2",
      "-om_1:rx_2",
      "+om_1:OnIt=rx_3",
      "-om_1:rx_3",
      "+om_1:OneSecond=rx_4",
      "+om_1:OK=rx_5",
      "-om_1:rx_4",
    ]);
  });

  it("removes retired reactions that resolve after transition or completion (in-flight race)", async () => {
    const getDeferred = deferred<string>();
    const oneSecDeferred = deferred<string>();
    const okDeferred = deferred<string>();
    const removed: Array<[string, string]> = [];

    const sm = new FeishuReactionStateMachine({
      transport: {
        addReaction(_mid, emoji) {
          if (emoji === "Get") return getDeferred.promise;
          if (emoji === "OneSecond") return oneSecDeferred.promise;
          return okDeferred.promise;
        },
        async removeReaction(mid, reactionId) {
          removed.push([mid, reactionId]);
        },
      },
    });

    sm.received("om_race");
    sm.transition("om_race", "OneSecond");
    sm.complete("om_race", "done");

    getDeferred.resolve("rx_late_get");
    oneSecDeferred.resolve("rx_late_1s");
    okDeferred.resolve("rx_ok");
    await sm.flush();

    expect(removed).toEqual([
      ["om_race", "rx_late_get"],
      ["om_race", "rx_late_1s"],
    ]);
  });

  it("cleans up uncertain reactions by emoji selector when addReaction rejects before retirement", async () => {
    const errors: unknown[] = [];
    const removed: Array<[string, string]> = [];
    const sm = new FeishuReactionStateMachine({
      transport: {
        async addReaction(_mid, emoji) {
          if (emoji === "Get") throw new Error("network timeout");
          return "rx_2";
        },
        async removeReaction(mid, reactionId) {
          removed.push([mid, reactionId]);
        },
      },
      onError: e => errors.push(e),
    });

    sm.received("om_uncertain");
    await sm.flush();
    sm.complete("om_uncertain", "aborted");
    await sm.flush();

    expect(errors).toHaveLength(1);
    expect(removed).toEqual([["om_uncertain", "emoji:Get"]]);
  });
});

describe("FeishuNativeCotSession", () => {
  it("streams RUN_STARTED, reasoning/narration text, tool calls/results, and RUN_FINISHED without duplicating final answer", async () => {
    const appended: FeishuCotEvent[][] = [];
    const completed: Array<{ cotId: string; messageId: string; reason: string }> = [];
    let tick = 1000;

    const cot = new FeishuNativeCotSession({
      transport: {
        async createCot() {
          return { messageId: "om_cot", cotId: "cot_1" };
        },
        async appendCot(_cotId, _messageId, events) {
          appended.push(events);
        },
        async completeCot(cotId, messageId, reason) {
          completed.push({ cotId, messageId, reason });
        },
      },
      chatId: "oc_chat",
      threadId: "omt_1",
      runId: "run_1",
      now: () => (tick += 10),
    });

    expect(await cot.start()).toEqual({ messageId: "om_cot", cotId: "cot_1" });
    cot.onKernelEvent({ type: "reasoning_delta", sessionId: "s", turn: 1, delta: "Checking repository token=" });
    cot.onKernelEvent({ type: "reasoning_delta", sessionId: "s", turn: 1, delta: "fixture-reasoning" });
    cot.onKernelEvent({ type: "text_delta", sessionId: "s", turn: 1, delta: "Let me run git status." });
    cot.onKernelEvent({ type: "tool_start", sessionId: "s", turn: 1, callId: "call_1", command: "TOKEN=fixture-command cd /home/fixture-user && git status -sb" });
    cot.onKernelEvent({
      type: "tool_end",
      sessionId: "s",
      turn: 1,
      callId: "call_1",
      result: { output: "fatal: not a git repo password=fixture-password", exitCode: 128, timedOut: false, aborted: false, truncated: false, durationMs: 5, backend: "local" },
    });
    // Final turn text should NOT be emitted into CoT
    cot.onKernelEvent({ type: "text_delta", sessionId: "s", turn: 2, delta: "Final answer text" });
    cot.onKernelEvent({
      type: "turn_end",
      sessionId: "s",
      turn: 2,
      stopReason: "stop",
      text: "Final answer text",
      usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
      providerId: "p",
      model: "m",
    });

    await cot.finish("done");

    const allEvents = appended.flat();
    expect(allEvents.map(e => e.event_type)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "TOOL_CALL_START",
      "TOOL_CALL_ARGS",
      "TOOL_CALL_END",
      "TOOL_CALL_RESULT",
      "RUN_FINISHED",
    ]);

    const toolResult = JSON.parse(allEvents.find(e => e.event_type === "TOOL_CALL_RESULT")!.content);
    expect(toolResult.toolCallId).toBe("tool-1");
    expect(toolResult.content).toBe("[error]\nfatal: not a git repo password=[redacted]");
    expect(JSON.stringify(allEvents)).not.toMatch(/fixture-(reasoning|command|password|user)/);

    expect(allEvents.some(e => e.content.includes("Final answer text"))).toBe(false);
    expect(completed).toEqual([{ cotId: "cot_1", messageId: "om_cot", reason: "done" }]);
  });

  it("emits paired TOOL_CALL_RESULT for empty-output tool calls", async () => {
    const appended: FeishuCotEvent[][] = [];
    const cot = new FeishuNativeCotSession({
      transport: {
        async createCot() { return { messageId: "om_cot", cotId: "cot_empty" }; },
        async appendCot(_c, _m, events) { appended.push(events); },
        async completeCot() {},
      },
      chatId: "oc_chat",
      threadId: "omt_1",
      runId: "run_2",
    });

    await cot.start();
    cot.onKernelEvent({ type: "tool_start", sessionId: "s", turn: 1, callId: "c_ok", command: "true" });
    cot.onKernelEvent({
      type: "tool_end",
      sessionId: "s",
      turn: 1,
      callId: "c_ok",
      result: { output: "", exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 1, backend: "local" },
    });
    cot.onKernelEvent({ type: "tool_start", sessionId: "s", turn: 1, callId: "c_err", command: "false" });
    cot.onKernelEvent({
      type: "tool_end",
      sessionId: "s",
      turn: 1,
      callId: "c_err",
      result: { output: "   ", exitCode: 1, timedOut: false, aborted: false, truncated: false, durationMs: 1, backend: "local" },
    });
    await cot.finish("done");

    const results = appended.flat().filter(e => e.event_type === "TOOL_CALL_RESULT").map(e => JSON.parse(e.content));
    expect(results).toEqual([
      { messageId: "tool-res-tool-1", toolCallId: "tool-1", content: "(ok)", role: "tool" },
      { messageId: "tool-res-tool-2", toolCallId: "tool-2", content: "[error]", role: "tool" },
    ]);
  });
});

describe("FeishuSessionBridge reactions & native CoT integration", () => {
  it("runs native CoT + reaction lifecycle end-to-end and sends final card separately", async () => {
    const reactions: string[] = [];
    const cotAppends: FeishuCotEvent[][] = [];
    const sentCards: FeishuCard[] = [];
    let rxSeq = 0;

    const messenger = {
      sendCard: vi.fn(async (_chat: string, card: FeishuCard) => { sentCards.push(card); return "om_final"; }),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async () => "om_reply"),
      addReaction: vi.fn(async (mid: string, emoji: string) => { const id = `rx_${++rxSeq}`; reactions.push(`+${mid}:${emoji}`); return id; }),
      removeReaction: vi.fn(async (mid: string, rxId: string) => { reactions.push(`-${mid}:${rxId}`); }),
      createCot: vi.fn(async () => ({ messageId: "om_cot", cotId: "cot_1" })),
      appendCot: vi.fn(async (_cotId: string, _mid: string, events: FeishuCotEvent[]) => { cotAppends.push(events); }),
      completeCot: vi.fn(async () => {}),
    };

    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      createSession(): FeishuSessionHost {
        let listener: ((ev: KernelEvent) => void) | undefined;
        return {
          subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
          abort() {},
          async run() {
            listener?.({ type: "turn_start", sessionId: "s", turn: 1, providerId: "p", model: "m" });
            listener?.({ type: "tool_start", sessionId: "s", turn: 1, callId: "c1", command: "echo hi" });
            listener?.({
              type: "tool_end",
              sessionId: "s",
              turn: 1,
              callId: "c1",
              result: { output: "hi", exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 2, backend: "local" },
            });
            return { text: "All done", stopReason: "completed" };
          },
        };
      },
    });

    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_user_1", senderId: "ou_1", text: "run check" });

    expect(messenger.createCot).toHaveBeenCalledWith("oc_1", { originMessageId: undefined, replyInThread: false });
    expect(messenger.completeCot).toHaveBeenCalledWith("cot_1", "om_cot", "done");
    expect(messenger.patchCard).not.toHaveBeenCalled();
    expect(sentCards).toHaveLength(1);
    expect(JSON.stringify(sentCards[0])).toContain("All done");
    expect(cotAppends.flat().map(e => e.event_type)).toContain("TOOL_CALL_START");
    expect(cotAppends.flat().map(e => e.event_type)).toContain("RUN_FINISHED");

    expect(reactions).toContain("+om_user_1:Get");
    expect(reactions).toContain("+om_user_1:OK");
    // Active turn message must NOT flicker OneSecond / OnIt on inference/tool events
    expect(reactions).not.toContain("+om_user_1:OneSecond");
    expect(reactions).not.toContain("+om_user_1:OnIt");
    expect(reactions.filter(r => r.startsWith("-om_user_1:"))).toHaveLength(1);
  });

  it("shows OneSecond / OnIt only on queued follow-up messages waiting behind an active turn", async () => {
    const firstTurn = deferred<void>();
    const reactions: string[] = [];
    let rxSeq = 0;
    let listener: ((ev: KernelEvent) => void) | undefined;

    const messenger = {
      sendCard: vi.fn(async () => "om_card"),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async () => "om_reply"),
      addReaction: vi.fn(async (mid: string, emoji: string) => { const id = `rx_${++rxSeq}`; reactions.push(`+${mid}:${emoji}`); return id; }),
      removeReaction: vi.fn(async (mid: string, rxId: string) => { reactions.push(`-${mid}:${rxId}`); }),
    };

    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      createSession(): FeishuSessionHost {
        let calls = 0;
        return {
          subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
          abort() {},
          async run(text) {
            calls += 1;
            if (calls === 1) {
              listener?.({ type: "tool_start", sessionId: "s", turn: 1, callId: "c1", command: "sleep 1" });
              listener?.({ type: "tool_start", sessionId: "s", turn: 1, callId: "c2", command: "sleep 2" });
              await firstTurn.promise;
              listener?.({
                type: "tool_end",
                sessionId: "s",
                turn: 1,
                callId: "c1",
                result: { output: "ok", exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 1, backend: "local" },
              });
              // c2 is still running, so queued follow-up must still NOT have transitioned to OneSecond yet
              expect(reactions).not.toContain("+om_queued:OneSecond");
              listener?.({
                type: "tool_end",
                sessionId: "s",
                turn: 1,
                callId: "c2",
                result: { output: "ok", exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 1, backend: "local" },
              });
            }
            return { text, stopReason: "completed" };
          },
        };
      },
    });

    const p1 = bridge.handleMessage({ chatId: "oc_1", messageId: "om_active", text: "first" });
    await Promise.resolve();
    await Promise.resolve();
    const p2 = bridge.handleMessage({ chatId: "oc_1", messageId: "om_queued", text: "follow-up" });
    await Promise.resolve();
    firstTurn.resolve();
    await Promise.all([p1, p2]);

    expect(reactions).toContain("+om_active:Get");
    expect(reactions).toContain("+om_active:OK");
    expect(reactions).not.toContain("+om_active:OnIt");
    // Busy-queued message goes straight to OnIt without a redundant same-tick Get
    expect(reactions).not.toContain("+om_queued:Get");
    expect(reactions).toContain("+om_queued:OnIt");
    expect(reactions).toContain("+om_queued:OneSecond");
    expect(reactions).toContain("+om_queued:OK");
  });

  it("steers directly with OK (no redundant Get) and never applies queued reactions to s.anchor for messageId-less reply_option", async () => {
    const firstTurn = deferred<void>();
    const reactions: string[] = [];
    let rxSeq = 0;
    let listener: ((ev: KernelEvent) => void) | undefined;
    let sessionId = "";
    const steered: string[] = [];

    const messenger = {
      sendCard: vi.fn(async () => "om_card"),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async () => "om_reply"),
      addReaction: vi.fn(async (mid: string, emoji: string) => { const id = `rx_${++rxSeq}`; reactions.push(`+${mid}:${emoji}`); return id; }),
      removeReaction: vi.fn(async (mid: string, rxId: string) => { reactions.push(`-${mid}:${rxId}`); }),
    };

    // 1. Steer path: no Get, directly OK
    const steerTurn = deferred<void>();
    const steerBridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      createSession(): FeishuSessionHost {
        return {
          subscribe: () => () => {},
          abort() {},
          steer(text) { steered.push(text); },
          async run() {
            await steerTurn.promise;
            return { text: "done", stopReason: "completed" };
          },
        };
      },
    });
    const sp1 = steerBridge.handleMessage({ chatId: "oc_steer", messageId: "om_s1", text: "work" });
    await Promise.resolve();
    await Promise.resolve();
    await steerBridge.handleMessage({ chatId: "oc_steer", messageId: "om_s2", text: "steer msg" });
    steerTurn.resolve();
    await sp1;
    expect(steered.map(currentText)).toEqual(["steer msg"]);
    expect(reactions).not.toContain("+om_s2:Get");
    expect(reactions).toContain("+om_s2:OK");

    // 2. Queued reply_option (no messageId) while busy must not react/withdraw on om_active
    let optTurn = 0;
    const bridge = new FeishuSessionBridge({
      messenger: {
        ...messenger,
        sendCard: vi.fn(async () => "om_opt_card"),
        replyCard: vi.fn(async () => "om_opt_card"),
      },
      gate: new ApprovalGate(),
      createSession(id): FeishuSessionHost {
        sessionId = id;
        return {
          subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
          abort() { firstTurn.resolve(); },
          async run() {
            if (++optTurn === 1) return { text: "**Pick**\nOptions: Option A", stopReason: "completed" };
            listener?.({ type: "tool_start", sessionId: id, turn: 1, callId: "c1", command: "sleep 1" });
            await firstTurn.promise;
            return { text: "", stopReason: "cancelled" };
          },
        };
      },
    });

    await bridge.handleMessage({ chatId: "oc_opt", messageId: "om_init", senderId: "ou_1", text: "init" });
    reactions.length = 0;
    const p1 = bridge.handleMessage({ chatId: "oc_opt", messageId: "om_active", senderId: "ou_1", text: "first" });
    await Promise.resolve();
    await Promise.resolve();
    await bridge.handleCardCallback({
      open_message_id: "om_opt_card",
      action: { value: { kind: "reply_option", sessionId, label: "Option A" } },
      operator: { open_id: "ou_1" },
    });
    listener?.({
      type: "tool_end",
      sessionId,
      turn: 1,
      callId: "c1",
      result: { output: "ok", exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 1, backend: "local" },
    });
    await bridge.handleMessage({ chatId: "oc_opt", messageId: "om_stop", senderId: "ou_1", senderType: "user", text: "/stop" });
    await p1;

    expect(reactions).toContain("+om_active:Get");
    expect(reactions).toContain("+om_active:OK");
    expect(reactions).not.toContain("+om_active:OnIt");
    expect(reactions).not.toContain("+om_active:OneSecond");
  });

  it("switches native CoT across threads, respects host policy and persists wired preferences", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-cot-"));
    try {
      const filePath = path.join(dir, "chats.json");
      const store = new ChatBindingStore({ filePath });
      store.set({ chatId: "group", wired: true, cwd: "/repo", profile: "dev", model: "old",
        collaborators: ["peer"], requireMention: true, sandboxMode: "off" });
      const messenger = {
        sendCard: vi.fn(async () => "sent"), replyCard: vi.fn(async () => "reply"),
        patchCard: vi.fn(async () => {}),
        createCot: vi.fn(async () => ({ messageId: "progress", cotId: "cot" })),
        appendCot: vi.fn(async () => {}), completeCot: vi.fn(async () => {}),
      };
      const start = (nativeCot = true) => new FeishuSessionBridge({
        gate: new ApprovalGate(), messenger, nativeCot, locale: "en",
        wiring: { store: new ChatBindingStore({ filePath }), ownerIds: [] },
        createSession: () => {
          let emit: ((ev: KernelEvent) => void) | undefined;
          return {
            subscribe(fn) { emit = fn; return () => { emit = undefined; }; },
            abort() {},
            async run() {
              emit?.({ type: "reasoning_delta", sessionId: "s", turn: 1, delta: "thinking" });
              return { text: "Done", stopReason: "completed" };
            },
          };
        },
      });
      let bridge = start();
      const send = (chatId: string, text: string, messageId: string) => bridge.handleMessage({
        chatId, senderType: "user", chatType: chatId === "group" ? "group" : "p2p", senderId: "peer", mentioned: true,
        text, messageId, threadId: `thread-${messageId}`,
      });
      expect(await send("group", "/cot off", "a")).toMatchObject({ status: "command", command: "/cot" });
      expect(new ChatBindingStore({ filePath }).get("group")).toMatchObject({ nativeCot: false, model: "old" });
      bridge = start();
      await send("group", "/cot", "b");
      expect(JSON.stringify(messenger.replyCard.mock.calls.at(-1))).toContain("**off**");
      messenger.replyCard.mockClear();
      await send("group", "hello", "c");
      expect(messenger.replyCard).toHaveBeenCalledOnce();
      expect(JSON.stringify(messenger.replyCard.mock.calls.at(-1))).toContain("Done");
      expect(messenger.patchCard).not.toHaveBeenCalled();
      expect(messenger.createCot).not.toHaveBeenCalled();
      await send("dm", "hello", "d");
      await send("dm", "/cot off", "e");
      await send("dm", "hello", "f");
      expect(messenger.createCot).toHaveBeenCalledTimes(1);
      await send("group", "/cot on", "g");
      await send("group", "hello", "h");
      expect(messenger.createCot).toHaveBeenCalledTimes(2);
      bridge = start(false);
      await send("group", "/cot on", "i");
      expect(JSON.stringify(messenger.replyCard.mock.calls.at(-1))).toContain("disabled");
      messenger.replyCard.mockClear();
      await send("group", "hello", "j");
      expect(messenger.replyCard).toHaveBeenCalledOnce();
      expect(JSON.stringify(messenger.replyCard.mock.calls)).toContain("onlyloops_final");
      expect(messenger.patchCard).not.toHaveBeenCalled();
      expect(messenger.createCot).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sends only the final card when createCot fails", async () => {
    const errors: unknown[] = [];
    const messenger = {
      sendCard: vi.fn(async () => "om_final"),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async () => "om_reply"),
      addReaction: vi.fn(async () => "rx_1"),
      removeReaction: vi.fn(async () => {}),
      createCot: vi.fn(async () => { throw new Error("permission denied"); }),
      appendCot: vi.fn(async () => {}),
      completeCot: vi.fn(async () => {}),
    };

    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      onError: e => errors.push(e),
      createSession(): FeishuSessionHost {
        let emit: ((ev: KernelEvent) => void) | undefined;
        return {
          subscribe(fn) { emit = fn; return () => { emit = undefined; }; },
          abort() {},
          async run() {
            emit?.({ type: "tool_start", sessionId: "s", turn: 1, callId: "c1", command: "echo hi" });
            return { text: "Fallback ok", stopReason: "completed" };
          },
        };
      },
    });

    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_u2", text: "hi" });

    expect(errors).toHaveLength(1);
    expect(messenger.sendCard).toHaveBeenCalledTimes(1);
    expect(messenger.patchCard).not.toHaveBeenCalled();
    expect(JSON.stringify(messenger.sendCard.mock.calls[0])).toContain("Fallback ok");
    expect(messenger.addReaction).toHaveBeenCalledWith("om_u2", "OK");
  });

  it("withdraws queued Get reactions without adding OK on /stop", async () => {
    const firstTurn = deferred<void>();
    const removed: Array<[string, string]> = [];
    let rxSeq = 0;

    const messenger = {
      sendCard: vi.fn(async () => "om_card"),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async () => "om_reply"),
      addReaction: vi.fn(async () => `rx_${++rxSeq}`),
      removeReaction: vi.fn(async (mid: string, id: string) => { removed.push([mid, id]); }),
    };

    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      createSession(): FeishuSessionHost {
        return {
          subscribe: () => () => {},
          abort() { firstTurn.resolve(); },
          async run() {
            await firstTurn.promise;
            return { text: "", stopReason: "cancelled" };
          },
        };
      },
    });

    const p1 = bridge.handleMessage({ chatId: "oc_1", messageId: "om_1", text: "first" });
    const p2 = bridge.handleMessage({ chatId: "oc_1", messageId: "om_2", text: "queued" });
    await Promise.resolve();
    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_stop", senderType: "user", text: "/stop" });
    await Promise.all([p1, p2]);

    expect(messenger.addReaction).toHaveBeenCalledWith("om_1", "OK");
    expect(messenger.addReaction).not.toHaveBeenCalledWith("om_2", "OK");
    expect(removed.map(([m]) => m)).toContain("om_2");
  });

  it("withdraws Get reaction when final delivery fails", async () => {
    const removed: Array<[string, string]> = [];
    const messenger = {
      sendCard: vi.fn(async () => { throw new Error("sendCard failed"); }),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async () => "om_reply"),
      addReaction: vi.fn(async () => "rx_stuck"),
      removeReaction: vi.fn(async (mid: string, id: string) => { removed.push([mid, id]); }),
    };

    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      createSession(): FeishuSessionHost {
        return {
          subscribe: () => () => {},
          abort() {},
          async run() { return { text: "never", stopReason: "completed" }; },
        };
      },
    });

    await expect(bridge.handleMessage({ chatId: "oc_1", messageId: "om_fail", text: "hi" })).rejects.toThrow("sendCard failed");
    expect(messenger.addReaction).toHaveBeenCalledWith("om_fail", "Get");
    expect(removed).toEqual([["om_fail", "rx_stuck"]]);
  });

  it("still sends the terminal card when native CoT completion fails", async () => {
    const messenger = {
      sendCard: vi.fn(async () => "om_terminal"),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async () => "reply"),
      createCot: vi.fn(async () => ({ messageId: "om_cot", cotId: "cot_1" })),
      appendCot: vi.fn(async () => {}),
      completeCot: vi.fn(async () => { throw new Error("complete Cot failed"); }),
    };
    const errors: unknown[] = [];
    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      onError: error => errors.push(error),
      createSession(): FeishuSessionHost {
        let emit: ((ev: KernelEvent) => void) | undefined;
        return {
          subscribe(fn) { emit = fn; return () => { emit = undefined; }; },
          abort() {},
          async run() {
            emit?.({ type: "reasoning_delta", sessionId: "s", turn: 1, delta: "finishing" });
            return { text: "answer", stopReason: "completed" };
          },
        };
      },
    });

    await bridge.handleMessage({ chatId: "oc_cot_failure", messageId: "om_input", text: "finish" });

    expect(messenger.completeCot).toHaveBeenCalledWith("cot_1", "om_cot", "done");
    expect(messenger.sendCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(messenger.sendCard.mock.calls[0]?.[1])).toContain("answer");
    expect(errors).toHaveLength(1);
  });

  it("falls back to a failed notice card with API code instead of a blank green card", async () => {
    const auditError = Object.assign(new Error("final card failed"), { code: 230028 });
    const messenger = {
      sendCard: vi.fn()
        .mockRejectedValueOnce(auditError)
        .mockResolvedValueOnce("om_fallback"),
      replyCard: vi.fn(async () => "reply"),
      patchCard: vi.fn(async () => {}),
    };
    const errors: unknown[] = [];
    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      onError: error => errors.push(error),
      createSession(): FeishuSessionHost {
        return { subscribe: () => () => {}, abort() {}, async run() { return { text: "long answer", stopReason: "completed" }; } };
      },
    });

    await expect(bridge.handleMessage({ chatId: "oc_fallback", messageId: "om_input", text: "finish alice@example.com." }))
      .rejects.toThrow("final card failed");

    expect(errors).toHaveLength(1);
    expect(messenger.sendCard).toHaveBeenCalledTimes(2);
    const fallback = JSON.stringify(messenger.sendCard.mock.calls[1]?.[1] as FeishuCard);
    expect(fallback).toContain("onlyloops_final");
    expect(fallback).toContain("failed");
    expect(fallback).toContain("Task completed, but the full answer could not be delivered (code 230028).");
    expect(fallback).not.toContain("alice@example.com");
    expect(fallback).not.toContain("long answer");
  });

  it("delivers redacted plain text before resorting to a failed fallback card", async () => {
    const auditError = Object.assign(new Error("audit rejected"), { code: 230028 });
    const replyText = vi.fn(async () => ({ messageId: "om_text_fallback" }));
    const messenger = {
      sendCard: vi.fn().mockRejectedValueOnce(auditError),
      replyCard: vi.fn().mockRejectedValueOnce(auditError),
      replyText,
      patchCard: vi.fn(async () => {}),
    };
    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      replyInThread: true,
      createSession(): FeishuSessionHost {
        return { subscribe: () => () => {}, abort() {}, async run() { return { text: "Result for alice@example.com", stopReason: "completed" }; } };
      },
    });

    await expect(bridge.handleMessage({ chatId: "oc_text_fb", messageId: "om_in", threadId: "omt_1", text: "report" }))
      .rejects.toThrow("audit rejected");

    expect(replyText).toHaveBeenCalledTimes(1);
    expect(replyText).toHaveBeenCalledWith("om_in", "Result for [redacted]", { replyInThread: true });
    expect(messenger.replyCard).toHaveBeenCalledTimes(1);
  });

  it("falls back to a failed card when both card and plain-text delivery fail", async () => {
    const auditError = Object.assign(new Error("audit rejected"), { code: 230028 });
    const sendText = vi.fn().mockRejectedValueOnce(new Error("text failed"));
    const messenger = {
      sendCard: vi.fn()
        .mockRejectedValueOnce(auditError)
        .mockResolvedValueOnce("om_fallback"),
      sendText,
      replyCard: vi.fn(async () => "reply"),
      patchCard: vi.fn(async () => {}),
    };
    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      createSession(): FeishuSessionHost {
        return { subscribe: () => () => {}, abort() {}, async run() { return { text: "secret body", stopReason: "completed" }; } };
      },
    });

    await expect(bridge.handleMessage({ chatId: "oc_both_fail", messageId: "om_in", text: "report" }))
      .rejects.toThrow("audit rejected");

    expect(sendText).toHaveBeenCalledTimes(1);
    expect(messenger.sendCard).toHaveBeenCalledTimes(2);
    const fallback = JSON.stringify(messenger.sendCard.mock.calls[1]?.[1] as FeishuCard);
    expect(fallback).toContain("failed");
    expect(fallback).toContain("(code 230028)");
    expect(fallback).not.toContain("secret body");
  });

  it("delivers a terminal fallback for cancellation without duplicating it", async () => {
    const messenger = {
      sendCard: vi.fn()
        .mockRejectedValueOnce(new Error("cancelled final card failed"))
        .mockResolvedValueOnce("om_cancel_fallback"),
      replyCard: vi.fn(async () => "reply"),
      patchCard: vi.fn(async () => {}),
    };
    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      createSession(): FeishuSessionHost {
        return { subscribe: () => () => {}, abort() {}, async run() { return { text: "", stopReason: "cancelled" }; } };
      },
    });

    await expect(bridge.handleMessage({ chatId: "oc_cancel_fallback", messageId: "om_cancel", text: "stop" }))
      .rejects.toThrow("cancelled final card failed");

    expect(messenger.sendCard).toHaveBeenCalledTimes(2);
    const fallback = JSON.stringify(messenger.sendCard.mock.calls[1]?.[1]);
    expect(fallback).toContain("aborted");
    expect(fallback).toContain("Stopped.");
  });

  it("refreshes pending approval card to clear buttons when native CoT turn is aborted", async () => {
    const gate = new ApprovalGate();
    const patched: FeishuCard[] = [];
    const messenger = {
      sendCard: vi.fn(async () => "om_approval_or_final"),
      patchCard: vi.fn(async (_id: string, card: FeishuCard) => { patched.push(card); }),
      replyCard: vi.fn(async () => "om_reply"),
      createCot: vi.fn(async () => ({ messageId: "om_cot", cotId: "cot_1" })),
      appendCot: vi.fn(async () => {}),
      completeCot: vi.fn(async () => {}),
    };

    const bridge = new FeishuSessionBridge({
      messenger,
      gate,
      createSession(sessionId): FeishuSessionHost {
        let emit: ((ev: KernelEvent) => void) | undefined;
        return {
          subscribe(fn) { emit = fn; return () => { emit = undefined; }; },
          abort() { gate.cancelSession(sessionId); },
          async run() {
            emit?.({ type: "tool_start", sessionId, turn: 1, callId: "c1", command: "rm -rf /tmp/x" });
            const ok = await gate.requestApproval({ sessionId, command: "rm -rf /tmp/x", reason: "confirm" });
            return { text: ok ? "ok" : "", stopReason: ok ? "completed" : "cancelled" };
          },
        };
      },
    });

    const turn = bridge.handleMessage({ chatId: "oc_1", messageId: "om_u3", senderId: "ou_1", text: "clean" });
    await vi.waitFor(() => expect(messenger.sendCard).toHaveBeenCalledOnce());
    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_stop", senderId: "ou_1", senderType: "user", text: "/stop" });
    await turn;

    expect(patched.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(patched.at(-1))).not.toContain('"kind":"approve"');
    expect(messenger.completeCot).toHaveBeenCalledWith("cot_1", "om_cot", "error");
  });
});

describe("LarkCliMessenger & FeishuOpenApiClient reaction/CoT APIs", () => {
  it("invokes exact lark-cli endpoints for reactions, emoji selector cleanup, and native CoT", async () => {
    const calls: Array<{ args: string[]; input: string }> = [];
    const runner = vi.fn(async (args: string[], input: string) => {
      calls.push({ args, input });
      if (args[1] === "POST" && args[2]?.endsWith("/reactions")) {
        return JSON.stringify({ data: { reaction_id: "rx_123" } });
      }
      if (args[1] === "GET" && args[2]?.endsWith("/reactions")) {
        return JSON.stringify({
          data: {
            items: [
              { reaction_id: "rx_user", operator: { operator_type: "user" } },
              { reaction_id: "rx_app", operator: { operator_type: "app" } },
            ],
            has_more: false,
          },
        });
      }
      if (args[1] === "POST" && args[2] === "/open-apis/im/v1/message_cot") {
        return JSON.stringify({ data: { message_id: "om_cot_1", cot_id: "cot_99" } });
      }
      return JSON.stringify({ data: {} });
    });

    const cli = new LarkCliMessenger({ profile: "onlyloops", runner });
    expect(await cli.addReaction("om_1", "Get")).toBe("rx_123");
    await cli.removeReaction("om_1", "rx_123");
    await cli.removeReaction("om_1", "emoji:Get");
    expect(await cli.createCot("oc_1", { originMessageId: "om_root", replyInThread: true })).toEqual({
      messageId: "om_cot_1",
      cotId: "cot_99",
    });
    await cli.appendCot("cot_99", "om_cot_1", [{ event_type: "RUN_STARTED", content: "{}", timestamp: 1 }]);
    await cli.completeCot("cot_99", "om_cot_1", "done");

    expect(calls[0]!.args).toEqual(["api", "POST", "/open-apis/im/v1/messages/om_1/reactions", "--as", "bot", "--data", "-", "--profile", "onlyloops"]);
    expect(JSON.parse(calls[0]!.input)).toEqual({ reaction_type: { emoji_type: "Get" } });
    expect(calls[1]!.args).toEqual(["api", "DELETE", "/open-apis/im/v1/messages/om_1/reactions/rx_123", "--as", "bot", "--profile", "onlyloops"]);
    // emoji:Get lists and deletes only app reaction rx_app
    expect(calls[2]!.args[1]).toBe("GET");
    expect(calls[3]!.args).toEqual(["api", "DELETE", "/open-apis/im/v1/messages/om_1/reactions/rx_app", "--as", "bot", "--profile", "onlyloops"]);
    expect(JSON.parse(calls[4]!.input)).toEqual({
      receive_id: "oc_1",
      enable_badge: false,
      update_feed_rank: false,
      cot_hidden: false,
      origin_message_id: "om_root",
      reply_in_thread: true,
    });
    expect(calls[5]!.args.slice(0, 3)).toEqual(["api", "PUT", "/open-apis/im/v1/message_cot"]);
    expect(calls[6]!.args.slice(0, 5)).toEqual([
      "api",
      "POST",
      "/open-apis/im/v1/message_cot/complete/cot_99",
      "--params",
      JSON.stringify({ message_id: "om_cot_1", reason: "done" }),
    ]);
  });

  it("invokes exact OpenAPI endpoints in FeishuOpenApiClient", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const fakeFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      requests.push({ url: u, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      if (u.includes("/auth/v3/tenant_access_token/internal")) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "tok", expire: 7200 }));
      }
      if (u.endsWith("/reactions") && init?.method === "POST") {
        return new Response(JSON.stringify({ code: 0, data: { reaction_id: "rx_oa" } }));
      }
      if (u.includes("/message_cot?receive_id_type=chat_id")) {
        return new Response(JSON.stringify({ code: 0, data: { message_id: "om_oa", cot_id: "cot_oa" } }));
      }
      return new Response(JSON.stringify({ code: 0, data: {} }));
    });

    const client = new FeishuOpenApiClient({ appId: "a", appSecret: "s", fetch: fakeFetch as typeof fetch });
    expect(await client.addReaction("om_1", "OnIt")).toBe("rx_oa");
    await client.removeReaction("om_1", "rx_oa");
    expect(await client.createCot("oc_1")).toEqual({ messageId: "om_oa", cotId: "cot_oa" });
    await client.appendCot("cot_oa", "om_oa", []);
    await client.completeCot("cot_oa", "om_oa", "error");

    expect(requests.map(r => `${r.method} ${r.url.replace("https://open.feishu.cn/open-apis", "")}`)).toEqual([
      "POST /auth/v3/tenant_access_token/internal",
      "POST /im/v1/messages/om_1/reactions",
      "DELETE /im/v1/messages/om_1/reactions/rx_oa",
      "POST /im/v1/message_cot?receive_id_type=chat_id",
      "PUT /im/v1/message_cot",
      "POST /im/v1/message_cot/complete/cot_oa?message_id=om_oa&reason=error",
    ]);
  });

  it("filters by appId and tolerates per-item DELETE errors in multi-bot emoji cleanup", async () => {
    const deleted: string[] = [];
    const runner = vi.fn(async (args: string[]) => {
      if (args[1] === "GET") {
        return JSON.stringify({
          data: {
            items: [
              { reaction_id: "rx_other_bot", operator: { operator_type: "app", operator_id: "cli_other" } },
              { reaction_id: "rx_unknown_bot", operator: { operator_type: "app" } },
              { reaction_id: "rx_mine", operator: { operator_type: "app", operator_id: "cli_mine" } },
            ],
            has_more: false,
          },
        });
      }
      if (args[1] === "DELETE") {
        const id = args[2]!.split("/").pop()!;
        deleted.push(id);
        if (id === "rx_unknown_bot") throw new Error("permission denied");
        return JSON.stringify({ data: {} });
      }
      return JSON.stringify({ data: {} });
    });

    const cli = new LarkCliMessenger({ appId: "cli_mine", runner });
    await cli.removeReaction("om_1", "emoji:Get");
    expect(deleted).toEqual(["rx_unknown_bot", "rx_mine"]);
  });
});

describe("Feishu single-card native @mentions", () => {
  it("resolves longest-first @Name outside code spans and normalizes <at> tags", () => {
    const mentions = [
      { id: "ou_short", name: "小助手" },
      { id: "ou_helper", name: "小助手(onlyloops)" },
    ];
    const input = `@小助手(onlyloops) 请看 PR #25，顺便忽略 \`@小助手(onlyloops)\` 和 user@小助手(onlyloops)\n\`\`\`\n@小助手(onlyloops)\n\`\`\`\n以及 <at user_id="ou_other">Other</at>`;
    const { text, resolved } = resolveFeishuCardMentions(input, mentions);
    expect(resolved).toBe(true);
    expect(text).toContain("<at id=ou_helper></at> 请看 PR #25");
    expect(text).toContain("`@小助手(onlyloops)`");
    expect(text).toContain("user@小助手(onlyloops)");
    expect(text).toContain("```\n@小助手(onlyloops)\n```");
    expect(text).toContain("<at id=ou_other></at>");
  });

  it("posts native mentions directly without a placeholder", async () => {
    const sent: FeishuCard[] = [];
    const replied: FeishuCard[] = [];
    const patched: FeishuCard[] = [];

    const messenger = {
      sendCard: vi.fn(async (_chat: string, card: FeishuCard) => { sent.push(card); return `om_sent_${sent.length}`; }),
      patchCard: vi.fn(async (_id: string, card: FeishuCard) => { patched.push(card); }),
      replyCard: vi.fn(async (_id: string, card: FeishuCard) => { replied.push(card); return "om_final"; }),
    };

    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      resolveMentions: () => [{ id: "ou_helper", name: "小助手(onlyloops)" }],
      createSession(): FeishuSessionHost {
        return {
          subscribe: () => () => {},
          abort() {},
          async run() { return { text: "@小助手(onlyloops) PR 已修完，请复审。", stopReason: "completed" }; },
        };
      },
    });

    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_1", text: "notify helper" });

    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain("<at id=ou_helper></at>");
    expect(patched).toHaveLength(0);
    expect(replied).toHaveLength(0);
  });

  it("posts one final mention to the original thread", async () => {
    const sent: FeishuCard[] = [];
    const deleted: string[] = [];
    const patched: FeishuCard[] = [];

    const messenger = {
      sendCard: vi.fn(async (_chat: string, card: FeishuCard) => { sent.push(card); return `om_card_${sent.length}`; }),
      patchCard: vi.fn(async (_id: string, card: FeishuCard) => { patched.push(card); }),
      replyCard: vi.fn(async (_id: string, card: FeishuCard) => { sent.push(card); return `om_reply_${sent.length}`; }),
      deleteMessage: vi.fn(async (id: string) => { deleted.push(id); }),
    };

    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      replyInThread: true,
      resolveMentions: () => [{ id: "ou_helper", name: "Helper" }],
      createSession(): FeishuSessionHost {
        return {
          subscribe: () => () => {},
          abort() {},
          async run() { return { text: "@Helper ready to merge.", stopReason: "completed" }; },
        };
      },
    });

    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_1", text: "notify helper" });

    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain("<at id=ou_helper></at>");
    expect(messenger.replyCard.mock.calls.map(call => call[0])).toEqual(["om_1"]);
    expect(deleted).toHaveLength(0);
    expect(patched).toHaveLength(0);
  });
});

describe("Feishu quote chains, bare @mentions, and post rich text", () => {
  it("fetches quoted parent message on bare @mention, deduplicates already-delivered ancestors, and combines unseen quote + follow-up text", async () => {
    const prompts: UserPromptInput[] = [];
    const messenger = {
      sendCard: vi.fn(async () => "om_card"),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async () => "om_reply"),
      getMessage: vi.fn(async (id: string) => {
        if (id === "om_parent") return { messageId: "om_parent", text: "Please review PR #26" };
        if (id === "om_parent_2") return { messageId: "om_parent_2", text: "Also check docs" };
        if (id === "om_empty_hop") return { messageId: "om_empty_hop", text: "", replyTo: "om_parent" };
        return undefined;
      }),
    };
    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      createSession(): FeishuSessionHost {
        return {
          subscribe: () => () => {},
          abort() {},
          async run(input) {
            prompts.push(input);
            return { text: "ok", stopReason: "completed" };
          },
        };
      },
    });

    // Bare @mention quoting a parent message (even through an empty intermediate hop)
    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_1", parentId: "om_empty_hop", mentioned: true, text: "" });
    // Re-quoting the same already-delivered parent in the same session should NOT repeat it
    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_2", parentId: "om_parent", mentioned: true, text: "focus on tests" });
    // Quoting a brand-new unseen parent combines quote + follow-up text
    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_3", parentId: "om_parent_2", mentioned: true, text: "verify links" });

    expect(prompts.map(envelope).map(m => m.quote?.text)).toEqual(["Please review PR #26", undefined, "Also check docs"]);
    expect(prompts.map(currentText)).toEqual(["", "focus on tests", "verify links"]);
  });

  it("replies with a Ready notice card on an unquoted bare @mention instead of dropping silently", async () => {
    const cards: FeishuCard[] = [];
    const messenger = {
      sendCard: vi.fn(async (_chat: string, card: FeishuCard) => { cards.push(card); return "om_notice"; }),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async (_id: string, card: FeishuCard) => { cards.push(card); return "om_notice"; }),
    };
    const run = vi.fn(async () => ({ text: "unused", stopReason: "completed" as const }));
    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      createSession: () => ({ subscribe: () => () => {}, abort() {}, run }),
    });

    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_bare", mentioned: true, text: "   " });
    expect(run).not.toHaveBeenCalled();
    expect(cards).toHaveLength(1);
    expect(JSON.stringify(cards[0])).toContain("I'm here");
  });

  it("extracts Feishu post rich text and restores inline @_user_N placeholders to @Name", () => {
    const postJson = JSON.stringify({
      zh_cn: {
        title: "Review request",
        content: [[
          { tag: "at", user_name: "examplebot" },
          { tag: "text", text: " please check " },
          { tag: "a", text: "PR #26", href: "https://example.com/26" },
        ]],
      },
    });
    const postText = extractFeishuEventText("post", postJson, [{ key: "@_user_1", name: "examplebot" }]);
    expect(postText).toBe("Review request\n@examplebot please check [PR #26](https://example.com/26)");

    const inlineText = extractFeishuEventText(
      "text",
      "@_user_1 please notify @_user_2 and @_user_10 after merge",
      [
        { key: "@_user_1", name: "examplebot" },
        { key: "@_user_2", name: "小助手(onlyloops)" },
        { key: "@_user_10", name: "第十位" },
      ],
    );
    expect(inlineText).toBe("please notify @小助手(onlyloops) and @第十位 after merge");
  });

  it("handles nested mention.id.open_id, app sender_type, and botIds mentioned filtering in LarkCliEventSource", () => {
    const msgChild = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: { end: vi.fn() }, kill: vi.fn() });
    const cardChild = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: { end: vi.fn() }, kill: vi.fn() });
    const spawn = vi.fn().mockReturnValueOnce(msgChild).mockReturnValueOnce(cardChild);
    const received: FeishuMessage[] = [];
    const source = new LarkCliEventSource({
      botIds: ["ou_self", "cli_self"],
      spawn: spawn as never,
      authorize: () => true,
    });
    source.start({ handleMessage: (m) => received.push(m), handleCardCallback: () => {} });

    // 1. sender_type="app" without mentioning self -> ignored
    msgChild.stdout.write(JSON.stringify({
      chat_id: "oc_1", message_id: "om_app_ignore", message_type: "text",
      sender_id: "cli_other", sender_type: "app", content: "hello", mentions: [],
    }) + "\n");

    // 2. sender_type="app" mentioning self via nested mention.id.open_id -> accepted with mentioned=true
    msgChild.stdout.write(JSON.stringify({
      chat_id: "oc_1", message_id: "om_app_ok", message_type: "text",
      sender_id: "cli_other", sender_type: "app", content: "@_user_1 review please",
      mentions: [{ key: "@_user_1", id: { open_id: "ou_self" }, name: "examplebot" }],
    }) + "\n");

    // 3. user mentioning another bot (not self) -> mentioned must NOT be true
    msgChild.stdout.write(JSON.stringify({
      chat_id: "oc_1", message_id: "om_other_mention", message_type: "text",
      sender_id: "ou_user", sender_type: "user", content: "@_user_1",
      mentions: [{ key: "@_user_1", id: { open_id: "ou_other_bot" }, name: "other" }],
    }) + "\n");

    source.stop();
    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({ messageId: "om_app_ok", mentioned: true, text: "review please" });
    expect(received[1]).toMatchObject({ messageId: "om_other_mention", text: "" });
    expect(received[1]!.mentioned).toBeUndefined();
  });
});

describe("Feishu holistic IM: thread continuity, mention-free admission, display sanitization, CoT cap, multimodal, and per-chat profile", () => {
  it("keeps top-level question and spawned thread follow-ups in one session, admits unmentioned thread follow-ups, blocks leading @other, and persists anchors across restarts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-im-anchors-"));
    const statePath = path.join(tmpDir, "anchors.json");
    try {
      const createdSessions: string[] = [];
      const prompts: UserPromptInput[] = [];
      const messenger = {
        sendCard: vi.fn(async () => "om_card_1"),
        patchCard: vi.fn(async () => {}),
        replyCard: vi.fn(async () => "om_bot_reply_1"),
      };
      const makeBridge = () =>
        new FeishuSessionBridge({
          messenger,
          gate: new ApprovalGate(),
          replyInThread: true,
          statePath,
          createSession(sessionId): FeishuSessionHost {
            createdSessions.push(sessionId);
            return {
              subscribe: () => () => {},
              abort() {},
              async run(input) {
                prompts.push(input);
                return { text: "ok", stopReason: "completed" };
              },
            };
          },
        });

      const bridge1 = makeBridge();
      // 1. Unanchored top-level group chatter without @bot -> silently ignored
      await bridge1.handleMessage({ chatId: "oc_g1", chatType: "group", messageId: "om_chatter", text: "lunch?" });
      expect(prompts).toHaveLength(0);

      // 2. Top-level @bot question starts a thread via replyInThread
      await bridge1.handleMessage({ chatId: "oc_g1", chatType: "group", messageId: "om_root", mentioned: true, text: "can you do per-chat profiles?" });
      expect(createdSessions).toHaveLength(1);
      expect(prompts.map(currentText)).toEqual(["can you do per-chat profiles?"]);

      // 3. Follow-up inside the spawned thread WITHOUT @bot -> admitted to the EXACT SAME session
      await bridge1.handleMessage({
        chatId: "oc_g1",
        chatType: "group",
        threadId: "omt_1",
        rootId: "om_root",
        parentId: "om_root",
        messageId: "om_follow_1",
        text: "I mean agent profile: mission, boundaries, red lines",
      });
      expect(createdSessions).toHaveLength(1);
      expect(prompts).toHaveLength(2);

      // 4. Thread message opening with @OtherBot -> NOT hijacked
      await bridge1.handleMessage({
        chatId: "oc_g1",
        chatType: "group",
        threadId: "omt_1",
        rootId: "om_root",
        messageId: "om_other",
        rawText: "@_user_1 check this please",
        text: "check this please",
        mentions: [{ key: "@_user_1", id: "ou_other", name: "OtherBot" }],
      });
      expect(prompts).toHaveLength(2);

      // 5. Thread message mentioning someone mid-sentence -> still admitted
      await bridge1.handleMessage({
        chatId: "oc_g1",
        chatType: "group",
        threadId: "omt_1",
        rootId: "om_root",
        messageId: "om_mid",
        rawText: "also check what @_user_1 said",
        text: "also check what @Alice said",
        mentions: [{ key: "@_user_1", id: "ou_alice", name: "Alice" }],
      });
      expect(prompts).toHaveLength(3);

      // 6. Restart bridge with persisted statePath -> thread follow-up without @bot still routes to the SAME session ID
      const bridge2 = makeBridge();
      await bridge2.handleMessage({
        chatId: "oc_g1",
        chatType: "group",
        threadId: "omt_1",
        rootId: "om_root",
        messageId: "om_after_restart",
        text: "still here after restart?",
      });
      expect(createdSessions).toHaveLength(2);
      expect(createdSessions[1]).toBe(createdSessions[0]);
      expect(prompts).toHaveLength(4);

      // 7. A second top-level @mention in the SAME group with replyInThread=true gets a SEPARATE session
      await bridge2.handleMessage({
        chatId: "oc_g1",
        chatType: "group",
        messageId: "om_root_2",
        mentioned: true,
        text: "second independent topic",
      });
      expect(createdSessions).toHaveLength(3);
      expect(createdSessions[2]).not.toBe(createdSessions[0]);
      // Follow-up in second topic routes to the second session, not the first
      await bridge2.handleMessage({
        chatId: "oc_g1",
        chatType: "group",
        threadId: "omt_2",
        rootId: "om_root_2",
        messageId: "om_follow_2",
        text: "follow up on topic 2",
      });
      expect(createdSessions).toHaveLength(3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("pulls unseen thread messages once via listThreadMessages, degrades on 230027, and never duplicates delivered messages", async () => {
    const prompts: UserPromptInput[] = [];
    const listThreadMessages = vi.fn(async () => [
      { messageId: "om_t1", chatId: "oc_1", senderId: "ou_u1", text: "clarification: agent profile", isCard: false, isProgress: false, createdAtMs: 1 },
      { messageId: "om_prog", chatId: "oc_1", senderId: "cli_bot", text: "Working", isCard: true, isProgress: true, createdAtMs: 2 },
    ]);
    const bridge = new FeishuSessionBridge({
      messenger: {
        sendCard: vi.fn(async () => "om_c1"),
        patchCard: vi.fn(async () => {}),
        replyCard: vi.fn(async () => "om_r1"),
        listThreadMessages,
      },
      gate: new ApprovalGate(),
      createSession: () => ({
        subscribe: () => () => {},
        abort() {},
        async run(input) {
          prompts.push(input);
          return { text: "ok", stopReason: "completed" };
        },
      }),
    });

    await bridge.handleMessage({ chatId: "oc_1", threadId: "omt_9", messageId: "om_t2", mentioned: true, text: "did you see it?" });
    await bridge.handleMessage({ chatId: "oc_1", threadId: "omt_9", messageId: "om_t3", mentioned: true, text: "next question" });

    expect(prompts.map(currentText)).toEqual(["did you see it?", "next question"]);
    expect(prompts.map(envelope).map(m => m.history)).toMatchObject([[{ text: "clarification: agent profile" }], []]);

    // Degrades cleanly when listThreadMessages fails (e.g. 230027 missing group_msg)
    listThreadMessages.mockRejectedValueOnce(new Error("230027 access denied"));
    await bridge.handleMessage({ chatId: "oc_1", threadId: "omt_9", messageId: "om_t4", mentioned: true, text: "still works" });
    expect(currentText(prompts[2])).toBe("still works");
  });

  it("restores @_user_N in parsePeerMessage and strips quote headers / raw IDs from visible card titles", () => {
    const parsed = parsePeerMessage({
      chat_id: "oc_1",
      message_id: "om_q1",
      msg_type: "text",
      sender: { id: "ou_user1", sender_type: "user" },
      body: { content: JSON.stringify({ text: "@_user_1 and @_user_10 can you do per-chat profiles?" }) },
      mentions: [
        { key: "@_user_1", name: "examplebot" },
        { key: "@_user_10", name: "alice" },
      ],
    });
    expect(parsed?.text).toBe("@examplebot and @alice can you do per-chat profiles?");

    expect(sanitizeDisplayTitle("[Quoted message]\n@_user_1 old question\n\ncheck this (ou_1234567890abcdef)")).toBe("check this");
    expect(sanitizeDisplayTitle("<card>[群协作者 cli_example_app_1]\nPR #31 approved</card>")).toBe("PR #31 approved");
    expect(isFeishuAddressedElsewhere("\u200b@_user_1 hi", [{ key: "@_user_1", name: "Other" }])).toBe(true);
    expect(isFeishuAddressedElsewhere("please ask @_user_1 later", [{ key: "@_user_1", name: "Other" }])).toBe(false);

    const card = renderFeishuFinalCard(
      {
        sessionId: "s1",
        turnId: "t1",
        title: "[Quoted message]\n@_user_1 old\n\nreal question",
        status: "done",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        elapsedMs: 100,
        turns: 1,
        toolCount: 0,
        steps: [],
        diffs: [],
        artifacts: [],
        contextEdits: 0,
      },
      "Plain answer without heading",
    );
    const serialized = JSON.stringify(card);
    expect(serialized).not.toContain("[Quoted message]");
    expect(serialized).not.toContain("@_user_1");
    expect(serialized).toContain("real question");
  });

  it("enforces UTF-8 byte cap per Feishu native CoT event to avoid code 10001", async () => {
    const appended: FeishuCotEvent[][] = [];
    const cot = new FeishuNativeCotSession({
      transport: {
        createCot: async () => ({ messageId: "om_cot", cotId: "cot_1" }),
        appendCot: async (_id, _mid, events) => { appended.push(events); },
        completeCot: async () => {},
      },
      chatId: "oc_1",
      threadId: "omt_1",
      runId: "run_1",
    });
    await cot.start();
    // Include ANSI escape sequences (\x1b -> \u001b, 6x JSON expansion) in both command and output
    cot.onKernelEvent({ type: "tool_start", sessionId: "s1", turn: 1, callId: "c1", command: "echo " + "\x1b[31m中".repeat(400), description: "big" });
    cot.onKernelEvent({
      type: "tool_end",
      sessionId: "s1",
      turn: 1,
      callId: "c1",
      result: { output: "\x1b[32m日志\x1b[0m".repeat(500), exitCode: 0, timedOut: false, aborted: false, truncated: false, durationMs: 5, backend: "local" },
    });
    await cot.finish("done");

    const allEvents = appended.flat();
    expect(allEvents.length).toBeGreaterThan(2);
    for (const ev of allEvents) {
      expect(Buffer.byteLength(ev.content, "utf-8")).toBeLessThanOrEqual(2048);
      if (ev.event_type === "TOOL_CALL_ARGS") {
        const outer = JSON.parse(ev.content) as { delta: string };
        const inner = JSON.parse(outer.delta) as { command: string };
        expect(typeof inner.command).toBe("string");
      }
    }
  });

  it("bridges inbound Feishu images to existing multimodal UserPromptInput and loads per-chat profiles", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-im-media-"));
    try {
      // 1x1 transparent PNG
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        "base64",
      );
      expect(extractFeishuEventImages("image", JSON.stringify({ image_key: "img_v3_abc" }))).toEqual(["img_v3_abc"]);
      expect(
        extractFeishuEventImages(
          "post",
          JSON.stringify({ zh_cn: { content: [[{ tag: "text", text: "see" }, { tag: "img", image_key: "img_v3_post" }]] } }),
        ),
      ).toEqual(["img_v3_post"]);

      const inputs: UserPromptInput[] = [];
      const bridge = new FeishuSessionBridge({
        mediaDir: tmpDir,
        messenger: {
          sendCard: vi.fn(async () => "om_c1"),
          patchCard: vi.fn(async () => {}),
          replyCard: vi.fn(async () => "om_r1"),
          downloadResource: vi.fn(async (_mid, _key, _type, dest) => {
            fs.writeFileSync(dest, pngBytes);
            return dest;
          }),
        },
        gate: new ApprovalGate(),
        createSession: () => ({
          subscribe: () => () => {},
          abort() {},
          async run(input) {
            inputs.push(input);
            return { text: "saw image", stopReason: "completed" };
          },
        }),
      });

      await bridge.handleMessage({
        chatId: "oc_img",
        messageId: "om_img_1",
        mentioned: true,
        text: "what is this screenshot?",
        imageKeys: ["img_v3_post"],
      });

      expect(inputs).toHaveLength(1);
      expect(Array.isArray(inputs[0])).toBe(true);
      const parts = inputs[0] as Array<{ type: string; text?: string; image_url?: string }>;
      expect(parts.some((p) => p.type === "input_text" && p.text?.includes("what is this screenshot?"))).toBe(true);
      expect(parts.some((p) => p.type === "input_image" && p.image_url?.startsWith("data:image/png;base64,"))).toBe(true);

      // Per-chat profile resolution & path-traversal guard
      const profilesDir = path.join(tmpDir, "profiles");
      fs.mkdirSync(profilesDir, { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "AGENTS.md"), "PARENT SECRET", "utf-8");
      fs.writeFileSync(path.join(profilesDir, "default.md"), "Default role", "utf-8");
      fs.writeFileSync(path.join(profilesDir, "oc_special.md"), "Special group mission & red lines", "utf-8");

      expect(resolveFeishuChatProfilePath("..", { profilesDir })).toBe(path.join(profilesDir, "default.md"));
      expect(resolveFeishuChatProfilePath("../AGENTS", { profilesDir })).toBe(path.join(profilesDir, "default.md"));

      const specialMod = createFeishuChatProfileModule({ chatId: "oc_special", profilesDir });
      const defaultMod = createFeishuChatProfileModule({ chatId: "oc_other", profilesDir });
      const ctx = { sessionId: "s", cwd: tmpDir, sessionDir: tmpDir, transcriptPath: path.join(tmpDir, "t.json"), turn: 0, signal: new AbortController().signal };
      expect(specialMod.promptFragment?.(ctx)).toContain("Special group mission & red lines");
      expect(specialMod.promptFragment?.(ctx)).toContain("Feishu card output format:");
      expect(defaultMod.promptFragment?.(ctx)).toContain("Default role");

      // downloadResource passes relative --output basename with cwd=dirname (lark-cli rejects absolute --output)
      const runnerCalls: Array<{ args: string[]; cwd?: string }> = [];
      const cliMessenger = new LarkCliMessenger({
        profile: "onlyloops",
        runner: async (args, _input, opts) => {
          runnerCalls.push({ args, cwd: opts?.cwd });
          return "{}";
        },
      });
      const dest = path.join(tmpDir, "dl", "img-0.img");
      await cliMessenger.downloadResource("om_1", "img_k1", "image", dest);
      expect(runnerCalls).toHaveLength(1);
      expect(runnerCalls[0]!.cwd).toBe(path.join(tmpDir, "dl"));
      const outIdx = runnerCalls[0]!.args.indexOf("--output");
      expect(outIdx).toBeGreaterThan(-1);
      expect(runnerCalls[0]!.args[outIdx + 1]).toBe("img-0.img");

      // Busy steer preserves multimodal input_image parts
      const busyGate = deferred<void>();
      const steered: UserPromptInput[] = [];
      const steerBridge = new FeishuSessionBridge({
        mediaDir: tmpDir,
        messenger: {
          sendCard: vi.fn(async () => "om_c2"),
          patchCard: vi.fn(async () => {}),
          replyCard: vi.fn(async () => "om_r2"),
          downloadResource: vi.fn(async (_mid, _key, _type, d) => {
            fs.writeFileSync(d, pngBytes);
            return d;
          }),
        },
        gate: new ApprovalGate(),
        createSession: () => ({
          subscribe: () => () => {},
          abort() {},
          steer(inp) { steered.push(inp); },
          async run() {
            await busyGate.promise;
            return { text: "done", stopReason: "completed" };
          },
        }),
      });
      const activeTurn = steerBridge.handleMessage({ chatId: "oc_s", messageId: "om_s1", mentioned: true, text: "start" });
      await Promise.resolve();
      await Promise.resolve();
      await steerBridge.handleMessage({ chatId: "oc_s", messageId: "om_s2", mentioned: true, text: "look at this", imageKeys: ["img_k2"] });
      busyGate.resolve();
      await activeTurn;
      expect(steered).toHaveLength(1);
      expect(Array.isArray(steered[0])).toBe(true);
      expect((steered[0] as Array<{ type: string }>).some((p) => p.type === "input_image")).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("admits bot-sent interactive cards mentioning self, skips progress/unmentioned cards, and falls back to getMessage when card body is empty", async () => {
    const received: FeishuMessage[] = [];
    const msgChild = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: vi.fn(),
    });
    const cardChild = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: vi.fn(),
    });
    const observedEvents: Array<{ key: string; id?: unknown }> = [];
    const readyEvents: string[] = [];
    const exitEvents: string[] = [];
    const source = new LarkCliEventSource({
      profile: "onlyloops",
      botIds: ["cli_self", "ou_self"],
      spawn: (_cmd, args) => (args[2] === "im.message.receive_v1" ? msgChild : cardChild) as never,
      authorize: () => true,
      onReady: (k) => readyEvents.push(k),
      onEvent: (k, ev) => observedEvents.push({ key: k, id: ev.message_id }),
      onExit: (k) => exitEvents.push(k),
    });
    source.start({ handleMessage: (m) => received.push(m), handleCardCallback: () => {} });
    msgChild.stderr.write("[event] ready event_key=im.message.receive_v1\n");

    // 1. Bot interactive card mentioning self -> admitted with clean text
    msgChild.stdout.write(
      JSON.stringify({
        chat_id: "oc_1",
        chat_type: "group",
        message_id: "om_bot_card_ok",
        message_type: "interactive",
        sender_id: "cli_helper",
        sender_type: "app",
        mentions: [{ key: "@_user_1", id: "ou_self", name: "" }],
        content: JSON.stringify({
          body: {
            elements: [
              { tag: "markdown", content: "<at id=ou_other_space></at> **PR #26** rebased to main, please review." },
              { tag: "button", text: { tag: "plain_text", content: "Open" } },
            ],
          },
        }),
      }) + "\n",
    );

    // 2. Bot interactive card NOT mentioning self -> ignored
    msgChild.stdout.write(
      JSON.stringify({
        chat_id: "oc_1",
        chat_type: "group",
        message_id: "om_bot_card_nomention",
        message_type: "interactive",
        sender_id: "cli_helper",
        sender_type: "app",
        mentions: [],
        content: JSON.stringify({ body: { elements: [{ tag: "markdown", content: "FYI update" }] } }),
      }) + "\n",
    );

    // 3. Progress markers work independently of title shape or translated labels
    msgChild.stdout.write(
      JSON.stringify({
        chat_id: "oc_1",
        chat_type: "group",
        message_id: "om_bot_progress",
        message_type: "interactive",
        sender_id: "cli_helper",
        sender_type: "app",
        mentions: [{ key: "@_user_1", id: "ou_self", name: "" }],
        content: JSON.stringify({ header: { title: { content: "Working" } }, elements: [{ tag: "markdown", element_id: "onlyloops_progress" }] }),
      }) + "\n",
    );
    msgChild.stdout.write(
      JSON.stringify({
        chat_id: "oc_1",
        chat_type: "group",
        message_id: "om_bot_progress_flat",
        message_type: "interactive",
        sender_id: "cli_helper",
        sender_type: "app",
        mentions: [{ key: "@_user_1", id: "ou_self", name: "" }],
        content: JSON.stringify({ title: "Working", elements: [{ tag: "markdown", element_id: "onlyloops_progress" }] }),
      }) + "\n",
    );

    msgChild.emit("close", 1, null);
    source.stop();
    expect(readyEvents).toEqual(["im.message.receive_v1"]);
    expect(observedEvents.map((e) => e.id)).toEqual([
      "om_bot_card_ok",
      "om_bot_card_nomention",
      "om_bot_progress",
      "om_bot_progress_flat",
    ]);
    expect(exitEvents).toEqual(["im.message.receive_v1"]);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      messageId: "om_bot_card_ok",
      messageType: "interactive",
      mentioned: true,
      senderId: "cli_helper",
    });
    expect(received[0]!.text).toContain("**PR #26** rebased to main, please review.");
    expect(received[0]!.text).not.toContain("<at");
    expect(received[0]!.text).not.toContain("Open");

    // CJK character immediately following @Name resolves cleanly without breaking prefix boundaries
    const cjkMention = resolveFeishuCardMentions("@小助手(onlyloops)请看 PR #26", [
      { id: "ou_helper", name: "小助手(onlyloops)" },
    ]);
    expect(cjkMention.resolved).toBe(true);
    expect(cjkMention.text).toBe("<at id=ou_helper></at>请看 PR #26");

    // 4. Bridge falls back to getMessage when inbound interactive card has empty text,
    //    exits silently on progress cards or empty/failed fetches without sending a "Ready" card
    const prompts: UserPromptInput[] = [];
    const sendCard = vi.fn(async () => "om_c");
    const replyCard = vi.fn(async () => "om_r");
    const bridge = new FeishuSessionBridge({
      messenger: {
        sendCard,
        patchCard: vi.fn(async () => {}),
        replyCard,
        getMessage: vi.fn(async (id: string) => {
          if (id === "om_empty_card") return { messageId: id, text: "Fetched card body for PR #26" };
          if (id === "om_progress_card") return { messageId: id, text: "", isProgress: true };
          if (id === "om_fetch_fail") throw new Error("fetch failed");
          return undefined;
        }),
      },
      gate: new ApprovalGate(),
      createSession: () => ({
        subscribe: () => () => {},
        abort() {},
        async run(input) {
          prompts.push(input);
          return { text: "ok", stopReason: "completed" };
        },
      }),
    });
    await bridge.handleMessage({
      chatId: "oc_1",
      chatType: "group",
      messageType: "interactive",
      messageId: "om_empty_card",
      senderId: "cli_helper",
      mentioned: true,
      text: "",
    });
    expect(envelope(prompts[0]).peer_message.text).toBe("Fetched card body for PR #26");

    sendCard.mockClear();
    replyCard.mockClear();
    for (const messageId of ["om_progress_card", "om_fetch_empty", "om_fetch_fail"]) {
      await bridge.handleMessage({
        chatId: "oc_1",
        chatType: "group",
        messageType: "interactive",
        messageId,
        senderId: "cli_helper",
        mentioned: true,
        text: "",
      });
    }
    expect(prompts).toHaveLength(1);
    expect(sendCard).not.toHaveBeenCalled();
    expect(replyCard).not.toHaveBeenCalled();
  });
});
