import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { renderFeishuFinalCard, TurnSnapshotTracker, ApprovalGate, FeishuMentionDirectory, FeishuSessionBridge, type FeishuCard, type FeishuSessionHost } from "../src/modules/protocol-im/index.js";

describe("FeishuMentionDirectory built-in persistence and outbound resolution", () => {
  it("loads existing participants.json with aliases, observes unmentioned group events, and resolves outbound card mentions automatically", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-mentions-"));
    const mentionsPath = path.join(tmpDir, "participants.json");
    try {
      fs.writeFileSync(
        mentionsPath,
        JSON.stringify({
          version: 1,
          chats: {
            oc_dev: [
              { id: "ou_helper", name: "Helper Bot", aliases: ["Helper"], kind: "agent" },
            ],
          },
        }),
        "utf-8",
      );

      const sent: FeishuCard[] = [];
      const messenger = {
        sendCard: vi.fn(async (_chat: string, card: FeishuCard) => { sent.push(card); return `om_c_${sent.length}`; }),
        patchCard: vi.fn(async () => {}),
        replyCard: vi.fn(async (_id: string, card: FeishuCard) => { sent.push(card); return `om_r_${sent.length}`; }),
      };

      const bridge = new FeishuSessionBridge({
        messenger,
        gate: new ApprovalGate(),
        mentionsPath,
        createSession(): FeishuSessionHost {
          return {
            subscribe: () => () => {},
            abort() {},
            async run() {
              return { text: "@Helper Bot 和 @Alice 已核对通过。", stopReason: "completed" };
            },
          };
        },
      });

      // Even an ignored unmentioned group message teaches the mention directory about @Alice.
      await bridge.handleMessage({
        chatId: "oc_dev",
        chatType: "group",
        messageId: "om_chatter",
        mentioned: false,
        mentions: [{ key: "@_user_1", id: "ou_alice", name: "Alice" }],
        rawText: "@_user_1 lunch?",
        text: "lunch?",
        senderId: "ou_bob",
      });

      // Next turn resolves both persisted @Helper Bot and newly observed @Alice without any external resolveMentions callback!
      await bridge.handleMessage({
        chatId: "oc_dev",
        chatType: "group",
        messageId: "om_task",
        mentioned: true,
        text: "approve PR",
        senderId: "ou_bob",
      });
      const finalCardJson = JSON.stringify(sent[sent.length - 1]);
      expect(finalCardJson).toContain("<at id=ou_helper></at>");
      expect(finalCardJson).toContain("<at id=ou_alice></at>");

      // Reload from disk and verify persistence preserved existing aliases and added Alice.
      expect(fs.statSync(mentionsPath).mode & 0o777).toBe(0o600);
      const reloaded = new FeishuMentionDirectory(mentionsPath);
      const resolved = reloaded.resolveMentions("oc_dev");
      expect(resolved).toEqual(
        expect.arrayContaining([
          { id: "ou_helper", name: "Helper Bot" },
          { id: "ou_helper", name: "Helper" },
          { id: "ou_alice", name: "Alice" },
        ]),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("isolates chats while retaining colliding names for matching", () => {
    const dir = new FeishuMentionDirectory();
    dir.observeMentions("one", [{ id: "ou_a", name: "Alex" }, { id: "ou_b", name: "Alex" }]);
    dir.observeMentions("two", [{ id: "ou_c", name: "Alex" }]);
    expect(dir.resolveMentions("one").map(m => m.id)).toEqual(["ou_a", "ou_b"]);
    expect(dir.resolveMentions("two")).toEqual([{ id: "ou_c", name: "Alex" }]);
  });
});

it.each([["小王", "小"], ["Alex Wang", "Alex"]])("keeps ambiguous @%s literal without notifying a shorter alias", async (name, alias) => {
  const dir = new FeishuMentionDirectory();
  dir.observeMentions("chat", [{ id: "ou_a", name }, { id: "ou_b", name }]);
  dir.observe("chat", { id: "ou_c", name: "Carol", aliases: [alias] });
  const snapshot = new TurnSnapshotTracker("test").snapshot;
  const render = (text: string, mentions = dir.resolveMentions("chat")) =>
    JSON.stringify(renderFeishuFinalCard(snapshot, text, { mentions }));
  const literal = render(`@${name} 你好`);
  expect(literal).toContain(`@${name} 你好`);
  expect(literal).not.toContain("<at id=");
  expect(render(`@${alias} 你好`)).toContain("<at id=ou_c></at>");
  const explicit = await dir.forCard("chat", { resolveMentions: () => [{ name, id: "ou_b" }] });
  expect(render(`@${name} 你好`, explicit)).toContain("<at id=ou_b></at>");
});

it.each(["👍", "、请看", "abc"].flatMap(suffix => [true, false].map(ambiguous => ({ suffix, ambiguous }))))(
  "never retries a shorter alias after $suffix (ambiguous: $ambiguous)", ({ suffix, ambiguous }) => {
    const dir = new FeishuMentionDirectory();
    dir.observeMentions("chat", [{ id: "ou_a", name: "小王" }, { id: "ou_c", name: "小" }]);
    const snapshot = new TurnSnapshotTracker("test").snapshot;
    const text = `@小王${suffix} @小 你好`;
    if (ambiguous) dir.observe("chat", { id: "ou_b", name: "小王" });
    const card = renderFeishuFinalCard(snapshot, text, { mentions: dir.resolveMentions("chat") });
    expect(JSON.stringify(card)).toContain(`@小王${suffix} <at id=ou_c></at> 你好`);
  });
