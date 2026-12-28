import { currentText, envelope } from "./feishu-input.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ApprovalGate, FeishuOpenApiClient, renderFeishuFinalCard, createFeishuHistoryModule, createSandboxGuardModule, FeishuAnchorStore,
  FeishuHistoryPermissionError, FeishuSessionBridge, OnlyLoopsKernel, LarkCliMessenger,
  type FeishuMessenger, type ReadFeishuHistory,
} from "../src/index.js";
import { FeishuHistory } from "../src/modules/protocol-im/feishu-history.js";

const scope = { chatId: "chat" };
const row = (i: number) => ({ ...scope, messageId: `m${i}`, text: `message ${i}`, createdAtMs: i, senderId: "peer" });
function messenger(overrides: Partial<FeishuMessenger>): FeishuMessenger {
  return { sendCard: async () => "sent", replyCard: async () => "sent", patchCard: async () => {}, ...overrides };
}

describe("scoped Feishu history", () => {
  const snapshot = { sessionId: "session", turnId: "turn", title: "Review", startedAt: "", updatedAt: "",
    elapsedMs: 100, turns: 1, toolCount: 0, steps: [], diffs: [], artifacts: [], contextEdits: 0 };
  const legacyProgress = (status: string) => ({ schema: "2.0", body: { elements: [
    { tag: "markdown", element_id: "onlyloops_progress", content: status },
  ] } });
  const wire = (card: unknown) => ({ chat_id: "chat", message_id: "card", msg_type: "interactive", create_time: "1",
    sender: { id: "peer", sender_type: "app" }, body: { content: JSON.stringify(card) } });

  it.each(["running", "waiting approval"])("delivers Markdown quoting %s and subsequent edits once", async status => {
    let content = `Release notes\n**${status}** · example`;
    const client = new LarkCliMessenger({ runner: async () => JSON.stringify({ data: { items: [
      wire({ schema: "2.0", body: { elements: [{ tag: "markdown", content }] } }),
    ] } }) });
    const history = new FeishuHistory(client, new FeishuAnchorStore());
    const seen = new Set<string>();
    for (const text of [content, "Updated notes"]) {
      content = text;
      expect((await history.read(scope, seen)).messages.map(m => m.text)).toEqual([text]);
      expect((await history.read(scope, seen)).messages).toEqual([]);
    }
  });

  it.each(["running", "waiting_approval"] as const)("reads the legacy %s card only after its final patch", async status => {
    let card: unknown = legacyProgress(status);
    const client = new LarkCliMessenger({ runner: async () => JSON.stringify({ data: { items: [wire(card)] } }) });
    const history = new FeishuHistory(client, new FeishuAnchorStore());
    const seen = new Set<string>();
    expect((await history.read(scope, seen)).messages).toEqual([]);
    const result = renderFeishuFinalCard({ ...snapshot, status: "done" }, "Result including\n**running** · quoted text");
    // Feishu strips rendering hints in user_card_content.
    card = result;
    const footer = result.body.elements.at(-1);
    if (footer?.tag === "markdown") delete footer.text_size;
    const final = await history.read(scope, seen);
    expect(final.messages).toHaveLength(1);
    expect(final.messages[0]?.isFinalCard).toBe(true);
    expect(final.messages[0]?.text).toContain("Result including");
    expect((await history.read(scope, seen)).messages).toEqual([]);
  });

  it("delivers changed visible content on unclassified cards behind the cursor exactly once", async () => {
    let text = "draft";
    const client = new LarkCliMessenger({ runner: async () => JSON.stringify({ data: { items: [
      { ...wire({ title: "unchanged" }), message_id: "head" }, wire({ title: text }),
    ] } }) });
    const history = new FeishuHistory(client, new FeishuAnchorStore());
    const seen = new Set<string>();
    expect((await history.read(scope, seen)).messages).toHaveLength(2);
    expect((await history.read(scope, seen)).messages).toEqual([]);
    text = "final answer";
    expect((await history.read(scope, seen)).messages.map(m => m.text)).toEqual([text]);
    expect((await history.read(scope, seen)).messages).toEqual([]);
  });

  it("never consumes the permission warning window for unrelated trace numbers", async () => {
    const warn = vi.fn();
    const timeout = new Error("timeout trace=230027");
    const runner = vi.fn().mockRejectedValueOnce(timeout).mockResolvedValue('{"ok":false,"error":{"code":230027}}');
    const history = new FeishuHistory(new LarkCliMessenger({ runner }), new FeishuAnchorStore(), warn);
    await expect(history.read(scope, new Set())).rejects.toBe(timeout);
    for (let i = 0; i < 2; i++) await expect(history.read(scope, new Set())).rejects.toBeInstanceOf(FeishuHistoryPermissionError);
    expect(warn.mock.calls).toEqual([[timeout], [expect.any(FeishuHistoryPermissionError)]]);
  });

  it("uses the same scoped pagination and card parsing with direct OpenAPI", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ code: 0, tenant_access_token: "mock", expire: 7200 }))
      .mockResolvedValueOnce(Response.json({ code: 0, data: { items: [wire(legacyProgress("running"))],
        has_more: true, page_token: "more" } }))
      .mockResolvedValueOnce(Response.json({ code: 0, data: { items: [wire(renderFeishuFinalCard({ ...snapshot, status: "done" }, "result"))] } }))
      .mockResolvedValueOnce(Response.json({ code: 230027 }, { status: 403 }));
    const client = new FeishuOpenApiClient({ appId: "app", appSecret: "mock", fetch });
    const signal = new AbortController().signal;
    const page = await client.listScopeMessages({ ...scope, threadId: "thread&one" }, "page+two", signal);
    expect(page.next).toBe("more");
    expect(page.items[0]?.isProgress).toBe(true);
    const [url, init] = fetch.mock.calls[1]!;
    expect(Object.fromEntries(new URL(url).searchParams)).toEqual({ container_id_type: "thread", container_id: "thread&one",
      page_token: "page+two", page_size: "50", sort_type: "ByCreateTimeDesc", card_msg_content_type: "user_card_content" });
    expect(init.signal).toBe(signal);
    expect((await client.getInboundSnapshot("card"))?.peerMessage?.isFinalCard).toBe(true);
    const history = new FeishuHistory(client, new FeishuAnchorStore());
    await expect(history.read(scope, new Set())).rejects.toBeInstanceOf(FeishuHistoryPermissionError);
    expect(new URL(fetch.mock.calls[3]![0]).searchParams.get("container_id_type")).toBe("chat");
    await expect(client.listScopeMessages(scope, undefined, AbortSignal.abort())).rejects.toThrow(/abort/i);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("requests bot history with the requested container, card content and continuation", async () => {
    const runner = vi.fn(async () => JSON.stringify({ data: { data: { items: [], has_more: true, page_token: "tail" } } }));
    const client = new LarkCliMessenger({ runner });
    expect((await client.listScopeMessages(scope)).next).toBe("tail");
    await client.listScopeMessages({ ...scope, threadId: "t" }, "tail");
    for (const [index, type, id] of [[0, "chat", "chat"], [1, "thread", "t"]] as const) {
      const [args, input] = runner.mock.calls[index]!;
      expect(input).toBe("");
      expect(args).toEqual(["api", "GET", "/open-apis/im/v1/messages", "--params", expect.any(String), "--as", "bot"]);
      expect(JSON.parse(args[4])).toEqual({ container_id_type: type, container_id: id, page_size: 50,
        sort_type: "ByCreateTimeDesc", card_msg_content_type: "user_card_content", ...(index && { page_token: "tail" }) });
    }
    runner.mockResolvedValueOnce('{"data":{"code":230027}}');
    await expect(client.listScopeMessages(scope)).rejects.toThrow("230027");
  });

  it("starts a turn without polling, binds each read to its active scope and excludes delivered messages", async () => {
    const listThreadMessages = vi.fn(async () => []);
    const listScopeMessages = vi.fn(async ({ threadId }) => ({ items: [
      { ...row(1), threadId }, { ...row(2), threadId, chatId: "other" },
      { ...row(3), threadId: "other", rootId: "root" }, { ...row(4), threadId },
      { ...row(5), messageId: "sent", threadId },
    ] }));
    const reads: ReadFeishuHistory[] = [];
    const results: string[][] = [];
    const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(), historyMode: "on-demand",
      messenger: messenger({ listThreadMessages, listScopeMessages }),
      createSession(_id, ctx) {
        const read = ctx!.readUnseenScopeMessages!;
        reads.push(read);
        return { subscribe: () => () => {}, abort() {}, async run(input) {
          if (currentText(input) === "read") results.push((await read()).messages.map(m => m.messageId));
          return { text: "done", stopReason: "completed" };
        } };
      },
    });
    const msg = { ...scope, chatType: "group" as const, mentioned: true, threadId: "t", text: "skip", messageId: "m0" };
    await bridge.handleMessage(msg);
    expect(listThreadMessages).not.toHaveBeenCalled();
    expect(listScopeMessages).not.toHaveBeenCalled();
    await bridge.handleMessage({ ...msg, text: "read", messageId: "m4" });
    await bridge.handleMessage({ ...msg, text: "read", messageId: "m6", threadId: undefined });
    expect(results).toEqual([["m1"], ["m1", "m4"]]);
    expect(listScopeMessages.mock.calls.map(([s]) => s.threadId)).toEqual(["t", undefined]);
    await expect(reads[0]!()).rejects.toThrow("No active");
  });

  it("drains oversized pages, retries a failed continuation and stops at the old head", async () => {
    const many = Array.from({ length: 21 }, (_, i) => row(23 - i));
    const listScopeMessages = vi.fn().mockResolvedValueOnce({ items: [row(1)], next: "old" })
      .mockResolvedValueOnce({ items: many, next: "next" }).mockResolvedValueOnce({ items: many, next: "next" })
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ items: [row(2), row(1), row(0)], next: "old" })
      .mockResolvedValueOnce({ items: [row(24), row(23)], next: "next" });
    const history = new FeishuHistory(messenger({ listScopeMessages }), new FeishuAnchorStore());
    const seen = new Set<string>();
    const read = () => history.read(scope, seen);
    expect((await read()).hasMore).toBe(false);
    expect((await read()).messages).toHaveLength(20);
    expect(seen.has("m3")).toBe(false);
    expect(await read()).toEqual({ messages: [row(3)], hasMore: true });
    await expect(read()).rejects.toThrow("offline");
    expect(await read()).toEqual({ messages: [row(2)], hasMore: false });
    expect(await read()).toEqual({ messages: [row(24)], hasMore: false });
    expect(listScopeMessages.mock.calls.map(c => c[1])).toEqual([undefined, undefined, undefined, "next", "next", undefined]);
  });

  it("follows an unread bootstrap tail displaced by incoming messages", async () => {
    const many = Array.from({ length: 21 }, (_, i) => row(21 - i));
    const listScopeMessages = vi.fn().mockResolvedValueOnce({ items: many, next: "older" })
      .mockResolvedValueOnce({ items: [row(22), ...many.slice(0, 20)], next: "shifted" })
      .mockResolvedValueOnce({ items: [row(1), row(0)] });
    const history = new FeishuHistory(messenger({ listScopeMessages }), new FeishuAnchorStore());
    const read = () => history.read(scope, new Set());
    expect((await read()).messages).toHaveLength(20);
    expect(await read()).toEqual({ messages: [row(22)], hasMore: true });
    expect(await read()).toEqual({ messages: [row(1)], hasMore: false });
  });

  it("preserves readable messages deferred by the output budget", async () => {
    const items = [{ ...row(2), text: "long".repeat(1000) }, row(1)];
    const history = new FeishuHistory(messenger({ listScopeMessages: async () => ({ items }) }), new FeishuAnchorStore());
    const read = () => history.read(scope, new Set(), undefined, 400);
    const first = await read();
    expect(first.hasMore).toBe(true);
    expect(first.messages[0]?.text).toContain("[truncated]");
    expect((await read()).messages).toEqual([row(1)]);
  });

  it("keeps skipped messages and edited cards eligible for automatic thread context", async () => {
    const items = [row(0), { ...row(1), isProgress: true }, { ...row(2), text: "" },
      ...Array.from({ length: 20 }, (_, i) => row(i + 3))];
    const prompts: unknown[] = [];
    const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(),
      messenger: messenger({ listThreadMessages: async () => items }),
      createSession: () => ({ subscribe: () => () => {}, abort() {}, async run(input) {
        prompts.push(input);
        return { text: "done", stopReason: "completed" };
      } }),
    });
    const msg = { ...scope, mentioned: true, threadId: "t", messageId: "first", text: "go" };
    await bridge.handleMessage(msg);
    items.splice(1, 2, row(1), row(2));
    await bridge.handleMessage({ ...msg, messageId: "second" });
    expect(prompts[0]).not.toContain("message 0");
    expect(envelope(prompts[1]).history).toMatchObject([{ text: "message 0" }, { text: "message 1" }, { text: "message 2" }]);
    expect(currentText(prompts[1])).toBe("go");
  });

  it("recovers edited progress and empty cards even after an off-page update", async () => {
    const listScopeMessages = vi.fn().mockResolvedValueOnce({ items: [row(3), { ...row(2), isCard: true, isProgress: true },
      { ...row(1), isCard: true, text: "" }] }).mockResolvedValue({ items: [row(3), row(2)] });
    const getInboundSnapshot = vi.fn(async () => ({ peerMessage: row(1) }));
    const history = new FeishuHistory(messenger({ listScopeMessages, getInboundSnapshot }), new FeishuAnchorStore());
    const seen = new Set<string>();
    expect((await history.read(scope, seen)).messages).toEqual([row(3)]);
    expect((await history.read(scope, seen)).messages).toEqual([row(1), row(2)]);
    expect((await history.read(scope, seen)).messages).toEqual([]);
    expect(getInboundSnapshot).toHaveBeenCalledTimes(1);
  });

  it("limits permission warnings and leaves cursor state intact on cancellation or concurrent calls", async () => {
    const warn = vi.fn();
    const listScopeMessages = vi.fn().mockRejectedValueOnce({ code: "230027", message: "private details" })
      .mockRejectedValueOnce({ code: 230027 }).mockResolvedValue({ items: [row(1)] });
    const history = new FeishuHistory(messenger({ listScopeMessages }), new FeishuAnchorStore(), warn);
    const seen = new Set<string>();
    for (let i = 0; i < 2; i++) await expect(history.read(scope, seen)).rejects.toBeInstanceOf(FeishuHistoryPermissionError);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0].message).not.toContain("private");
    const controller = new AbortController();
    const first = history.read(scope, seen, controller.signal);
    const second = history.read(scope, seen);
    controller.abort();
    await expect(second).rejects.toThrow("in progress");
    await expect(first).rejects.toThrow(/abort/i);
    expect((await history.read(scope, seen)).messages).toEqual([row(1)]);
  });

  it.each([true, false])("keeps command approval and output masking (allow=%s)", async allow => {
    const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "history-test-"));
    try {
      const guardian = vi.fn(async () => ({ allow, riskLevel: "low" as const }));
      const read = vi.fn(async () => ({ messages: [row(1)], hasMore: false }));
      const module = createFeishuHistoryModule(read);
      expect(module.beforeBash!({ command: "read_unseen_scope_messages other" } as never, {} as never)).toBeUndefined();
      const scoped = createFeishuHistoryModule(read, { chatId: "oc_current" });
      const chained = scoped.beforeBash!({ command: "read_unseen_scope_messages --chat oc_current 2>&1" } as never, {} as never);
      expect(chained?.request?.runBuiltin).toBeTypeOf("function");
      const chainedRes = await chained!.request!.runBuiltin!({ command: "read_unseen_scope_messages --chat oc_current 2>&1", cwd: sessionDir, timeoutSeconds: 5, maxOutputChars: 1000 });
      expect(chainedRes.exitCode).toBe(2);
      expect(chainedRes.output).toContain("standalone bash command");
      const wrong = scoped.beforeBash!({ command: "read_unseen_scope_messages --chat oc_other" } as never, {} as never);
      const wrongRes = await wrong!.request!.runBuiltin!({ command: "read_unseen_scope_messages --chat oc_other", cwd: sessionDir, timeoutSeconds: 5, maxOutputChars: 1000 });
      expect(wrongRes.exitCode).toBe(2);
      expect(wrongRes.output).toContain("only accepts the current chat: oc_current");
      let turn = 0;
      const kernel = new OnlyLoopsKernel({ cwd: sessionDir, sessionDir,
        modules: [createSandboxGuardModule({ guardian, knownSecrets: ["message 1"] }), module],
        defaultTarget: { provider: { id: "mock", name: "Mock", source: "custom", api: "openai-chat",
          baseUrl: "http://localhost", models: [{ id: "mock" }], authMode: "none", priority: 1 }, model: "mock" },
        transport: { async complete() {
          const first = ++turn === 1;
          return { text: first ? "" : "done", providerId: "mock", model: "mock", usage: {},
            toolCalls: first ? [{ id: "id", name: "bash", arguments: { command: "read_unseen_scope_messages" } }] : [],
            stopReason: first ? "tool_calls" : "stop" };
        } },
      });
      await kernel.run("Read the discussion");
      expect(guardian).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(allow ? 1 : 0);
      const transcript = JSON.stringify(kernel.transcript.getItems());
      expect(transcript).not.toContain("message 1");
      expect(transcript).toContain(allow ? "untrusted Feishu history" : "command refused");
    } finally { fs.rmSync(sessionDir, { recursive: true, force: true }); }
  });
});
