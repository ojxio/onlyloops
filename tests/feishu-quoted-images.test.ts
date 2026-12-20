import { envelope } from "./feishu-input.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, describe, expect, it, vi } from "vitest";
import { ApprovalGate, FeishuSessionBridge, parseFeishuInboundEvent } from "../src/modules/protocol-im/index.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const explain = { history: [], quote: undefined, text: "explain" };
const image = { type: "input_image", image_url: `data:image/png;base64,${png}` };
const reply = { senderType: "user" as const, chatId: "chat", threadId: "thread", messageId: "reply", parentId: "parent", mentioned: true, text: "explain" };

function setup(kind = "image", chatId = "chat") {
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "fl-quote-"));
  onTestFinished(() => fs.rmSync(mediaDir, { recursive: true, force: true }));
  const prompts: unknown[] = [];
  function parts(input: string) {
    const { history, quote, operator_instruction } = envelope(input);
    return { history: history.fetched ? history.messages.map((m: { text: string }) => m.text) : [], quote: quote?.text, text: operator_instruction.text };
  }
  const parent = parseFeishuInboundEvent({
    message_id: "parent", chat_id: chatId, sender: { id: "author" }, msg_type: kind,
    body: { content: JSON.stringify(kind === "image" ? { image_key: "original" } : {
      content: [[{ tag: "text", text: "caption" }, { tag: "img", image_key: "original" }]],
    }) },
  });
  const downloadResource = vi.fn(async (_id: string, _key: string, _type: string, dest: string) => {
    fs.writeFileSync(dest, Buffer.from(png, "base64"));
    return dest;
  });
  const onError = vi.fn();
  const getInboundSnapshot = vi.fn(async () => parent);
  const bridge = new FeishuSessionBridge({
    mediaDir, gate: new ApprovalGate(), onError,
    messenger: {
      sendCard: async () => "card", replyCard: async () => "card", patchCard: async () => {},
      getInboundSnapshot, getMessage: async () => parent?.peerMessage,
      listThreadMessages: async () => parent?.peerMessage ? [parent.peerMessage] : [],
      downloadResource,
    },
    createSession: () => ({
      subscribe: () => () => {}, abort() {},
      async run(input) {
        prompts.push(typeof input === "string" ? parts(input) : input.map(part =>
          part.type === "input_text" ? parts(part.text) : part));
        return { text: "ok", stopReason: "completed" };
      },
    }),
  });
  return { bridge, prompts, downloadResource, onError, parent, getInboundSnapshot };
}

describe("Feishu quoted images", () => {
  it("delivers an image-only quote on a bare mention once per session", async () => {
    const { bridge, prompts, downloadResource } = setup();
    await bridge.handleMessage({ ...reply, text: "" });
    await bridge.handleMessage({ ...reply, messageId: "again" });
    expect(downloadResource.mock.calls.map(call => call.slice(0, 3))).toEqual([["parent", "original", "image"]]);
    expect(prompts).toEqual([[
      { ...explain, text: "", quote: "[Quoted images attached: 1/1]" }, image,
    ], explain]);
  });

  it("keeps a quoted post's caption once and loads its image before the reply's own image", async () => {
    const { bridge, prompts, downloadResource } = setup("post");
    await bridge.handleMessage({ ...reply, imageKeys: ["new"] });
    expect(downloadResource.mock.calls.map(call => call.slice(0, 2))).toEqual([["parent", "original"], ["reply", "new"]]);
    expect(prompts).toEqual([[
      { ...explain, quote: "caption\n[Quoted images attached: 1/1]" }, image, image,
    ]]);
  });

  it("preserves the image reference on failure and retries a later quote", async () => {
    const { bridge, prompts, downloadResource, onError } = setup("post");
    const error = new Error("unavailable");
    downloadResource.mockRejectedValueOnce(error);
    await bridge.handleMessage(reply);
    await bridge.handleMessage({ ...reply, messageId: "retry" });
    expect(onError).toHaveBeenCalledWith(error);
    expect(prompts[0]).toEqual({ ...explain, quote: "caption\n[Quoted images attached: 0/1]" });
    expect(prompts[1]).toContainEqual(image);
  });

  it("ignores snapshots from another chat", async () => {
    const { bridge, prompts, downloadResource } = setup("image", "elsewhere");
    await bridge.handleMessage(reply);
    expect(downloadResource).not.toHaveBeenCalled();
    expect(prompts).toEqual([explain]);
  });
});

it("delivers a quoted image once after thread history already supplied its caption", async () => {
  const { bridge, prompts, downloadResource } = setup("post");
  await bridge.handleMessage({ ...reply, parentId: undefined, messageId: "first", text: "hello" });
  await bridge.handleMessage(reply);
  await bridge.handleMessage({ ...reply, messageId: "again" });
  expect(prompts).toEqual([{ ...explain, history: ["caption"], text: "hello" }, [
    { ...explain, quote: "[Quoted images attached: 1/1]" }, image,
  ], explain]);
  expect(downloadResource).toHaveBeenCalledTimes(1);
});


it.each(["quote", "direct"])("retries only missing images after partial %s delivery", async source => {
  const { bridge, prompts, downloadResource, parent } = setup("post");
  const imageKeys = ["first", "second"];
  if (!parent) throw new Error("Missing post");
  parent.imageKeys = imageKeys;
  downloadResource.mockRejectedValueOnce(new Error("unavailable"));
  await bridge.handleMessage(source === "quote" ? reply : {
    ...reply, messageId: "parent", parentId: undefined, text: "caption", imageKeys,
  });
  await bridge.handleMessage({ ...reply, messageId: "retry" });
  await bridge.handleMessage({ ...reply, messageId: "again" });
  expect(downloadResource.mock.calls.map(call => call[1])).toEqual(["first", "second", "first"]);
  expect(prompts[1]).toEqual([
    { ...explain, quote: "[Quoted images attached: 1/1]" }, image,
  ]);
  expect(prompts[2]).toEqual(explain);
});

describe("Feishu rendered inbound images", () => {
  const direct = { senderType: "user" as const, chatId: "chat", senderId: "author", messageId: "parent", mentioned: true, text: "" };
  const post = { ...direct, messageType: "post" as const, text: "caption\n![Image](img_v3_a-b)" };

  it("recovers standalone images from empty event content", async () => {
    const { bridge, prompts, downloadResource } = setup();
    await bridge.handleMessage({ ...direct, messageType: "image" });
    expect(downloadResource.mock.calls[0]?.slice(0, 3)).toEqual(["parent", "original", "image"]);
    expect(prompts).toEqual([[{ ...explain, text: "" }, image]]);
  });

  it("only attaches images shared by the event and snapshot, preserving literal markers", async () => {
    const { bridge, prompts, parent, downloadResource } = setup("post");
    if (!parent) throw new Error("Missing snapshot");
    parent.imageKeys = ["img_v3_a-b", "img_new", "img_two"];
    await bridge.handleMessage({ ...post, text: `${post.text}\n![Image](img_two)![Image](img_literal)` });
    expect(downloadResource.mock.calls.map(call => call[1])).toEqual(["img_v3_a-b", "img_two"]);
    expect(prompts).toEqual([[{ ...explain, text: "caption\n\n![Image](img_literal)" }, image, image]]);
  });

  const pair = { ...post, threadId: reply.threadId, text: "first then second\n![Image](img_a)![Image](img_b)" };

  it("keeps event order when the snapshot reverses the images", async () => {
    const { bridge, parent, downloadResource } = setup("post");
    if (!parent) throw new Error("Missing snapshot");
    parent.imageKeys = ["img_b", "img_a"];
    await bridge.handleMessage(pair);
    expect(downloadResource.mock.calls.map(call => call[1])).toEqual(["img_a", "img_b"]);
  });

  it("delivers a snapshot-only image on the first explicit quote exactly once", async () => {
    const { bridge, prompts, parent, downloadResource } = setup("post");
    if (!parent) throw new Error("Missing snapshot");
    parent.imageKeys = ["img_a", "img_c"];
    await bridge.handleMessage(pair);
    expect(downloadResource.mock.calls.map(call => call[1])).toEqual(["img_a"]);
    await bridge.handleMessage(reply);
    await bridge.handleMessage({ ...reply, messageId: "again" });
    expect(downloadResource.mock.calls.map(call => call[1])).toEqual(["img_a", "img_c"]);
    expect(prompts[1]).toEqual([
      { ...explain, quote: "[Quoted images attached: 1/1]" }, image,
    ]);
    expect(prompts[2]).toEqual(explain);
  });

  it("keeps event text on lookup failure and rejects mismatched snapshots", async () => {
    const { bridge, prompts, downloadResource, getInboundSnapshot, onError } = setup("post");
    const error = new Error("offline");
    getInboundSnapshot.mockRejectedValueOnce(error);
    await bridge.handleMessage(post);
    await bridge.handleMessage({ ...post, messageId: "other" });
    expect(onError).toHaveBeenCalledWith(error);
    expect(downloadResource).not.toHaveBeenCalled();
    expect(prompts).toEqual([1, 2].map(() => ({ ...explain, text: post.text })));
  });

  it("skips lookups for text, ordinary posts and structured attachments", async () => {
    const { bridge, getInboundSnapshot } = setup("post");
    await bridge.handleMessage({ ...direct, text: post.text });
    await bridge.handleMessage({ ...post, messageId: "plain", text: "hello" });
    await bridge.handleMessage({ ...post, messageId: "structured", imageKeys: ["original"] });
    expect(getInboundSnapshot).not.toHaveBeenCalled();
  });
});
