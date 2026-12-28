import { describe, expect, it, vi } from "vitest";
import {
  ApprovalGate,
  ChatBindingStore,
  FEISHU_CARD_MAX_BYTES,
  FeishuSessionBridge,
  LarkCliEventSource,
  TurnSnapshotTracker,
  parseFeishuCardCallback,
  renderFeishuFinalCard,
  type FeishuCard,
  type FeishuMessenger,
  type FeishuSessionHost,
} from "../src/modules/protocol-im/index.js";
import {
  FeishuOptionCardLock,
  hasReplyOptionButtons,
  lockFeishuOptionCard,
} from "../src/modules/protocol-im/feishu-option-lock.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function extractText(input: unknown): string {
  const raw = typeof input === "string" ? input : "";
  try {
    const parsed = JSON.parse(raw) as { operator_instruction?: { text?: string } | null; peer_message?: { text?: string } | null };
    return parsed.operator_instruction?.text ?? parsed.peer_message?.text ?? raw;
  } catch {
    return raw;
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeRichOptionCard(sessionId = "s1", options = ["Keep current", "Adjust plan"]): FeishuCard {
  const tracker = new TurnSnapshotTracker(sessionId, "Check options");
  tracker.finish("done", "Report ready");
  const snapshot = {
    ...tracker.snapshot,
    diffs: [{
      files: ["src/a.ts"],
      insertions: 1,
      deletions: 1,
      snippet: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new",
    }],
    artifacts: [{ path: "docs/report.md", label: "Report", kind: "file" as const }],
  };
  const answer = [
    "**Choose next step**",
    "Summary for @Alice before proceeding.",
    "<details><summary>Details</summary>Extra evidence block.</details>",
    "> [!WARNING]",
    "> Verify rollout scope.",
    `Options: ${options.join(" | ")}`,
    "Reminder: Confirm one option",
  ].join("\n");
  return renderFeishuFinalCard(snapshot, answer, {
    mentions: [{ id: "ou_alice", name: "Alice" }],
  });
}

function optionButtons(card: FeishuCard): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const walk = (els: unknown) => {
    if (!Array.isArray(els)) return;
    for (const item of els) {
      const el = item as Record<string, unknown>;
      if (el.tag === "button") out.push(el);
      else if (el.tag === "column_set" && Array.isArray(el.columns)) {
        for (const col of el.columns) walk((col as Record<string, unknown>).elements);
      } else if (el.tag === "collapsible_panel" || el.tag === "form") {
        walk(el.elements);
      }
    }
  };
  walk(card.body.elements);
  return out;
}

describe("feishu reply_option locking", () => {
  it("extracts cardMessageId from envelope fields and ignores action.value.cardMessageId", () => {
    const fromContext = parseFeishuCardCallback({
      event: {
        context: { open_message_id: "om_ctx" },
        operator: { open_id: "ou_1" },
        action: { value: { kind: "reply_option", sessionId: "s1", label: "A", cardMessageId: "om_forged" } },
      },
    });
    expect(fromContext).toMatchObject({ kind: "reply_option", cardMessageId: "om_ctx" });

    const fromOpenMsg = parseFeishuCardCallback({
      open_message_id: "om_top",
      operator_id: "ou_1",
      action: { value: { kind: "reply_option", sessionId: "s1", label: "A" } },
    });
    expect(fromOpenMsg).toMatchObject({ kind: "reply_option", cardMessageId: "om_top" });

    const fromMsgId = parseFeishuCardCallback({
      event: {
        message_id: "om_msg",
        operator: { open_id: "ou_1" },
        action: { value: { kind: "reply_option", sessionId: "s1", label: "A" } },
      },
    });
    expect(fromMsgId).toMatchObject({ kind: "reply_option", cardMessageId: "om_msg" });

    const forgedOnly = parseFeishuCardCallback({
      event: {
        operator: { open_id: "ou_1" },
        action: { value: { kind: "reply_option", sessionId: "s1", label: "A", cardMessageId: "om_forged" } },
      },
    });
    expect(forgedOnly).toMatchObject({ kind: "reply_option", sessionId: "s1", label: "A" });
    expect((forgedOnly as { cardMessageId?: string }).cardMessageId).toBeUndefined();
  });

  it("disables all reply_option buttons, marks the selected one, and preserves body and attachments", () => {
    const original = makeRichOptionCard("s1", ["Keep current", "Adjust plan"]);
    expect(hasReplyOptionButtons(original)).toBe(true);
    const snapshotBefore = JSON.stringify(original);

    const locked = lockFeishuOptionCard(original, { label: "Adjust plan" }, "Already selected");
    expect(JSON.stringify(original)).toBe(snapshotBefore);

    const lockedJson = JSON.stringify(locked);
    expect(lockedJson).toContain("**Choose next step**");
    expect(lockedJson).toContain("<at id=ou_alice></at>");
    expect(lockedJson).toContain("Extra evidence block.");
    expect(lockedJson).toContain("Verify rollout scope.");
    expect(lockedJson).toContain("Diffs");
    expect(lockedJson).toContain("Artifacts");
    expect(lockedJson).toContain("docs/report.md");
    expect(lockedJson).toContain("onlyloops_final");
    expect(locked.config.summary?.content).toBe("Confirm one option");

    const buttons = optionButtons(locked);
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toMatchObject({
      disabled: true,
      type: "default",
      text: { tag: "plain_text", content: "Keep current" },
      disabled_tips: { tag: "plain_text", content: "Already selected" },
    });
    expect(buttons[0]!.behaviors).toBeUndefined();
    expect(buttons[1]).toMatchObject({
      disabled: true,
      type: "primary",
      text: { tag: "plain_text", content: "✓ Adjust plan" },
      disabled_tips: { tag: "plain_text", content: "Already selected" },
    });
    expect(buttons[1]!.behaviors).toBeUndefined();
  });

  it("matches exact (label, value), leaves non-option buttons untouched, and stays within the card byte budget", () => {
    const card: FeishuCard = {
      schema: "2.0",
      config: { update_multi: true },
      body: {
        elements: [
          { tag: "markdown", content: "x".repeat(FEISHU_CARD_MAX_BYTES - 550) },
          {
            tag: "column_set",
            columns: [
              {
                tag: "column",
                width: "auto",
                elements: [
                  {
                    tag: "button",
                    type: "default",
                    text: { tag: "plain_text", content: "Same" },
                    behaviors: [{ type: "callback", value: { kind: "reply_option", sessionId: "s1", label: "Same", value: "v1" } }],
                  },
                  {
                    tag: "button",
                    type: "default",
                    text: { tag: "plain_text", content: "Same" },
                    behaviors: [{ type: "callback", value: { kind: "reply_option", sessionId: "s1", label: "Same", value: "v2" } }],
                  },
                  {
                    tag: "button",
                    type: "danger",
                    text: { tag: "plain_text", content: "Stop" },
                    behaviors: [{ type: "callback", value: { kind: "stop", sessionId: "s1" } }],
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    const locked = lockFeishuOptionCard(card, { label: "Same", value: "v2" }, "Already selected ".repeat(10));
    expect(Buffer.byteLength(JSON.stringify(locked), "utf8")).toBeLessThanOrEqual(FEISHU_CARD_MAX_BYTES);
    const buttons = optionButtons(locked);
    expect(buttons[0]).toMatchObject({ disabled: true, type: "default", text: { content: "Same" } });
    expect(buttons[1]).toMatchObject({ disabled: true, type: "primary", text: { content: "✓ Same" } });
    expect(buttons[0]!.disabled_tips).toBeUndefined();
    expect(buttons[2]).toMatchObject({ type: "danger", text: { content: "Stop" } });
    expect(buttons[2]!.disabled).toBeUndefined();
    expect(buttons[2]!.behaviors).toBeDefined();
  });

  it("fails closed on missing IDs, unknown/evicted cards, and ignores record() for already-claimed IDs", () => {
    const lock = new FeishuOptionCardLock();
    const card = makeRichOptionCard("s1");
    expect(lock.claim({ kind: "reply_option", sessionId: "s1", label: "Keep current" })).toEqual({
      claimed: false,
      reason: "missing_id",
    });
    expect(lock.claim({ kind: "reply_option", sessionId: "s1", label: "Keep current", cardMessageId: "om_missing" })).toEqual({
      claimed: false,
      reason: "expired",
    });

    lock.record("om_once", "s1", card);
    expect(lock.claim({ kind: "reply_option", sessionId: "s1", label: "Keep current", cardMessageId: "om_once" }).claimed).toBe(true);
    lock.record("om_once", "s1", card);
    expect(lock.claim({ kind: "reply_option", sessionId: "s1", label: "Keep current", cardMessageId: "om_once" })).toEqual({
      claimed: false,
      reason: "duplicate",
    });

    for (let i = 0; i < 270; i++) {
      lock.record(`om_${i}`, "s1", card);
    }
    expect(lock.claim({ kind: "reply_option", sessionId: "s1", label: "Keep current", cardMessageId: "om_0" })).toEqual({
      claimed: false,
      reason: "expired",
    });
  });

  it("immediately patches the original card before the next turn finishes and blocks duplicate/concurrent clicks", async () => {
    const secondTurn = deferred<void>();
    const patchGate = deferred<void>();
    const prompts: string[] = [];
    const sentIds: string[] = [];
    const patched: Array<{ id: string; card: FeishuCard }> = [];
    let sessionId = "";
    let seq = 0;

    const messenger: FeishuMessenger = {
      sendCard: vi.fn(async () => { const id = `om_card_${++seq}`; sentIds.push(id); return id; }),
      replyCard: vi.fn(async () => { const id = `om_card_${++seq}`; sentIds.push(id); return id; }),
      patchCard: vi.fn(async (id, card) => {
        patched.push({ id, card });
        if (patched.length === 1) await patchGate.promise;
      }),
    };
    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      nativeCot: false,
      reactions: false,
      locale: "zh-CN",
      createSession(id): FeishuSessionHost {
        sessionId = id;
        return {
          subscribe: () => () => {},
          abort() {},
          async run(input) {
            const text = extractText(input);
            prompts.push(text);
            if (prompts.length === 1) {
              return { text: "**Step 1**\nPick one.\nOptions: Phase 2 | Revise", stopReason: "completed" };
            }
            if (prompts.length === 2) {
              await secondTurn.promise;
              return { text: "**Step 2**\nFollow-up.\nOptions: Ship | Pause", stopReason: "completed" };
            }
            return { text: "**Done**\nAll set.", stopReason: "completed" };
          },
        };
      },
    });

    await bridge.handleMessage({ chatId: "oc_1", messageId: "om_u1", senderId: "ou_a", text: "start" });
    expect(sentIds).toHaveLength(1);
    const card1Id = sentIds[0]!;

    const clickPayload = (actorId: string, label: string, cardMessageId = card1Id, eventId = "ev_1") => ({
      header: { event_type: "card.action.trigger", event_id: eventId },
      event: {
        context: { open_chat_id: "oc_1", open_message_id: cardMessageId },
        operator: { open_id: actorId },
        action: { value: { kind: "reply_option", sessionId, label } },
      },
    });

    const p1 = bridge.handleCardCallback(clickPayload("ou_a", "Phase 2", card1Id, "ev_1"));
    const p2 = bridge.handleCardCallback(clickPayload("ou_b", "Revise", card1Id, "ev_2"));
    const p3 = bridge.handleCardCallback(clickPayload("ou_a", "Phase 2", card1Id, "ev_3"));

    // Concurrent clicks are rejected immediately even while patchCard is still in flight.
    expect((await p2).toast).toEqual({ type: "error", content: "该选项已提交，请勿重复点击" });
    expect((await p3).toast).toEqual({ type: "error", content: "该选项已提交，请勿重复点击" });
    expect(patched).toHaveLength(1);
    expect(patched[0]!.id).toBe(card1Id);

    patchGate.resolve();
    // First click resolves before the second turn completes.
    expect((await p1).toast).toEqual({ type: "info", content: "Action received" });
    expect(prompts).toEqual(["start", "Phase 2"]);

    const locked1 = optionButtons(patched[0]!.card);
    expect(locked1[0]).toMatchObject({ disabled: true, type: "primary", text: { content: "✓ Phase 2" }, disabled_tips: { content: "已选择" } });
    expect(locked1[1]).toMatchObject({ disabled: true, type: "default", text: { content: "Revise" }, disabled_tips: { content: "已选择" } });

    // Finish turn 2 -> Card 2 in the SAME session remains independently clickable.
    secondTurn.resolve();
    await bridge.waitForBackgroundTasks();
    expect(sentIds).toHaveLength(2);
    const card2Id = sentIds[1]!;
    expect((await bridge.handleCardCallback(clickPayload("ou_b", "Pause", card2Id, "ev_4"))).toast.type).toBe("info");
    await bridge.waitForBackgroundTasks();

    expect(prompts).toEqual(["start", "Phase 2", "Pause"]);
    expect(patched).toHaveLength(2);
    expect(patched[1]!.id).toBe(card2Id);
    const locked2 = optionButtons(patched[1]!.card);
    expect(locked2[0]).toMatchObject({ disabled: true, type: "default", text: { content: "Ship" } });
    expect(locked2[1]).toMatchObject({ disabled: true, type: "primary", text: { content: "✓ Pause" } });
  });

  it("never allows re-execution when patchCard rejects or throws synchronously", async () => {
    for (const mode of ["reject", "throw"] as const) {
      const prompts: string[] = [];
      const errors: unknown[] = [];
      let sessionId = "";
      let cardId = "";
      const messenger: FeishuMessenger = {
        sendCard: vi.fn(async () => { cardId = "om_fail"; return cardId; }),
        replyCard: vi.fn(async () => { cardId = "om_fail"; return cardId; }),
        patchCard: vi.fn(() => {
          if (mode === "throw") throw new Error("sync patch boom");
          return Promise.reject(new Error("async patch boom"));
        }),
      };
      const bridge = new FeishuSessionBridge({
        messenger,
        gate: new ApprovalGate(),
        nativeCot: false,
        reactions: false,
        onError: e => errors.push(e),
        createSession(id): FeishuSessionHost {
          sessionId = id;
          return {
            subscribe: () => () => {},
            abort() {},
            async run(input) {
              const text = extractText(input);
              prompts.push(text);
              return { text: prompts.length === 1 ? "**Pick**\nOptions: A | B" : "**Ok**", stopReason: "completed" };
            },
          };
        },
      });

      await bridge.handleMessage({ chatId: "oc_f", messageId: "om_1", senderId: "ou_1", text: "go" });
      const payload = (label: string) => ({
        chat_id: "oc_f",
        open_message_id: cardId,
        operator: { open_id: "ou_1" },
        action: { value: { kind: "reply_option", sessionId, label } },
      });

      expect((await bridge.handleCardCallback(payload("A"))).toast).toEqual({ type: "info", content: "Action received" });
      expect((await bridge.handleCardCallback(payload("B"))).toast).toEqual({ type: "error", content: "Option already selected" });
      await bridge.waitForBackgroundTasks();

      expect(messenger.patchCard).toHaveBeenCalledOnce();
      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain("patch boom");
      expect(prompts).toEqual(["go", "A"]);
    }
  });

  it("does not lock the card on unauthorized clicks, and prevents cross-session card claiming", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-opt-lock-"));
    try {
      const store = new ChatBindingStore(path.join(dir, "chats.json"));
      store.set({
        chatId: "oc_g",
        wired: true,
        cwd: dir,
        requireMention: false,
        collaborators: ["ou_allowed"],
        sandboxMode: "best-effort",
      });
      const prompts: string[] = [];
      const sessions: string[] = [];
      let card1 = "";
      const messenger: FeishuMessenger = {
        sendCard: vi.fn(async () => "om_unused"),
        replyCard: vi.fn(async () => {
          const id = `om_g_${prompts.length}`;
          if (!card1) card1 = id;
          return id;
        }),
        patchCard: vi.fn(async () => {}),
      };
      const bridge = new FeishuSessionBridge({
        messenger,
        gate: new ApprovalGate(),
        nativeCot: false,
        reactions: false,
        wiring: { ownerIds: ["ou_owner"], store },
        createSession(id): FeishuSessionHost {
          sessions.push(id);
          return {
            subscribe: () => () => {},
            abort() {},
            async run(input) {
              prompts.push(extractText(input));
              return { text: prompts.length <= 2 ? "**Pick**\nOptions: Run | Skip" : "**Done**", stopReason: "completed" };
            },
          };
        },
      });

      await bridge.handleMessage({ chatId: "oc_g", chatType: "group", messageId: "om_t1", threadId: "omt_1", senderId: "ou_allowed", text: "t1" });
      await bridge.handleMessage({ chatId: "oc_g", chatType: "group", messageId: "om_t2", threadId: "omt_2", senderId: "ou_allowed", text: "t2" });
      expect(sessions).toHaveLength(2);

      // Unauthorized user cannot lock card1.
      const unauth = await bridge.handleCardCallback({
        chat_id: "oc_g",
        open_message_id: card1,
        operator: { open_id: "ou_stranger" },
        action: { value: { kind: "reply_option", sessionId: sessions[0], label: "Run" } },
      });
      expect(unauth.toast.type).toBe("error");
      expect(messenger.patchCard).not.toHaveBeenCalled();

      // Session mismatch cannot lock card1.
      const mismatch = await bridge.handleCardCallback({
        chat_id: "oc_g",
        open_message_id: card1,
        operator: { open_id: "ou_allowed" },
        action: { value: { kind: "reply_option", sessionId: sessions[1], label: "Run" } },
      });
      expect(mismatch.toast).toEqual({ type: "error", content: "Invalid action" });
      expect(messenger.patchCard).not.toHaveBeenCalled();

      // Authorized user on matching session succeeds.
      const ok = await bridge.handleCardCallback({
        chat_id: "oc_g",
        open_message_id: card1,
        operator: { open_id: "ou_allowed" },
        action: { value: { kind: "reply_option", sessionId: sessions[0], label: "Run" } },
      });
      expect(ok.toast.type).toBe("info");
      await bridge.waitForBackgroundTasks();
      expect(messenger.patchCard).toHaveBeenCalledOnce();
      expect(prompts).toEqual(["t1", "t2", "Run"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects callbacks without open_message_id and rejects redelivery after PATCH failure + restart while keeping new cards clickable", async () => {
    const enqueuedOptions: string[] = [];
    let patchCalls = 0;
    let cardSeq = 0;
    let lastCardId = "";
    const errors: unknown[] = [];
    const makeBridge = (failPatch: boolean) => {
      let sessionId = "";
      const messenger: FeishuMessenger = {
        sendCard: vi.fn(async () => (lastCardId = `om_restart_${++cardSeq}`)),
        replyCard: vi.fn(async () => (lastCardId = `om_restart_${++cardSeq}`)),
        patchCard: vi.fn(async () => {
          patchCalls += 1;
          if (failPatch) throw new Error("patch unavailable");
        }),
      };
      const bridge = new FeishuSessionBridge({
        messenger,
        gate: new ApprovalGate(),
        nativeCot: false,
        reactions: false,
        locale: "zh-CN",
        onError: e => errors.push(e),
        createSession(id): FeishuSessionHost {
          sessionId = id;
          return {
            subscribe: () => () => {},
            abort() {},
            async run(input) {
              const text = extractText(input);
              if (text.startsWith("opt:")) enqueuedOptions.push(text);
              if (text === "init-1") return { text: "**Step 1**\nOptions: opt:A | opt:B", stopReason: "completed" };
              if (text === "init-2") return { text: "**Step 2**\nOptions: opt:C | opt:D", stopReason: "completed" };
              return { text: "**Done**", stopReason: "completed" };
            },
          };
        },
      });
      return { bridge, messenger, getSessionId: () => sessionId };
    };

    // Instance 1: PATCH fails; concurrent clicks only enqueue once.
    const first = makeBridge(true);
    await first.bridge.handleMessage({ chatId: "oc_r", messageId: "om_u1", senderId: "ou_1", text: "init-1" });
    const oldCardId = lastCardId;
    const missingId = await first.bridge.handleCardCallback({
      chat_id: "oc_r",
      operator: { open_id: "ou_1" },
      action: { value: { kind: "reply_option", sessionId: first.getSessionId(), label: "opt:A" } },
    });
    expect(missingId.toast).toEqual({ type: "error", content: "无法确认选项所属卡片，请直接回复" });

    const [c1, c2] = await Promise.all([
      first.bridge.handleCardCallback({
        chat_id: "oc_r",
        open_message_id: oldCardId,
        operator: { open_id: "ou_1" },
        action: { value: { kind: "reply_option", sessionId: first.getSessionId(), label: "opt:A" } },
      }),
      first.bridge.handleCardCallback({
        chat_id: "oc_r",
        open_message_id: oldCardId,
        operator: { open_id: "ou_1" },
        action: { value: { kind: "reply_option", sessionId: first.getSessionId(), label: "opt:B" } },
      }),
    ]);
    await first.bridge.waitForBackgroundTasks();
    expect(c1.toast).toEqual({ type: "info", content: "Action received" });
    expect(c2.toast).toEqual({ type: "error", content: "该选项已提交，请勿重复点击" });
    expect(patchCalls).toBe(1);
    expect(enqueuedOptions).toEqual(["opt:A"]);
    expect(errors).toHaveLength(1);

    // Instance 2 simulates hot reload / restart (empty FeishuOptionCardLock).
    const second = makeBridge(false);
    await second.bridge.handleMessage({ chatId: "oc_r", messageId: "om_u2", senderId: "ou_1", text: "init-2" });
    const newCardId = lastCardId;

    // Redelivering the old card MUST fail closed without patching or enqueueing.
    const replay = await second.bridge.handleCardCallback({
      chat_id: "oc_r",
      open_message_id: oldCardId,
      operator: { open_id: "ou_1" },
      action: { value: { kind: "reply_option", sessionId: second.getSessionId(), label: "opt:A" } },
    });
    expect(replay.toast).toEqual({ type: "error", content: "选项已过期，请直接回复" });
    expect(patchCalls).toBe(1);
    expect(enqueuedOptions).toEqual(["opt:A"]);

    // New card emitted by Instance 2 remains independently selectable.
    const fresh = await second.bridge.handleCardCallback({
      chat_id: "oc_r",
      open_message_id: newCardId,
      operator: { open_id: "ou_1" },
      action: { value: { kind: "reply_option", sessionId: second.getSessionId(), label: "opt:C" } },
    });
    await second.bridge.waitForBackgroundTasks();
    expect(fresh.toast).toEqual({ type: "info", content: "Action received" });
    expect(patchCalls).toBe(2);
    expect(enqueuedOptions).toEqual(["opt:A", "opt:C"]);
  });

  it("deduplicates redelivered card callbacks via LarkCliEventSource with distinct event_ids", async () => {
    let emitEvent!: (key: "im.message.receive_v1" | "card.action.trigger", payload: unknown) => void;
    const prompts: string[] = [];
    let sessionId = "";
    const messenger: FeishuMessenger = {
      sendCard: vi.fn(async () => "om_evt_card"),
      replyCard: vi.fn(async () => "om_evt_card"),
      patchCard: vi.fn(async () => {}),
    };
    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      nativeCot: false,
      reactions: false,
      createSession(id): FeishuSessionHost {
        sessionId = id;
        return {
          subscribe: () => () => {},
          abort() {},
          async run(input) {
            prompts.push(extractText(input));
            return { text: prompts.length === 1 ? "**Choose**\nOptions: Yes | No" : "**Done**", stopReason: "completed" };
          },
        };
      },
    });
    const source = new LarkCliEventSource({
      authorize: () => true,
      subscribe(cbs) { emitEvent = cbs.event; cbs.ready(); return () => {}; },
    });
    bridge.attachEventSource(source);
    try {
      await bridge.handleMessage({ chatId: "oc_ev", messageId: "om_m1", senderId: "ou_1", text: "ask" });
      for (const eventId of ["ev_r1", "ev_r2"]) {
        emitEvent("card.action.trigger", {
          header: { event_type: "card.action.trigger" },
          event: {
            event_id: eventId,
            context: { open_chat_id: "oc_ev", open_message_id: "om_evt_card" },
            operator: { open_id: "ou_1" },
            action: { value: JSON.stringify({ kind: "reply_option", sessionId, label: "Yes" }) },
          },
        });
      }
      await bridge.waitForBackgroundTasks();
      expect(messenger.patchCard).toHaveBeenCalledOnce();
      expect(prompts).toEqual(["ask", "Yes"]);
    } finally {
      bridge.stop();
    }
  });

  it("does not double-prefix checkmarks and clips long selected labels cleanly", () => {
    const longLabel = "A".repeat(158) + "🚀";
    const card = makeRichOptionCard("s1", ["✓ Already", longLabel]);
    const lockedLong = lockFeishuOptionCard(card, { label: longLabel });
    const btnsLong = optionButtons(lockedLong);
    const content = String((btnsLong[1]!.text as { content: string }).content);
    expect(content.startsWith("✓ ")).toBe(true);
    expect(content.length).toBeLessThanOrEqual(160);
    expect(content).not.toMatch(/[\uD800-\uDBFF]$/);

    const lockedChecked = lockFeishuOptionCard(card, { label: "✓ Already" });
    const btnsChecked = optionButtons(lockedChecked);
    expect((btnsChecked[0]!.text as { content: string }).content).toBe("✓ Already");
  });

  it("persists reply_option cards across hot reload/restart, enforces auth before claim, and prevents replay", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-opt-persist-"));
    try {
      const statePath = path.join(dir, "feishu-anchors.json");
      const optionsPath = `${statePath}.options.json`;
      const bindingsPath = path.join(dir, "chats.json");
      const store = new ChatBindingStore({ filePath: bindingsPath });
      store.set({
        chatId: "oc_grp",
        wired: true,
        cwd: dir,
        profile: "dev",
        requireMention: true,
        collaborators: ["ou_allowed"],
        sandboxMode: "off",
      });

      const createdSessions: string[] = [];
      const enqueued: Array<{ sessionId: string; text: string }> = [];
      const replyAnchors: string[] = [];
      const errors: unknown[] = [];
      let patchCalls = 0;
      let cardSeq = 0;

      const makeBridge = (failPatch: boolean) => {
        const messenger: FeishuMessenger = {
          sendCard: vi.fn(async () => `om_card_${++cardSeq}`),
          replyCard: vi.fn(async (anchor: string) => {
            replyAnchors.push(anchor);
            return `om_card_${++cardSeq}`;
          }),
          patchCard: vi.fn(async () => {
            patchCalls += 1;
            if (failPatch) throw new Error("patch unavailable");
          }),
        };
        return new FeishuSessionBridge({
          messenger,
          gate: new ApprovalGate(),
          statePath,
          nativeCot: false,
          reactions: false,
          replyInThread: true,
          locale: "zh-CN",
          wiring: {
            store: new ChatBindingStore({ filePath: bindingsPath }),
            ownerIds: ["ou_owner"],
            defaultCwd: dir,
          },
          onError: e => errors.push(e),
          createSession(id): FeishuSessionHost {
            createdSessions.push(id);
            return {
              subscribe: () => () => {},
              abort() {},
              async run(input) {
                const text = extractText(input);
                enqueued.push({ sessionId: id, text });
                if (text === "ask") return { text: "**Confirm**\nOptions: opt:Merge | opt:Hold", stopReason: "completed" };
                return { text: "**Merged**", stopReason: "completed" };
              },
            };
          },
        });
      };

      // Instance 1 sends an option card in a group thread.
      const first = makeBridge(false);
      await first.handleMessage({
        chatId: "oc_grp",
        chatType: "group",
        messageId: "om_root",
        threadId: "omt_thread_1",
        senderId: "ou_owner",
        senderType: "user",
        text: "ask",
        mentioned: true,
      });
      const cardId = `om_card_${cardSeq}`;
      const originalSessionId = createdSessions[0]!;
      expect(fs.existsSync(optionsPath)).toBe(true);
      expect(fs.statSync(optionsPath).mode & 0o777).toBe(0o600);
      first.stop();

      // Instance 2 simulates a hot reload (empty in-memory sessions Map, loads persisted option cards).
      createdSessions.length = 0;
      replyAnchors.length = 0;
      const second = makeBridge(true);

      // 1. Forged sessionId fails closed without claiming or creating a session.
      const forged = await second.handleCardCallback({
        chat_id: "oc_grp",
        open_message_id: cardId,
        operator: { open_id: "ou_owner" },
        action: { value: { kind: "reply_option", sessionId: "im_forged", label: "opt:Merge" } },
      });
      expect(forged.toast).toEqual({ type: "error", content: "Session unavailable" });
      expect(createdSessions).toEqual([]);
      expect(patchCalls).toBe(0);

      // 2. Wrong chat_id fails closed without claiming or creating a session.
      const wrongChat = await second.handleCardCallback({
        chat_id: "oc_other",
        open_message_id: cardId,
        operator: { open_id: "ou_owner" },
        action: { value: { kind: "reply_option", sessionId: originalSessionId, label: "opt:Merge" } },
      });
      expect(wrongChat.toast).toEqual({ type: "error", content: "Wrong chat" });
      expect(createdSessions).toEqual([]);
      expect(patchCalls).toBe(0);

      // 3. Unauthorized actor fails closed without claiming or creating a session.
      const unauth = await second.handleCardCallback({
        chat_id: "oc_grp",
        open_message_id: cardId,
        operator: { open_id: "ou_stranger" },
        action: { value: { kind: "reply_option", sessionId: originalSessionId, label: "opt:Merge" } },
      });
      expect(unauth.toast).toEqual({ type: "error", content: "Not authorized in this chat" });
      expect(createdSessions).toEqual([]);
      expect(patchCalls).toBe(0);

      // 4. Authorized click after hot reload restores the original session and thread,
      //    claims persistently even though patchCard throws.
      const ok = await second.handleCardCallback({
        chat_id: "oc_grp",
        open_message_id: cardId,
        operator: { open_id: "ou_allowed" },
        action: { value: { kind: "reply_option", sessionId: originalSessionId, label: "opt:Merge" } },
      });
      await second.waitForBackgroundTasks();
      expect(ok.toast).toEqual({ type: "info", content: "Action received" });
      expect(createdSessions).toEqual([originalSessionId]);
      expect(enqueued.at(-1)).toEqual({ sessionId: originalSessionId, text: "opt:Merge" });
      expect(replyAnchors).toEqual(["om_root"]);
      expect(patchCalls).toBe(1);
      expect(errors).toHaveLength(1);
      second.stop();

      // 5. Instance 3 simulates a cold restart after claimed click whose PATCH failed:
      //    redelivery MUST still reject as already selected without patching or enqueueing.
      createdSessions.length = 0;
      const third = makeBridge(false);
      const replay = await third.handleCardCallback({
        chat_id: "oc_grp",
        open_message_id: cardId,
        operator: { open_id: "ou_owner" },
        action: { value: { kind: "reply_option", sessionId: originalSessionId, label: "opt:Hold" } },
      });
      expect(replay.toast).toEqual({ type: "error", content: "该选项已提交，请勿重复点击" });
      expect(createdSessions).toEqual([]);
      expect(patchCalls).toBe(1);
      expect(enqueued.filter(e => e.text.startsWith("opt:"))).toHaveLength(1);
      third.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("degrades safely on corrupt persisted state and fails closed for legacy metadata-less cards", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-opt-corrupt-"));
    try {
      const statePath = path.join(dir, "anchors.json");
      const optionsPath = `${statePath}.options.json`;
      fs.writeFileSync(optionsPath, "{not valid json", "utf-8");
      const errors: unknown[] = [];
      const lock = new FeishuOptionCardLock(optionsPath, e => errors.push(e));
      expect(errors).toHaveLength(1);
      expect(lock.peek("om_x")).toBeUndefined();

      // Legacy entry without chatId must not allow restoring a missing session.
      const card = makeRichOptionCard("im_legacy", ["Yes", "No"]);
      lock.record("om_legacy", "im_legacy", card);
      const bridge = new FeishuSessionBridge({
        messenger: { sendCard: vi.fn(async () => "x"), replyCard: vi.fn(async () => "y"), patchCard: vi.fn(async () => {}) },
        gate: new ApprovalGate(),
        statePath,
        nativeCot: false,
        reactions: false,
        createSession: () => ({ subscribe: () => () => {}, abort() {}, async run() { return { text: "ok", stopReason: "completed" }; } }),
      });
      const res = await bridge.handleCardCallback({
        chat_id: "oc_any",
        open_message_id: "om_legacy",
        operator: { open_id: "ou_1" },
        action: { value: { kind: "reply_option", sessionId: "im_legacy", label: "Yes" } },
      });
      expect(res.toast).toEqual({ type: "error", content: "Session unavailable" });
      bridge.stop();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
