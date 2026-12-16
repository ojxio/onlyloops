import { currentText, envelope } from "./feishu-input.js";
import { describe, expect, it, vi } from "vitest";
import {
  ApprovalGate, FeishuSessionBridge, classifyFeishuMessageKind, isFeishuAddressedElsewhere,
  isSupportedFeishuInboundKind, parseFeishuInboundEvent, type FeishuSessionHost,
} from "../src/modules/protocol-im/index.js";
import type { UserPromptInput } from "../src/core/types.js";

describe("Feishu single-source inbound parsing & kind classification", () => {
  it("classifies Feishu message kinds exhaustively", () => {
    expect(classifyFeishuMessageKind("text")).toBe("text");
    expect(classifyFeishuMessageKind("post")).toBe("post");
    expect(classifyFeishuMessageKind("image")).toBe("image");
    expect(classifyFeishuMessageKind("interactive")).toBe("interactive");
    expect(classifyFeishuMessageKind("audio")).toBe("audio");
    expect(classifyFeishuMessageKind("file")).toBe("file");
    expect(classifyFeishuMessageKind("merge_forward")).toBe("merge_forward");
    expect(classifyFeishuMessageKind("custom_weird_type")).toBe("unknown");
    expect(classifyFeishuMessageKind(undefined)).toBe("unknown");

    expect(isSupportedFeishuInboundKind("text")).toBe(true);
    expect(isSupportedFeishuInboundKind("post")).toBe(true);
    expect(isSupportedFeishuInboundKind("image")).toBe(true);
    expect(isSupportedFeishuInboundKind("interactive")).toBe(true);
    expect(isSupportedFeishuInboundKind("audio")).toBe(false);
    expect(isSupportedFeishuInboundKind("unknown")).toBe(false);
  });

  it("extracts leadingMentions from raw @_user_N keys and post at nodes without matching mid-sentence mentions", () => {
    const leadingText = parseFeishuInboundEvent({
      chat_id: "oc_1",
      message_id: "om_1",
      sender_id: "ou_user",
      message_type: "text",
      content: JSON.stringify({ text: "\u200b@_user_1 please review" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_other" }, name: "OtherBot" }],
    });
    expect(leadingText?.leadingMentions).toEqual([{ key: "@_user_1", id: "ou_other", name: "OtherBot" }]);
    expect(isFeishuAddressedElsewhere(leadingText!.rawText, leadingText!.mentions, leadingText!.leadingMentions)).toBe(true);

    const midSentence = parseFeishuInboundEvent({
      chat_id: "oc_1",
      message_id: "om_2",
      sender_id: "ou_user",
      message_type: "text",
      content: JSON.stringify({ text: "check what @_user_1 said" }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_other" }, name: "OtherBot" }],
    });
    expect(midSentence?.leadingMentions).toEqual([]);
    expect(isFeishuAddressedElsewhere(midSentence!.rawText, midSentence!.mentions, midSentence!.leadingMentions)).toBe(false);

    const postLeading = parseFeishuInboundEvent({
      chat_id: "oc_1",
      message_id: "om_3",
      sender_id: "ou_user",
      message_type: "post",
      content: JSON.stringify({
        zh_cn: {
          title: "",
          content: [[
            { tag: "at", user_id: "ou_other", user_name: "OtherBot" },
            { tag: "text", text: " check this" },
            { tag: "img", image_key: "img_123" },
          ]],
        },
      }),
    });
    expect(postLeading?.leadingMentions).toEqual([{ id: "ou_other", name: "OtherBot" }]);
    expect(postLeading?.imageKeys).toEqual(["img_123"]);
    expect(isFeishuAddressedElsewhere(postLeading!.rawText, postLeading!.mentions, postLeading!.leadingMentions)).toBe(true);
  });

  it("keeps post titles out of slash command dispatch while preserving full text for the model", async () => {
    const prompts: UserPromptInput[] = [];
    const aborted = vi.fn();
    const messenger = {
      sendCard: vi.fn(async () => "om_card"),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async () => "om_reply"),
    };
    const bridge = new FeishuSessionBridge({
      messenger,
      gate: new ApprovalGate(),
      createSession(): FeishuSessionHost {
        return {
          subscribe: () => () => {},
          abort: aborted,
          async run(input) {
            prompts.push(input);
            return { text: "handled as content", stopReason: "completed" };
          },
        };
      },
    });

    const parsed = parseFeishuInboundEvent({
      chat_id: "oc_1",
      chat_type: "group",
      message_id: "om_post_title_cmd",
      sender_id: "ou_user",
      message_type: "post",
      content: JSON.stringify({
        zh_cn: {
          title: "/stop",
          content: [],
        },
      }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_self" }, name: "Helper" }],
    });
    expect(parsed?.postTitle).toBe("/stop");
    expect(parsed?.commandText).toBe("");
    expect(parsed?.text).toBe("/stop");

    const outcome = await bridge.handleMessage({
      chatId: "oc_1",
      chatType: "group",
      senderType: "user", messageType: "post",
      messageId: "om_post_title_cmd",
      mentioned: true,
      text: parsed!.text,
      commandText: parsed!.commandText,
      senderId: "ou_user",
    });

    expect(outcome.status).toBe("dispatched");
    expect(aborted).not.toHaveBeenCalled();
    expect(prompts.map(currentText)).toEqual(["/stop"]);
  });

  it("preserves mention-only native post replies that quote a parent message", async () => {
    const prompts: UserPromptInput[] = [];
    const messenger = {
      sendCard: vi.fn(async () => "om_card"),
      patchCard: vi.fn(async () => {}),
      replyCard: vi.fn(async () => "om_reply"),
      getMessage: vi.fn(async (id: string) =>
        id === "om_parent_card" ? { messageId: id, text: "The change needs review" } : undefined,
      ),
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
            return { text: "reviewed", stopReason: "completed" };
          },
        };
      },
    });

    const parsed = parseFeishuInboundEvent({
      chat_id: "oc_1",
      chat_type: "group",
      message_id: "om_post_mention_only",
      parent_id: "om_parent_card",
      sender_id: "ou_user",
      message_type: "post",
      content: JSON.stringify({
        zh_cn: {
          title: "",
          content: [[{ tag: "at", user_id: "ou_self", user_name: "Helper" }]],
        },
      }),
      mentions: [{ key: "@_user_1", id: { open_id: "ou_self" }, name: "Helper" }],
    });
    expect(parsed?.text).toBe("");

    const outcome = await bridge.handleMessage({
      chatId: "oc_1",
      chatType: "group",
      senderType: "user", messageType: "post",
      messageId: "om_post_mention_only",
      parentId: "om_parent_card",
      mentioned: true,
      mentions: parsed!.mentions,
      leadingMentions: parsed!.leadingMentions,
      text: parsed!.text,
      senderId: "ou_user",
    });

    expect(outcome.status).toBe("dispatched");
    expect(envelope(prompts[0]).quote.text).toBe("The change needs review");
  });
});

const other = { key: "@_user_1", id: "ou_other", name: "Alex" };
const row = { sender_type: "user", chat_id: "oc_chat", sender_id: "ou_user", message_id: "om_one", msg_type: "text",
  updated: true, mentions: [{ ...other, id: { open_id: other.id } }], body: { content: '{"text":"@Alex ask @_user_1"}' } };

it.each([
  ["metadata update", row, "dispatched"],
  ["different text", { ...row, body: { content: '{"text":"@Alex ask @_user_1 tomorrow"}' } }, "ignored"],
  ["different target", { ...row, mentions: [{ ...other, id: "ou_new" }] }, "ignored"],
  ["different kind", { ...row, msg_type: "post" }, "ignored"],
  ["deleted", { ...row, deleted: true }, "ignored"],
  ["leading key", { ...row, body: { content: '{"text":"@_user_1 ask @Alex"}' } }, "ignored"],
] as const)("checks compact mention positions against the received revision (%s)", async (_, fetched, expected) => {
  const run = vi.fn(async () => ({ text: "ok", stopReason: "completed" as const }));
  const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(), requireMention: false,
    messenger: { async sendCard() { return "card"; }, async replyCard() { return "reply"; }, async patchCard() {},
      async getInboundSnapshot() { return parseFeishuInboundEvent(fetched); } },
    createSession: () => ({ subscribe: () => () => {}, abort() {}, run }),
  });
  const outcome = await bridge.handleMessage({ chatId: "oc_chat", chatType: "group", senderId: "ou_user", messageId: "om_one",
    text: "ask @Alex", rawText: "@Alex ask @Alex", mentions: [other] });
  expect(outcome.status).toBe(expected);
  if (expected === "dispatched") expect(currentText(run.mock.calls[0]?.[0])).toBe("@Alex ask @Alex");
  else expect(run).not.toHaveBeenCalled();
});

it("uses readable body content, preserves literal names and rejects empty card metadata", () => {
  const parsed = parseFeishuInboundEvent({ ...row, content: "" });
  expect(parsed?.text).toBe("@Alex ask @Alex");
  expect(parsed?.leadingMentions).toEqual([]);
  expect(parseFeishuInboundEvent({ ...row, msg_type: "interactive", content: '{"config":{}}' })?.peerMessage?.text).toBe("");
});

it("checks post titles for routing while dispatching only body commands", () => {
  const parsed = parseFeishuInboundEvent({ ...row, msg_type: "post", content: {
    title: "@_user_1 request", content: [[{ tag: "text", text: "/providers" }]],
  } });
  expect(parsed?.leadingMentions).toEqual([other]);
  expect(parsed?.commandText).toBe("/providers");
});

it("keeps other participants in mixed post mentions and never promotes their text to a command", () => {
  const self = { key: "@_user_2", id: "ou_self", name: "Helper" };
  const post = { ...row, msg_type: "post", mentions: [self, other], content: { content: [[
    { tag: "at", user_id: self.id, user_name: self.name }, { tag: "text", text: " " },
    { tag: "at", user_id: other.id, user_name: other.name }, { tag: "text", text: " /stop" },
  ]] } };
  const parsed = parseFeishuInboundEvent(post, new Set([self.id]));
  expect(parsed?.text).toBe("@Alex /stop");
  expect(parsed?.commandText).toBe("@Alex /stop");
});

it.each([
  ["same-name participant", "ou_self", true, "dispatched"],
  ["adjacent command", "ou_self", false, "command"],
  ["adjacent command after key", "@_user_2", false, "command"],
] as const)("dispatches native post mentions by identity (%s)", async (_, id, mixed, expected) => {
  const self = { key: "@_user_2", id: "ou_self", name: other.name };
  const at = (user_id: string) => ({ tag: "at", user_id, user_name: self.name });
  const parsed = parseFeishuInboundEvent({ ...row, msg_type: "post", mentions: mixed ? [self, other] : [self],
    content: { content: [[at(id), ...(mixed ? [{ tag: "text", text: " " }, at(other.id)] : []),
      { tag: "text", text: mixed ? " /stop" : "/stop" }]] },
  }, new Set([self.id]))!;
  const run = vi.fn(async () => ({ text: "ok", stopReason: "completed" as const }));
  const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(),
    messenger: { async sendCard() { return "card"; }, async replyCard() { return "reply"; }, async patchCard() {} },
    createSession: () => ({ subscribe: () => () => {}, abort() {}, run }),
  });
  const outcome = await bridge.handleMessage({ ...parsed, mentioned: true, messageType: "post", chatType: "group" });
  expect(outcome.status).toBe(expected);
  if (mixed) expect(currentText(run.mock.calls[0]?.[0])).toBe("@Alex /stop");
  else {
    expect(outcome).toMatchObject({ command: "/stop" });
    expect(run).not.toHaveBeenCalled();
  }
});
