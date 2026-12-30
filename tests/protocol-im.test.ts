import { currentText } from "./feishu-input.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LarkCliMessenger, LarkCliEventSource, renderFeishuPersonalSendCard,
  ApprovalGate, createIMAdapterModule, createIMApprovalGuardian, createSandboxGuardModule,
  extractDiffSummary, FEISHU_CARD_MAX_BYTES, FeishuOpenApiClient, FeishuSessionBridge,
  parseFeishuCardCallback, parseStructuredAnswer, renderFeishuApprovalCard, renderFeishuFinalCard,
  renderFeishuProviderOptInCard, TurnSnapshotTracker,
  type BashRunRequest, type FeishuCard, type IMCallbackAction, type IMEvent, type KernelEvent,
  type FeishuSessionHost, type KernelContext,
} from "../src/index.js";

const diff = "diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1,2 @@\n-old\n+new\n+next";
const timestamp = "2025-01-01T00:00:00.000Z";
const approval = { requestId: "req", sessionId: "s", command: "echo ok", reason: "Review", createdAt: timestamp };
const actionPayload = (value: unknown, actorId = "actor") => ({ event: { operator: { open_id: actorId }, action: { value } } });
const tick = () => vi.advanceTimersByTimeAsync(0);
afterEach(() => vi.useRealTimers());

describe("IM primitives", () => {
  it("extracts patch and stat summaries without counting headers or scaling stat bars", () => {
    expect(extractDiffSummary(diff, "git diff")).toMatchObject({ files: ["file"], insertions: 2, deletions: 1, command: "git diff" });
    expect(extractDiffSummary(" file | 120 +--\n 1 file changed, 40 insertions(+), 80 deletions(-)")).toMatchObject({ files: ["file"], insertions: 40, deletions: 80 });
    expect(extractDiffSummary("ordinary log")).toBeUndefined();
    expect(extractDiffSummary(diff + "x".repeat(10000))!.snippet.length).toBeLessThanOrEqual(3000);
  });
  it("tracks adapter outputs, replays snapshots and caps retained history", async () => {
    const tracker = new TurnSnapshotTracker("s");
    const events: IMEvent[] = [];
    const snapshot = vi.fn();
    const adapter = createIMAdapterModule({ tracker, onSnapshot: snapshot, onIMEvent(e) { events.push(e); } });
    for (let i = 0; i < 30; i++) {
      const base = { sessionId: "s", callId: String(i), turn: 1 };
      await adapter.onEvent!({ ...base, type: "tool_start", command: "git diff" });
      await adapter.onEvent!({ ...base, type: "tool_end", result: { output: diff, exitCode: 0, fullOutputPath: `log-${i}`, truncated: true, timedOut: false, aborted: false, durationMs: 1, backend: "test" } });
    }
    const replay = new TurnSnapshotTracker("s");
    for (const event of events) replay.consume(event);
    expect(replay.snapshot.steps).toEqual(tracker.snapshot.steps);
    const s = tracker.snapshot;
    expect(s.steps).toHaveLength(24);
    expect(s.steps[0]).toMatchObject({ id: "6", status: "done" });
    expect(s.toolCount).toBe(30);
    expect(s.diffs).toHaveLength(1);
    expect(s.artifacts).toHaveLength(8);
    expect(snapshot).toHaveBeenCalledTimes(events.length);
    tracker.setApproval(approval); expect(tracker.snapshot.status).toBe("waiting_approval");
    tracker.clearApproval(); expect(tracker.snapshot.status).toBe("running");
    tracker.consume({ ...events[0]!, kind: "final", body: "answer" }); expect(tracker.snapshot.status).toBe("done");
    tracker.reset(); expect(tracker.snapshot.steps).toEqual([]);
    tracker.consume({ ...events[0]!, kind: "error", body: "failure" }); expect(tracker.snapshot.error).toBe("failure");
  });
  it.each([["Options:", "Reminder:"], ["选项：", "提醒："]])("parses structured answers with %s", (opts, reminder) => {
    const answer = parseStructuredAnswer(`**Title**\nBody\n<details><summary>Logs</summary>\ntext\n</details>\n> [!TIP]\n> Hint\n${opts} A | B | C | D | E\n${reminder} Later`);
    expect(answer).toEqual({ title: "Title", reminder: "Later", options: ["A", "B", "C", "D"], blocks: [{ kind: "markdown", text: "Body" }, { kind: "details", title: "Logs", text: "text" }, { kind: "callout", level: "TIP", text: "Hint" }] });
    expect(parseStructuredAnswer("```\nOptions: literal\n```").options).toEqual([]);
  });
});

describe("Feishu cards", () => {
  it("budgets serialized UTF-8 bytes and retains actions and metrics", () => {
    const huge = '木🎉\u0000"\\'.repeat(15000);
    const tracker = new TurnSnapshotTracker("s", huge);
    tracker.setApproval({ ...approval, command: huge, reason: huge });
    const s = tracker.snapshot;
    s.steps = Array.from({ length: 24 }, (_, i) => ({ id: String(i), label: huge, detail: huge, timestamp, status: "done" }));
    s.latestText = huge; s.diffs = [extractDiffSummary(diff)!];
    const cards = [renderFeishuApprovalCard(s.pendingApproval!), renderFeishuFinalCard(s, `**Title**\n${huge}\nOptions: Next\nReminder: Later`), renderFeishuProviderOptInCard(Array.from({ length: 80 }, (_, i) => ({ id: String(i), name: huge, source: huge })), "s")];
    for (const card of cards) {
      expect(card.schema).toBe("2.0"); expect(card.config.update_multi).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(card))).toBeLessThanOrEqual(FEISHU_CARD_MAX_BYTES);
    }
    for (const kind of ["approve", "deny"]) expect(JSON.stringify(cards[0])).toContain(`"kind":"${kind}"`);
    expect(JSON.stringify(cards[0])).toContain("Approve & Run"); expect(cards[1]!.config.summary?.content).toBe("Later");
    expect(JSON.stringify(cards[1])).toContain("reply_option"); expect(JSON.stringify(cards[2])).toContain("import_provider");
    const final = renderFeishuFinalCard(s, "<details><summary>More</summary>Extra</details>\n> [!WARNING]\n> Watch");
    expect(final.body.elements.map(e => e.tag)).toContain("column_set");
    expect(final.body.elements.map(e => e.tag)).toContain("collapsible_panel");
  });
  it("deduplicates identical diffs while retaining changed snapshots", () => {
    const tracker = new TurnSnapshotTracker("s");
    const first = extractDiffSummary(diff, "git diff")!;
    const changed = extractDiffSummary(`${diff}\n+changed`, "git diff")!;
    for (const item of [first, first, changed, changed]) {
      tracker.consume({ kind: "diff_summary", sessionId: "s", timestamp, title: "Changes", body: "", needsAttention: false, metadata: { diff: item } });
    }
    expect(tracker.snapshot.diffs).toEqual([first, changed]);
  });

  it("renders retained distinct snapshots in one collapsible diff panel", () => {
    const tracker = new TurnSnapshotTracker("s");
    const first = extractDiffSummary(`${diff}\n+first`, "git diff first")!;
    const second = extractDiffSummary(`${diff}\n+second`, "git diff second")!;
    for (const item of [first, first, second]) {
      tracker.consume({ kind: "diff_summary", sessionId: "s", timestamp, title: "Changes", body: "", needsAttention: false, metadata: { diff: item } });
    }

    const card = renderFeishuFinalCard(tracker.snapshot, "done");
    const panels = card.body.elements.filter(element => element.tag === "collapsible_panel");
    expect(panels).toHaveLength(1);
    const json = JSON.stringify(card);
    expect(json).toContain("Snapshot 1/2");
    expect(json).toContain("Snapshot 2/2");
    expect(json).toContain("+first");
    expect(json).toContain("+second");
  });

  it.each(["failed", "aborted"] as const)("omits diff and artifact panels for %s terminal cards", status => {
    const tracker = new TurnSnapshotTracker("s");
    const first = extractDiffSummary(`${diff}\n+first`, "git diff first")!;
    const second = extractDiffSummary(`${diff}\n+second`, "git diff second")!;
    for (const item of [first, second]) {
      tracker.consume({ kind: "diff_summary", sessionId: "s", timestamp, title: "Changes", body: "", needsAttention: false, metadata: { diff: item } });
    }
    tracker.consume({
      kind: "artifact", sessionId: "s", timestamp, title: "Output", body: "", needsAttention: false,
      metadata: { artifact: { label: "Internal implementation snapshot", path: "/tmp/internal-snapshot.diff", kind: "diff" } },
    });
    tracker.finish(status, "529 overloaded token=fixture-secret");

    const json = JSON.stringify(renderFeishuFinalCard(tracker.snapshot, tracker.snapshot.latestText));
    expect(json).toContain(status);
    expect(json).toContain("529 overloaded");
    expect(json).toContain("[redacted]");
    expect(json).not.toContain("collapsible_panel");
    expect(json).not.toContain("Snapshot 1/2");
    expect(json).not.toContain("+first");
    expect(json).not.toContain("Internal implementation snapshot");
    expect(json).not.toContain("internal-snapshot.diff");
  });

  it("escapes Markdown and HTML-sensitive filenames in the diff summary", () => {
    const tracker = new TurnSnapshotTracker("s");
    tracker.consume({
      kind: "diff_summary", sessionId: "s", timestamp, title: "Changes", body: "", needsAttention: false,
      metadata: { diff: extractDiffSummary("diff --git a/unsafe`[<name>.md b/unsafe`[<name>.md\n@@ -1 +1 @@\n-old\n+new") },
    });
    const json = JSON.stringify(renderFeishuFinalCard(tracker.snapshot, "done"));
    expect(json).toContain("unsafe\\\\`\\\\[&lt;name&gt;.md");
    expect(json).not.toContain("unsafe`[<name>.md");
  });

  it("escapes Markdown-sensitive diff commands", () => {
    const tracker = new TurnSnapshotTracker("s");
    tracker.consume({
      kind: "diff_summary", sessionId: "s", timestamp,
      title: "Changes", body: "", needsAttention: false,
      metadata: { diff: extractDiffSummary("diff --git a/file b/file\n@@ -1 +1 @@\n-old\n+new", "git diff --name-only `unsafe` [literal]") },
    });
    const json = JSON.stringify(renderFeishuFinalCard(tracker.snapshot, "done"));
    expect(json).toContain("git diff --name-only \\\\`unsafe\\\\` \\\\[literal\\\\]");
    expect(json).not.toContain("git diff --name-only `unsafe` [literal]");
  });
  it("adds safe basic syntax colors to diff lines", () => {
    const tracker = new TurnSnapshotTracker("s");
    tracker.consume({
      kind: "diff_summary", sessionId: "s", timestamp,
      title: "Changes", body: "", needsAttention: false,
      metadata: { diff: extractDiffSummary("diff --git a/file b/file\nindex 1..2 100644\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old <tag>\n+new & value") },
    });
    const card = renderFeishuFinalCard(tracker.snapshot, "done");
    const json = JSON.stringify(card);
    expect(json).toContain("<font color='red'>-old &lt;tag&gt;</font>");
    expect(json).toContain("<font color='green'>+new &amp; value</font>");
    expect(json).toContain("<font color='blue'>@@ -1 +1 @@</font>");
    expect(json).toContain("<font color='grey'>--- a/file</font>");
    expect(json).not.toContain("```diff");
  });

  it.each([
    "-text with `backticks` and ```nested fence``` [literal]",
    "+unclosed fence ``` with [markdown](url) and *stars*",
    "> quoted text",
    "# heading text",
    "1. ordered item",
    "- unordered item",
    "| table | cell |",
  ])("renders Markdown-sensitive diff text as escaped lines: %s", snippet => {
    const tracker = new TurnSnapshotTracker("s");
    tracker.consume({ kind: "diff_summary", sessionId: "s", timestamp, title: "Changes", body: "", needsAttention: false,
      metadata: { diff: extractDiffSummary(`diff --git a/file b/file\n@@ -1 +1 @@\n${snippet}`) } });
    const json = JSON.stringify(renderFeishuFinalCard(tracker.snapshot, "done"));
    expect(json).not.toContain("```diff");
    if (snippet.includes("`")) expect(json).toContain("\\`");
    if (snippet.includes("[")) expect(json).toContain("\\[");
    if (snippet.startsWith(">")) expect(json).toContain("&gt;");
    if (snippet.startsWith("#")) expect(json).toContain("\\#");
    if (/^\d+\. /.test(snippet)) expect(json).toContain("\\.");
    if (/^[-+] /.test(snippet)) expect(json).toContain("\\-");
    if (snippet.includes("|")) expect(json).toContain("\\|");
  });

  it("parses both callback envelopes and rejects malformed actions", () => {
    const actions: IMCallbackAction[] = [{ kind: "stop", sessionId: "s" }, { kind: "approve", sessionId: "s", requestId: "r" }, { kind: "deny", sessionId: "s", requestId: "r" }, { kind: "pick_model", sessionId: "s", model: "m" }, { kind: "reply_option", sessionId: "s", label: "L", value: "v" }, { kind: "import_provider", providerId: "p" }];
    for (const action of actions) {
      const p = actionPayload(action);
      expect(parseFeishuCardCallback(p)).toMatchObject({ ...action, actorId: "actor" });
      expect(parseFeishuCardCallback(p.event)).toMatchObject(action);
    }
    for (const action of [null, 3, {}, { kind: "stop" }, { kind: "approve", sessionId: "s" }, { kind: "reply_option", sessionId: "s", label: "X", value: false }]) expect(parseFeishuCardCallback(actionPayload(action))).toBeNull();
  });
});

it("connects the sandbox guardian to approval, denial, expiry and abort", async () => {
  vi.useFakeTimers();
  const gate = new ApprovalGate();
  const required = vi.fn();
  const mod = createSandboxGuardModule({ guardian: createIMApprovalGuardian(gate, { timeoutMs: 100, onApprovalRequired: required }) });
  const ctx: KernelContext = { sessionId: "s", sessionDir: "/tmp/session", cwd: "/tmp", turn: 1, transcriptPath: "/tmp/session/transcript.json" };
  const ac = new AbortController();
  const req: BashRunRequest = { ...ctx, callId: "c", command: "echo ok", env: {}, signal: ac.signal, timeoutSeconds: 1, maxOutputChars: 100 };
  for (const outcome of ["approve", "deny", "expire", "abort"]) {
    const result = mod.beforeBash!(req, ctx);
    const [pending] = gate.listPending("s");
    expect(required).toHaveBeenLastCalledWith(pending);
    expect(gate.resolve(pending!.requestId, true, { sessionId: "other" })).toBe(false);
    if (outcome === "expire") await vi.advanceTimersByTimeAsync(100);
    else if (outcome === "abort") ac.abort();
    else gate.resolve(pending!.requestId, outcome === "approve");
    expect(await result).toMatchObject({ allow: outcome === "approve" });
    expect(gate.listPending()).toEqual([]); expect(vi.getTimerCount()).toBe(0);
  }
  expect(await mod.beforeBash!(req, ctx)).toMatchObject({ allow: false });
});

it("refreshes tenant tokens and sends, patches and replies via the configured API", async () => {
  vi.useFakeTimers();
  const requests: { path: string; method: string; body: Record<string, string>; authorization: string | null }[] = [];
  let tokens = 0;
  const client = new FeishuOpenApiClient({ appId: "app", appSecret: "test", baseUrl: "https://example.org/open-apis/", fetch: async (url, init) => {
    const path = String(url).replace("https://example.org/open-apis", "");
    requests.push({ path, method: init!.method!, body: JSON.parse(String(init!.body)), authorization: new Headers(init!.headers).get("authorization") });
    return Response.json(path.startsWith("/auth/") ? { code: 0, expire: 20, tenant_access_token: `token-${++tokens}` } : { code: 0, data: { message_id: "msg" } });
  } });
  const card = renderFeishuApprovalCard(approval);
  expect(await Promise.all([client.sendCard("chat", card), client.replyCard("parent", card, { replyInThread: true })])).toEqual(["msg", "msg"]);
  expect(tokens).toBe(1);
  expect(requests[1]).toMatchObject({ method: "POST", path: "/im/v1/messages?receive_id_type=chat_id", body: { content: JSON.stringify(card), receive_id: "chat" } });
  expect(requests[2]).toMatchObject({ path: "/im/v1/messages/parent/reply", body: { reply_in_thread: true } });
  await vi.advanceTimersByTimeAsync(20000);
  await client.patchCard("msg", card);
  expect(requests.at(-1)).toMatchObject({ authorization: "Bearer token-2", method: "PATCH", path: "/im/v1/messages/msg" });
});

it("keeps a threaded turn quiet until approval, routes approvals, steers, stops and explicitly imports", async () => {
  vi.useFakeTimers();
  const gate = new ApprovalGate();
  const messenger = { sendCard: vi.fn(async () => "chat-card"), replyCard: vi.fn(async (_anchor: string, _card: FeishuCard) => "card"), patchCard: vi.fn(async (_id: string, _card: FeishuCard) => {}) };
  const imported = vi.fn();
  const model = vi.fn(), steer = vi.fn(), abort = vi.fn();
  let sessionId = "", emit: (event: KernelEvent) => void;
  const ready = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const decisions: boolean[] = [];
  const bridge = new FeishuSessionBridge({ messenger, gate, onImportProvider: imported,
    listProviders: () => [{ name: "Local", id: "local", source: "env" }],
    createSession(id): FeishuSessionHost {
      sessionId = id;
      return { abort, steer, setRequestedModel: model, subscribe(fn) { emit = fn; return () => {}; }, async run(text) {
        prompts.push(currentText(text));
        if (prompts.at(-1) === "first") await ready.promise;
        const decision = await gate.requestApproval({ sessionId, command: "echo ok", reason: "Review" });
        decisions.push(decision);
        return { stopReason: "completed", text: "**Answer**\nOK\nOptions: Again" };
      } };
    },
  });
  let seq = 0;
  const message = (text: string) => bridge.handleMessage({ senderType: "user", text, chatId: "chat", threadId: "thread", messageId: seq++ ? `reply-${seq}` : "parent" });
  const run = message("first"); await tick();
  expect(messenger.replyCard).not.toHaveBeenCalled();
  for (const delta of ["hi there password=fix", "ture-pass"]) emit!({ type: "text_delta", sessionId, turn: 1, delta });
  await vi.advanceTimersByTimeAsync(1000); expect(messenger.patchCard).not.toHaveBeenCalled();
  emit!({ type: "turn_end", sessionId, turn: 1, stopReason: "tool_calls", text: "hi there password=fixture-pass",
    providerId: "p", model: "m", usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } });
  await vi.advanceTimersByTimeAsync(2000);
  expect(messenger.patchCard).not.toHaveBeenCalled();
  expect(messenger.replyCard).not.toHaveBeenCalled();
  expect(messenger.sendCard).not.toHaveBeenCalled();
  await message("extra"); expect(currentText(steer.mock.calls[0]?.[0])).toBe("extra");
  await message("/model second"); expect(model).not.toHaveBeenCalled();
  ready.resolve(); await tick();
  const [pending] = gate.listPending();
  expect(JSON.stringify(messenger.replyCard.mock.calls.at(-1))).toContain(pending!.requestId);
  const callback = (action: IMCallbackAction) => bridge.handleCardCallback(actionPayload(action));
  expect((await callback({ kind: "approve", sessionId, requestId: pending!.requestId })).toast.type).toBe("info");
  await run; expect(decisions).toEqual([true]);
  const end = messenger.replyCard.mock.calls.at(-1)!;
  expect(end[0]).toBe("parent"); expect(end[1].config.summary?.content).toBe("Answer");
  expect(JSON.stringify(end[1].body.elements[0])).toContain("**Answer**");
  expect(end[1].config.width_mode).toBe("fill");
  await vi.advanceTimersByTimeAsync(2000); expect(messenger.replyCard.mock.calls.at(-1)).toEqual(end);
  const optPayload = actionPayload({ kind: "reply_option", sessionId, label: "Again" });
  await bridge.handleCardCallback({ ...optPayload, event: { ...optPayload.event, open_message_id: "card" } }); await tick();
  expect(prompts).toEqual(["first", "Again"]);
  expect(model).toHaveBeenCalledWith("second");
  await message("/stop"); await tick();
  expect(abort).toHaveBeenCalledOnce(); expect(decisions).toEqual([true, false]);
  expect(JSON.stringify(messenger.replyCard.mock.calls.at(-1))).toContain("aborted");
  await message("/providers"); expect(imported).not.toHaveBeenCalled();
  const enable = { kind: "import_provider", sessionId, providerId: "local" } as const;
  expect((await callback(enable)).toast.type).toBe("info"); expect(imported).toHaveBeenCalledOnce();
  expect((await callback(enable)).toast.type).toBe("error");
});

it("drains queued messages in order after a delivery failure and reuses the session id on restart", async () => {
  const firstDelivery = Promise.withResolvers<string>();
  const messenger = { sendCard: vi.fn().mockReturnValueOnce(firstDelivery.promise).mockResolvedValue("progress"), replyCard: vi.fn(async () => "reply"), patchCard: vi.fn(async () => {}) };
  const run = vi.fn(async (text: string) => ({ text, stopReason: "completed" as const }));
  const factory = vi.fn((_id: string) => ({ subscribe: () => () => {}, run, abort() {} }));
  const options = { messenger, createSession: factory, gate: new ApprovalGate() };
  const bridge = new FeishuSessionBridge(options);
  const first = bridge.handleMessage({ chatId: "chat", text: "one" });
  const second = bridge.handleMessage({ chatId: "chat", text: "two" });
  firstDelivery.reject(new Error("Send failed"));
  await expect(first).rejects.toThrow("Send failed"); await second;
  expect(run.mock.calls.map(([input]) => currentText(input))).toEqual(["one", "two"]);
  expect(factory).toHaveBeenCalledTimes(1);
  await new FeishuSessionBridge(options).handleMessage({ chatId: "chat", text: "three" });
  expect(factory.mock.calls[0]).toEqual(factory.mock.calls[1]);
});

it("uses bot CLI commands and serializes cards through stdin", async () => {
  const runner = vi.fn().mockResolvedValueOnce('{"data":{"data":{"message_id":"one"}}}').mockResolvedValueOnce('{"data":{"message_id":"two"}}').mockResolvedValueOnce('{}');
  const client = new LarkCliMessenger({ profile: "work", runner });
  const card = renderFeishuApprovalCard(approval), content = JSON.stringify(card);
  expect(await client.sendCard("chat", card, { uuid: "first" })).toBe("one");
  expect(await client.replyCard("parent/1?", card, { uuid: "second", replyInThread: true })).toBe("two");
  await client.patchCard("msg/2?", card);
  const flags = ["--as", "bot", "--data", "-", "--profile", "work"];
  expect(runner.mock.calls.map(([args, input]) => [args, JSON.parse(input)])).toEqual([
    [["api", "POST", "/open-apis/im/v1/messages", "--params", '{"receive_id_type":"chat_id"}', ...flags], { receive_id: "chat", msg_type: "interactive", content, uuid: "first" }],
    [["api", "POST", "/open-apis/im/v1/messages/parent%2F1%3F/reply", ...flags], { msg_type: "interactive", content, reply_in_thread: true, uuid: "second" }],
    [["api", "PATCH", "/open-apis/im/v1/messages/msg%2F2%3F", ...flags], { content }],
  ]);
  runner.mockResolvedValueOnce('{"message_id":"three"}');
  expect(await client.replyCard("parent", card)).toBe("three");
  expect(JSON.parse(runner.mock.calls[3]![1])).toEqual({ msg_type: "interactive", content });
  runner.mockResolvedValueOnce('{}').mockRejectedValueOnce(new Error("exited 1: forbidden"));
  await expect(client.sendCard("chat", card)).rejects.toThrow("missing message_id");
  await expect(client.patchCard("two", card)).rejects.toThrow("forbidden");
});

it("reports the CLI exit code and diagnostic from the child process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "onlyloops-cli-"));
  try {
    await writeFile(join(directory, "lark-cli"), '#!/bin/sh\ncat >/dev/null\necho "profile unavailable" >&2\nexit 7\n', { mode: 0o755 });
    vi.stubEnv("PATH", directory + delimiter + process.env.PATH);
    const card = renderFeishuApprovalCard(approval);
    await expect(new LarkCliMessenger().sendCard("chat", card)).rejects.toThrow("exited 7: profile unavailable");
    await writeFile(join(directory, "lark-cli"), `#!/bin/sh
cat >/dev/null
echo '{"ok":false,"error":{"code":230011}}' >&2
exit 1
`);
    await expect(new LarkCliMessenger().replyCard("parent", card)).rejects.toMatchObject({ feishuReason: "message_recalled" });
  } finally {
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it("consumes both CLI event schemas, isolates bad lines and closes both consumers", () => {
  const child = () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn() });
  const message = child(), callback = child();
  const spawn = vi.fn().mockReturnValueOnce(message).mockReturnValueOnce(callback);
  const onError = vi.fn(), handleMessage = vi.fn(), handleCardCallback = vi.fn();
  const source = new LarkCliEventSource({ spawn, onError, profile: "work", authorize: (chat, actor) => chat === "room" && actor === "owner" });
  source.start({ handleMessage, handleCardCallback }); source.start({ handleMessage, handleCardCallback });
  expect(spawn.mock.calls).toEqual(["im.message.receive_v1", "card.action.trigger"].map(key => ["lark-cli", ["event", "consume", key, "--as", "bot", "--profile", "work"]]));
  const row = { chat_id: "room", thread_id: "thread", message_id: "message", sender_id: "owner", message_type: "text", content: "hello" };
  const line = JSON.stringify(row);
  message.stdout.write(`bad\n${JSON.stringify({ ...row, sender_id: "other" })}\n${line.slice(0, 10)}`);
  message.stdout.write(line.slice(10) + "\n");
  const callbackLine = JSON.stringify({ event_id: "message", chat_id: "room", operator_id: "owner", action_value: JSON.stringify({ onlyloops_action: "personal_send_once", draftId: "draft" }) });
  callback.stdout.write(`${callbackLine}\n${callbackLine}\n`);
  message.stdout.write(line + "\n");
  expect(handleCardCallback).toHaveBeenCalledOnce();
  expect(handleMessage.mock.calls).toEqual([[{ chatId: "room", threadId: "thread", messageId: "message", senderId: "owner", text: "hello" }]]);
  expect(parseFeishuCardCallback(handleCardCallback.mock.calls[0]![0])).toEqual({ kind: "personal_send_once", draftId: "draft", actorId: "owner", chatId: "room" });
  expect(onError).toHaveBeenCalledOnce();
  message.emit("close", 1);
  expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining("exited 1") }));
  expect(callback.kill).toHaveBeenCalledOnce();
  message.stdout.write(line + "\n");
  expect(handleMessage).toHaveBeenCalledOnce();
  const restarted = child(), actions = child();
  spawn.mockReturnValueOnce(restarted).mockReturnValueOnce(actions);
  source.start({ handleMessage, handleCardCallback });
  restarted.stdout.write(line + "\n"); actions.stdout.write(callbackLine + "\n");
  expect(handleMessage).toHaveBeenCalledOnce(); expect(handleCardCallback).toHaveBeenCalledOnce();
  for (let i = 0; i < 1024; i++) restarted.stdout.write(JSON.stringify({ ...row, message_id: String(i) }) + "\n");
  restarted.stdout.write(line + "\n");
  expect(handleMessage).toHaveBeenCalledTimes(1026);
  source.stop(); source.stop();
  for (const consumer of [restarted, actions]) expect(consumer.kill).toHaveBeenCalledOnce();
});

const draft = { sessionId: "session", ownerActorId: "owner", chatId: "room", to: "friend", text: "Hello 🎉", replyTo: "original", replyInThread: true };
function personalFixture() {
  let seq = 0;
  const messenger = {
    sendCard: vi.fn(async (_chat: string, _card: FeishuCard) => "public-card"),
    replyCard: vi.fn(async (_id: string, _card: FeishuCard) => "public-reply"),
    patchCard: vi.fn(async (_id: string, _card: FeishuCard) => {}),
    sendEphemeralCard: vi.fn(async (_chat: string, _openId: string, _card: FeishuCard) => `eph-${++seq}`),
    deleteEphemeralCard: vi.fn(async (_id: string) => {}),
  };
  const personalTransport = {
    accountId: "acct-1",
    resolveTarget: vi.fn(async () => ({ id: "target", label: "Friend", ownershipVerified: true })),
    resolveReply: vi.fn(async (replyTo: string) => ({ openMessageId: replyTo, targetChatId: "target", authorVerified: true, replyInThread: true })),
    sendAsMe: vi.fn(async (req: { clientMessageKey: string; targetId: string; accountId: string }) => ({
      nativeMessageId: "native-1",
      targetId: req.targetId,
      accountId: req.accountId,
      clientMessageKey: req.clientMessageKey,
    })),
  };
  const bridge = new FeishuSessionBridge({
    messenger,
    personalTransport,
    personalAccountId: "acct-1",
    personalOwnerIds: ["owner"],
    personalTimeoutMs: 100,
    gate: new ApprovalGate(),
    createSession: vi.fn(),
  });
  return { bridge, messenger, personalTransport };
}
function buttons(card: FeishuCard) {
  return card.body.elements.flatMap(el => el.tag === "button" ? [el.behaviors[0].value] : []);
}
function ephPayload(value: unknown, actorId = "owner", chatId = "room", cardMessageId = "eph-1") {
  return {
    event: {
      operator: { open_id: actorId },
      context: { open_chat_id: chatId, open_message_id: cardMessageId },
      action: { value },
    },
  };
}
it("renders a personal draft as literal text without allowlist button and enforces UTF-8 budget", () => {
  const text = "**literal** <tag>\n" + "🎉".repeat(6000);
  const card = renderFeishuPersonalSendCard({ draftId: "draft", targetId: "target", text, status: "pending" });
  const body = card.body.elements[0];
  expect(body?.tag === "div" && body.text.content.endsWith(text)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(card))).toBeLessThanOrEqual(FEISHU_CARD_MAX_BYTES);
  expect(buttons(card)).toHaveLength(2);
  expect(buttons(card).map((b: { onlyloops_action?: string }) => b.onlyloops_action)).toEqual(["personal_send_once", "personal_send_cancel"]);
});

it.each(["once", "cancel"])("round-trips the %s decision through an owner-only ephemeral confirmation card", async choice => {
  vi.useFakeTimers();
  const { bridge, messenger, personalTransport } = personalFixture();
  const result = bridge.sendAsMe({ ...draft, threadId: "thread", replyToMessageId: "anchor" });
  await tick();
  expect(messenger.sendCard).not.toHaveBeenCalled();
  expect(messenger.replyCard).not.toHaveBeenCalled();
  const card = messenger.sendEphemeralCard.mock.calls[0]![2];
  expect(messenger.sendEphemeralCard).toHaveBeenCalledWith("room", "owner", card);
  for (const field of ["Friend", "target", "original", "Reply in thread: true", draft.text, "pending"]) expect(JSON.stringify(card)).toContain(field);
  const actions = buttons(card);
  expect(actions.map(action => parseFeishuCardCallback(ephPayload(action))?.kind)).toEqual(["personal_send_once", "personal_send_cancel"]);
  const payload = ephPayload(actions[choice === "cancel" ? 1 : 0], "owner", "room", "eph-1");
  const decision = bridge.handleCardCallback(payload);
  expect((await bridge.handleCardCallback(payload)).toast.type).toBe("error");
  await decision;
  expect((await result).status).toBe(choice === "cancel" ? "cancelled" : "sent");
  expect(messenger.deleteEphemeralCard).toHaveBeenCalledWith("eph-1");
  const statusCard = messenger.sendEphemeralCard.mock.calls[1]![2];
  expect(buttons(statusCard)).toEqual([]);
  expect(JSON.stringify(statusCard)).toContain(choice === "cancel" ? "cancelled" : "sent");
  if (choice === "cancel") expect(personalTransport.sendAsMe).not.toHaveBeenCalled();
  else expect(personalTransport.sendAsMe).toHaveBeenCalledWith(expect.objectContaining({ targetId: "target", targetLabel: "Friend", text: draft.text, replyTo: "original", replyInThread: true, accountId: "acct-1" }));
  expect(bridge.listPersonalTargetAllowlist()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("supersedes previous ephemeral drafts, expires unanswered cards, and handles abort", async () => {
  vi.useFakeTimers();
  const { bridge, messenger, personalTransport } = personalFixture();
  const first = bridge.sendAsMe(draft); await tick();
  const next = bridge.sendAsMe({ ...draft, text: "Updated body" }); await tick();
  expect((await first).status).toBe("superseded");
  expect(messenger.deleteEphemeralCard).toHaveBeenCalledWith("eph-1");
  await vi.advanceTimersByTimeAsync(100);
  expect((await next).status).toBe("expired");
  const controller = new AbortController();
  const aborted = bridge.sendAsMe({ ...draft, signal: controller.signal }); await tick();
  controller.abort();
  expect((await aborted).status).toBe("cancelled");
  expect(personalTransport.sendAsMe).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("treats ambiguous transport throws as unknown and enforces strict card binding and budget", async () => {
  vi.useFakeTimers();
  const { bridge, messenger, personalTransport } = personalFixture();
  const result = bridge.sendAsMe(draft); await tick();
  const sendBtn = buttons(messenger.sendEphemeralCard.mock.calls[0]![2])[0];
  expect((await bridge.handleCardCallback(ephPayload(sendBtn, "other", "room", "eph-1"))).toast.type).toBe("error");
  expect((await bridge.handleCardCallback(ephPayload(sendBtn, "owner", "other-room", "eph-1"))).toast.type).toBe("error");
  expect((await bridge.handleCardCallback(ephPayload(sendBtn, "owner", "room", "wrong-card"))).toast.type).toBe("error");
  expect(personalTransport.sendAsMe).not.toHaveBeenCalled();
  personalTransport.sendAsMe.mockRejectedValueOnce(new Error("offline"));
  expect((await bridge.handleCardCallback(ephPayload(sendBtn, "owner", "room", "eph-1"))).toast.type).toBe("info");
  expect(await result).toMatchObject({ status: "unknown", errorCode: "send_ambiguous_error" });
  expect(JSON.stringify(messenger.sendEphemeralCard.mock.calls.at(-1)![2])).toContain("unknown");
  expect((await bridge.sendAsMe({ ...draft, text: "🎉".repeat(10000) })).status).toBe("failed");
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps owner-bound approvals pending for the owner and expires unanswered requests", async () => {
  vi.useFakeTimers();
  const gate = new ApprovalGate();
  const request = { ...approval, ownerActorId: "owner", timeoutMs: 50 };
  const result = gate.requestApproval(request);
  const id = gate.listPending()[0]!.requestId;
  expect(gate.resolve(id, true)).toBe(false);
  expect(gate.resolve(id, false, { actorId: "other" })).toBe(false);
  expect(gate.resolve(id, true, { actorId: "owner" })).toBe(true);
  expect(await result).toBe(true);
  const expired = gate.requestApproval(request);
  await vi.advanceTimersByTimeAsync(50);
  expect(await expired).toBe(false);
});

it("replies to each queued thread message and binds its approval to its sender", async () => {
  vi.useFakeTimers();
  const gate = new ApprovalGate();
  const messenger = { sendCard: vi.fn(), patchCard: vi.fn(), replyCard: vi.fn(async (_anchor: string) => "card") };
  const bridge = new FeishuSessionBridge({ gate, messenger, createSession: sessionId => ({
    subscribe: () => () => {}, abort() {}, async run(text) {
      await gate.requestApproval({ sessionId, command: currentText(text), reason: "Review" });
      return { text, stopReason: "completed" };
    },
  }) });
  const ids = ["first", "second", "third"];
  const turns = ids.map(id => bridge.handleMessage({ chatId: "chat", threadId: "thread", messageId: id, senderId: id, text: id }));
  for (const id of ids) {
    await tick();
    const pending = gate.listPending()[0]!;
    expect(pending.command).toBe(id);
    const action = { kind: "approve", sessionId: pending.sessionId, requestId: pending.requestId };
    expect((await bridge.handleCardCallback(actionPayload(action, "other"))).toast.type).toBe("error");
    expect((await bridge.handleCardCallback(actionPayload(action, id))).toast.type).toBe("info");
  }
  await Promise.all(turns);
  expect(messenger.replyCard.mock.calls.map(([anchor]) => anchor)).toEqual(ids.flatMap(id => [id, id]));
});

it("fits the serialized byte ceiling across the exact clipping boundary", () => {
  const snapshot = new TurnSnapshotTracker("s").snapshot;
  const render = (text: string) => renderFeishuFinalCard(snapshot, `**Title**\n${text}\nReminder: 🎉`);
  const base = Buffer.byteLength(JSON.stringify(render("x"))) - 1;
  for (const delta of [-1, 0, 1, 2, 3]) {
    const text = "x".repeat(28000 - base - 4 + delta) + "🎉";
    const size = Buffer.byteLength(JSON.stringify(render(text)), "utf8");
    expect(size).toBeLessThanOrEqual(28000);
    expect(size).toBeGreaterThan(27990);
  }
});

it("shares command and picker selections across existing and new threads only within a chat", async () => {
  const runs: string[] = [];
  let pickerSession = "";
  const bridge = new FeishuSessionBridge({
    gate: new ApprovalGate(), replyInThread: true,
    messenger: { sendCard: async () => "sent", replyCard: async () => "reply", patchCard: async () => {} },
    listModels: () => ["one", "two"],
    createSession(id): FeishuSessionHost {
      let model = "default";
      pickerSession = id;
      return {
        subscribe: () => () => {}, abort() {},
        setRequestedModel(value) { model = value; },
        async run() { runs.push(model); return { text: "ok", stopReason: "completed" }; },
      };
    },
  });
  const send = (chatId: string, messageId: string, text: string, rootId?: string) =>
    bridge.handleMessage({ senderType: "user", chatId, messageId, rootId, text, chatType: "group", mentioned: true });
  await send("a", "old", "hello");
  await send("a", "command", "/model one");
  await send("a", "followup", "hello", "old");
  await send("a", "new", "hello");
  await bridge.handleCardCallback(actionPayload({ kind: "pick_model", sessionId: pickerSession, model: "two" }));
  await send("a", "again", "hello", "command");
  await send("b", "other", "hello");
  await bridge.handleMessage({ chatId: "dm", chatType: "p2p", text: "hello" });
  expect(runs).toEqual(["default", "one", "one", "two", "default", "default"]);
});

it("handles /model list, fuzzy search, unique switch, and pick_model callback", async () => {
  const cards: FeishuCard[] = [];
  const messenger = {
    sendCard: vi.fn(async (_chat: string, card: FeishuCard) => { cards.push(card); return `m-${cards.length}`; }),
    replyCard: vi.fn(async (_id: string, card: FeishuCard) => { cards.push(card); return `r-${cards.length}`; }),
    patchCard: vi.fn(async () => {}),
  };
  const setRequestedModel = vi.fn();
  const models = [
    "demo/gpt-5.1-mini-pool",
    "demo/gpt-5.2-mini-pool",
    "demo/claude-opus-4-6",
    "demo/example-large",
    ...Array.from({ length: 10 }, (_, i) => `other/model-${i}`),
  ];
  let sid = "";
  const bridge = new FeishuSessionBridge({
    messenger,
    gate: new ApprovalGate(),
    defaultModel: models[0],
    listModels: () => models,
    createSession(id): FeishuSessionHost {
      sid = id;
      return { subscribe: () => () => {}, run: async () => ({ text: "ok", stopReason: "completed" }), abort() {}, setRequestedModel };
    },
  });

  await bridge.handleMessage({ chatId: "chat", senderType: "user", text: "/model" });
  expect(JSON.stringify(cards.at(-1))).toContain("collapsible_panel");
  expect(JSON.stringify(cards.at(-1))).toContain("14 available models");

  await bridge.handleMessage({ chatId: "chat", senderType: "user", text: "/model mini" });
  expect(JSON.stringify(cards.at(-1))).toContain('"kind":"pick_model"');
  expect(setRequestedModel).not.toHaveBeenCalled();

  await bridge.handleMessage({ chatId: "chat", senderType: "user", text: "/model large" });
  expect(setRequestedModel).toHaveBeenCalledWith("demo/example-large");
  expect(JSON.stringify(cards.at(-1))).toContain("Switched model to `demo/example-large`");

  const cb = await bridge.handleCardCallback(actionPayload({ kind: "pick_model", sessionId: sid, model: "demo/claude-opus-4-6" }));
  expect(cb.toast.type).toBe("info");
  expect(setRequestedModel).toHaveBeenCalledWith("demo/claude-opus-4-6");
});

it("strips leading @mention display names before routing group commands", () => {
  const msgChild = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: { end: vi.fn() }, kill: vi.fn() });
  const cardChild = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: { end: vi.fn() }, kill: vi.fn() });
  const spawn = vi.fn().mockReturnValueOnce(msgChild).mockReturnValueOnce(cardChild);
  const received: string[] = [];
  const source = new LarkCliEventSource({ spawn: spawn as never, botIds: ["ou_bot"], authorize: () => true });
  source.start({ handleMessage: (m) => received.push(m.text), handleCardCallback: () => {} });
  msgChild.stdout.write(JSON.stringify({
    chat_id: "oc_1",
    message_id: "om_1",
    message_type: "text",
    sender_id: "ou_1",
    sender_type: "user",
    content: "@examplebot /model mini",
    mentions: [{ key: "@_user_1", id: "ou_bot", name: "examplebot" }],
  }) + "\n");
  source.stop();
  expect(received).toEqual(["/model mini"]);
});

it("tracks meter-xray context watermark and renders it in the final card footer", async () => {
  const tracker = new TurnSnapshotTracker("s");
  const adapter = createIMAdapterModule({ tracker, onIMEvent() {} });
  await adapter.onEvent!({
    type: "module_event",
    sessionId: "s",
    module: "meter-xray",
    name: "meter",
    payload: { contextTokens: 12300, contextWindow: 872000 },
  });
  expect(tracker.snapshot.context).toEqual({ tokens: 12300, window: 872000 });
  const card = renderFeishuFinalCard(tracker.snapshot, "**Done**\nOK");
  expect(JSON.stringify(card)).toContain("ctx 12.3k / 872.0k (1.4%)");
});

it("reports a deferred model failure and cleans up before the next turn", async () => {
  const replyCard = vi.fn(async () => "reply");
  const unsubscribe = vi.fn();
  const run = vi.fn(async () => ({ text: "ok", stopReason: "completed" }));
  const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(), replyInThread: true,
    messenger: { sendCard: async () => "sent", replyCard, async patchCard() {} },
    createSession: () => ({ abort() {}, subscribe: () => unsubscribe, run,
      setRequestedModel(model) { if (model === "bad" && unsubscribe.mock.calls.length) throw new Error("unsupported choice"); },
    }),
  });
  const send = (messageId: string, text: string) => bridge.handleMessage({ senderType: "user", chatId: "a", chatType: "group", mentioned: true, messageId, text });
  await send("choice", "/model bad");
  await send("first", "hello");
  await send("second", "hello");
  expect(JSON.stringify(replyCard.mock.calls.at(-1))).toContain("unsupported choice");
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  await send("switch", "/model good");
  await send("third", "hello");
  expect(run).toHaveBeenCalledTimes(2);
});


it.each([200, 400])("classifies structured Feishu recall responses over HTTP %i", async status => {
  const client = new FeishuOpenApiClient({ appId: "app", appSecret: "test", fetch: async url =>
    String(url).includes("tenant_access_token")
      ? Response.json({ code: 0, tenant_access_token: "test", expire: 600 })
      : Response.json({ code: 230011, msg: "localized diagnostic" }, { status }) });
  await expect(client.replyCard("parent", renderFeishuApprovalCard(approval))).rejects.toMatchObject({ feishuReason: "message_recalled" });
});

it("filters foreign group commands before host handlers see stripped text", () => {
  const child = () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn() });
  const message = child();
  const spawn = vi.fn().mockReturnValueOnce(message).mockReturnValueOnce(child());
  const handleMessage = vi.fn(), onError = vi.fn();
  const source = new LarkCliEventSource({ spawn, onError, authorize: () => true, botIds: ["ou_self"] });
  source.start({ handleMessage, handleCardCallback: vi.fn() });
  const other = { key: "@_user_1", id: { open_id: "ou_other" }, name: "Other Bot" };
  const send = (message_id: string, content: string, extra = {}) => message.stdout.write(JSON.stringify({
    chat_id: "room", chat_type: "group", thread_id: "thread", message_id, sender_id: "owner",
    message_type: "text", mentions: [other], content, ...extra,
  }) + "\n");
  try {
    send("foreign", JSON.stringify({ text: "@_user_1 /stop" }));
    send("compact", "@Other Bot /stop", { mentions: [{ ...other, id: "ou_other" }] });
    for (const title of ["", "Title"]) {
      for (const prefix of ["@Other Bot", "@_user_1"]) {
        for (const command of ["/stop", "/wire unwire", "/line unwire"]) {
          const text = `${prefix} ${command}`;
          send(`${title}-${text}`, JSON.stringify({ en_us: { title, content: [[{ tag: "text", text }]] } }), { message_type: "post" });
        }
      }
    }
    send("unknown-chat-type", "@_user_1 /model next", { chat_type: undefined });
    expect(handleMessage).not.toHaveBeenCalled();
    send("self", "@_user_1 /stop", { mentions: [{ ...other, id: "ou_self" }] });
    send("plain", "/stop", { mentions: [] });
    send("interior", "why did @_user_1 /stop?");
    send("dm", "@_user_1 /stop", { chat_type: "p2p" });
    expect(handleMessage.mock.calls.map(([msg]) => msg.messageId)).toEqual(["self", "plain", "interior", "dm"]);
    expect(handleMessage.mock.calls[0]?.[0]).toMatchObject({ text: "/stop", mentioned: true });
    const post = JSON.stringify({ en_us: { title: "Title", content: [[{ tag: "text", text: "@Other Bot /stop" }]] } });
    send("self-post", post, { message_type: "post", mentions: [{ ...other, id: "ou_self" }] });
    expect(handleMessage.mock.calls.at(-1)?.[0]).toMatchObject({
      mentioned: true, rawText: "Title\n@Other Bot /stop", bodyText: "@Other Bot /stop", commandText: "/stop",
    });
    expect(onError).not.toHaveBeenCalled();
  } finally { source.stop(); }
});
