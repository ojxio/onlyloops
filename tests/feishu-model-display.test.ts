import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ApprovalGate,
  ChatBindingStore,
  FeishuSessionBridge,
  renderFeishuFinalCard,
  type FeishuMessenger,
  type IMTurnSnapshot,
} from "../src/index.js";

function makeSnapshot(overrides: Partial<IMTurnSnapshot> = {}): IMTurnSnapshot {
  return {
    sessionId: "s_1",
    title: "Result",
    status: "done",
    model: "provider/secret-model-v1",
    elapsedMs: 1200,
    toolCount: 2,
    latestText: "Done",
    diffs: [],
    artifacts: [],
    contextEdits: 0,
    ...overrides,
  };
}

function cardText(card: unknown): string {
  return JSON.stringify(card);
}

describe("Feishu model display toggle", () => {
  it("renders or hides the model in the final card footer cleanly", () => {
    const shown = cardText(renderFeishuFinalCard(makeSnapshot(), "All good"));
    expect(shown).toContain("provider/secret-model-v1");
    expect(shown).toContain("done · provider/secret-model-v1 · 1s · 2 tools");

    const hidden = cardText(renderFeishuFinalCard(makeSnapshot(), "All good", { showModel: false }));
    expect(hidden).not.toContain("provider/secret-model-v1");
    expect(hidden).toContain("done · 1s · 2 tools");
    expect(hidden).not.toContain("done ·  ·");
  });

  it("persists per-group /model-display, handles DM toggles, preserves via /wire, and honors host disable", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ol-model-display-"));
    try {
      const filePath = path.join(dir, "chats.json");
      new ChatBindingStore({ filePath }).set({
        chatId: "group",
        wired: true,
        cwd: dir,
        requireMention: true,
        collaborators: [],
        sandboxMode: "best-effort",
        nativeCot: false,
        model: "provider/secret-model-v1",
      });

      let failFirstCard = false;
      const messenger: FeishuMessenger = {
        sendCard: vi.fn(async () => "m1"),
        sendEphemeralCard: vi.fn(async () => "e1"),
        replyCard: vi.fn(async () => {
          if (failFirstCard) {
            failFirstCard = false;
            throw Object.assign(new Error("card rejected"), { code: 230099 });
          }
          return "m2";
        }),
        patchCard: vi.fn(async () => {}),
      };

      const start = (opts?: { showModel?: boolean; locale?: string }) => new FeishuSessionBridge({
        gate: new ApprovalGate(),
        messenger,
        locale: opts?.locale ?? "en",
        showModel: opts?.showModel,
        defaultModel: "provider/secret-model-v1",
        wiring: { store: new ChatBindingStore({ filePath }), ownerIds: ["owner"] },
        createSession: () => ({
          subscribe: () => () => {},
          abort() {},
          setRequestedModel() {},
          async run() {
            return { text: "Done", stopReason: "completed" };
          },
        }),
      });

      let bridge = start();
      const send = (chatId: string, text: string, messageId: string, senderId = "peer") => bridge.handleMessage({
        chatId,
        senderType: "user",
        chatType: chatId === "group" ? "group" : "p2p",
        senderId,
        mentioned: true,
        text,
        messageId,
        threadId: `thread-${messageId}`,
      });

      // Default is on.
      await send("group", "hi", "m_default");
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).toContain("provider/secret-model-v1");

      // Toggle off in group persists across restart and keeps other fields.
      expect(await send("group", "/model-display off", "m_off")).toMatchObject({ status: "command", command: "/model-display" });
      expect(new ChatBindingStore({ filePath }).get("group")).toMatchObject({
        showModel: false,
        nativeCot: false,
        model: "provider/secret-model-v1",
      });

      // Restart bridge and verify persisted state.
      bridge = start();
      await send("group", "/model-display", "m_status");
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).toContain("**off**");

      // Normal turn hides model in footer.
      vi.mocked(messenger.replyCard).mockClear();
      await send("group", "hello again", "m_hidden");
      expect(messenger.replyCard).toHaveBeenCalledOnce();
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).not.toContain("provider/secret-model-v1");
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).toContain("Done");

      // Fallback card also hides model when primary replyCard fails.
      vi.mocked(messenger.replyCard).mockClear();
      failFirstCard = true;
      await expect(send("group", "fallback turn", "m_fallback")).rejects.toThrow("card rejected");
      expect(messenger.replyCard).toHaveBeenCalledTimes(2);
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).not.toContain("provider/secret-model-v1");

      // /model does not collide with /model-display and still reports the configured model.
      vi.mocked(messenger.replyCard).mockClear();
      expect(await send("group", "/model", "m_model")).toMatchObject({ status: "command", command: "/model" });
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).toContain("provider/secret-model-v1");

      // Updating /wire inline preserves showModel: false.
      await send("group", "/wire sandbox=strict", "m_wire", "owner");
      expect(new ChatBindingStore({ filePath }).get("group")).toMatchObject({
        sandboxMode: "strict",
        showModel: false,
        nativeCot: false,
        model: "provider/secret-model-v1",
      });

      // DM toggle works in memory without polluting chats.json.
      vi.mocked(messenger.replyCard).mockClear();
      await send("dm", "/model provider/secret-model-v1", "m_dm_set");
      await send("dm", "/model-display off", "m_dm_off");
      await send("dm", "dm hidden", "m_dm_1");
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).not.toContain("provider/secret-model-v1");
      expect(new ChatBindingStore({ filePath }).get("dm")).toBeUndefined();
      await send("dm", "/model-display on", "m_dm_on");
      await send("dm", "dm shown", "m_dm_2");
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).toContain("provider/secret-model-v1");

      // Turn group back on.
      await send("group", "/model-display on", "m_on");
      await send("group", "hello shown", "m_shown");
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).toContain("provider/secret-model-v1");

      // Host-level showModel: false cannot be overridden by /model-display on.
      bridge = start({ showModel: false, locale: "zh-CN" });
      await send("group", "/model-display on", "m_host_off");
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).toContain("已禁用");
      vi.mocked(messenger.replyCard).mockClear();
      await send("group", "still hidden", "m_host_hidden");
      expect(cardText(messenger.replyCard.mock.calls.at(-1))).not.toContain("provider/secret-model-v1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
