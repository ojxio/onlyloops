import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { ApprovalGate, FeishuSessionBridge, LarkCliEventSource, type FeishuMessage } from "../src/index.js";
import * as parser from "../src/modules/protocol-im/peer-message.js";
import * as anchors from "../src/modules/protocol-im/feishu-anchors.js";
import { FeishuInbox } from "../src/modules/protocol-im/feishu-inbox.js";

afterEach(() => vi.restoreAllMocks());

function fixture(botIds = ["self"]) {
  const child = () => Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
  });
  const stream = child();
  const onEvent = vi.fn(), onError = vi.fn(), sendCard = vi.fn(async () => "card");
  const source = new LarkCliEventSource({ botIds, onEvent, onError, authorize: () => true,
    spawn: vi.fn().mockReturnValueOnce(stream).mockReturnValueOnce(child()),
  });
  const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(), requireMention: false,
    messenger: { sendCard, replyCard: sendCard, async patchCard() {} },
    createSession: () => ({ subscribe: () => () => {}, abort() {}, async run() { throw Error("unexpected turn"); } }),
  });
  const send = (chat_id: string, message_id: string, content = "/model", mentions: unknown[] = []) => {
    stream.stdout.write(JSON.stringify({ chat_id, message_id, sender_id: "user", sender_type: "user", chat_type: "group",
      message_type: "text", content, mentions }) + "\n");
  };
  return { source, bridge, send, onEvent, onError, sendCard };
}

it("shares one admission and claim across the attached source and direct calls in either order", async () => {
  const { source, bridge, send, onEvent, onError, sendCard } = fixture();
  const decide = vi.spyOn(anchors, "isFeishuAddressedElsewhere");
  const parse = vi.spyOn(parser, "parseFeishuInboundEvent");
  const admit = vi.spyOn(FeishuInbox.prototype, "admit");
  bridge.attachEventSource(source);
  try {
    send("a", "first");
    expect(admit).toHaveBeenCalledOnce();
    expect(decide).toHaveBeenCalledOnce();
    send("a", "first");
    const direct = (messageId?: string) => bridge.handleMessage({ chatId: "a", messageId, senderType: "user", text: "/model" });
    expect(await direct("first")).toEqual({ status: "ignored", reason: "duplicate" });
    const pending = direct("next");
    send("a", "next");
    send("b", "first");
    expect(await pending).toMatchObject({ status: "command" });
    await bridge.waitForBackgroundTasks();
    expect(parse).toHaveBeenCalledTimes(2);
    expect(decide).toHaveBeenCalledTimes(3);
    expect(onEvent).toHaveBeenCalledTimes(4);
    expect(sendCard).toHaveBeenCalledTimes(3);
    await Promise.all([direct(), direct()]);
    expect(sendCard).toHaveBeenCalledTimes(5);
    expect(onError).not.toHaveBeenCalled();
  } finally { source.stop(); }
});

it("keeps raw observation, rejects foreign commands at both inputs and forwards a host delivery without reclassification", async () => {
  const { source, bridge, send, onEvent, onError, sendCard } = fixture();
  const decide = vi.spyOn(anchors, "isFeishuAddressedElsewhere");
  const host = vi.fn((msg: FeishuMessage) => bridge.handleMessage(msg));
  source.start({ handleMessage: host, handleCardCallback: vi.fn() });
  try {
    const mentions = [{ key: "@_user_1", id: "other", name: "Other" }];
    for (const text of ["/stop", "/wire unwire", "/line unwire", "/model"]) {
      const rawText = `@_user_1 ${text}`;
      send("a", text, rawText, mentions);
      expect(await bridge.handleMessage({ chatId: "a", messageId: `direct-${text}`, text, rawText, mentions }))
        .toEqual({ status: "ignored", reason: "addressed_elsewhere" });
    }
    expect(onEvent).toHaveBeenCalledTimes(4);
    expect(host).not.toHaveBeenCalled();
    expect(sendCard).not.toHaveBeenCalled();
    decide.mockClear();
    send("a", "ok");
    send("a", "ok");
    await host.mock.results[0]?.value;
    expect(onEvent).toHaveBeenCalledTimes(6);
    expect(host).toHaveBeenCalledOnce();
    expect(decide).toHaveBeenCalledOnce();
    expect(sendCard).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  } finally { source.stop(); }
});

it("never treats an arbitrary mention as self when the host lacks bot IDs", () => {
  const { source, send, onEvent, onError } = fixture([]);
  const handleMessage = vi.fn();
  source.start({ handleMessage, handleCardCallback: vi.fn() });
  try {
    send("a", "unknown", "@_user_1 /stop", [{ key: "@_user_1", id: "other" }]);
    expect(onEvent).toHaveBeenCalledOnce();
    expect(handleMessage).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  } finally { source.stop(); }
});
