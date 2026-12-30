import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ApprovalGate, OnlyLoopsDaemon, LarkCliEventSource, LarkCliMessenger, PeerExchangeBroker, PersonalSendGate, SessionMesh, createFeishuPeerReplySource, createFeishuPeerTransport } from "../src/index.js";
import type { OnlyLoopsKernel, PeerEntry, PeerExchangeOptions, PeerInboundMessage } from "../src/index.js";
import { peerCommand } from "../src/modules/peer-exchange/cli.js";

const directory: PeerEntry[] = ["B", "C", "D", "E"].map(name => ({ name, chatId: name === "E" ? "elsewhere" : "room", kind: "agent", matchSenderIds: [name], mentionId: name }));
const close: PeerExchangeBroker[] = [];
afterEach(() => { for (const b of close.splice(0)) b.close(); vi.useRealTimers(); vi.restoreAllMocks(); });
const context = { sessionId: "session", ownerActorId: "owner", confirmChatId: "private" };
const ask = { ...context, peers: ["B", "C"], question: "review", waitMs: 100 };
const tick = () => vi.advanceTimersByTimeAsync(0);
function setup(opts: Partial<PeerExchangeOptions> = {}) {
  let emit: (m: PeerInboundMessage) => void = () => {};
  let seq = 0;
  const send = vi.fn(async () => ({ messageId: `sent-${++seq}`, threadId: "thread" }));
  const history = vi.fn(async (): Promise<PeerInboundMessage[]> => []);
  const broker = new PeerExchangeBroker({ peers: directory, transport: { sendAsBot: send },
    replySource: { subscribe(fn) { emit = fn; return () => { emit = () => {}; }; }, fetchHistory: history }, ...opts });
  close.push(broker);
  const msg = (senderId: string, text: string, fields: Partial<PeerInboundMessage> = {}) => ({
    senderId, text, messageId: String(++seq), chatId: "room", threadId: "thread", createdAtMs: Date.now(), ...fields,
  });
  return { broker, msg, send, emit: (m: PeerInboundMessage) => emit(m), history };
}

it.each(["all", "any"] as const)("waits for %s targets and includes correlated external context", async waitFor => {
  vi.useFakeTimers();
  const { broker, send, emit, msg } = setup({ maxReplyBytes: 100 });
  const p = broker.askPeer({ ...ask, waitFor });
  await tick();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ mentions: [{ id: "B", name: "B" }, { id: "C", name: "C" }] }));
  emit(msg("C", "wrong thread", { threadId: "another" }));
  emit(msg("D", "review context"));
  emit(msg("guest", "🙂".repeat(100)));
  emit(msg("B", "answer"));
  await tick();
  if (waitFor === "all") emit(msg("C", "second"));
  const r = await p;
  expect(r.status).toBe("answered");
  expect(r.pendingPeers).toEqual(waitFor === "all" ? [] : ["C"]);
  expect(r.replies.slice(0, 3).map(reply => reply.source)).toEqual(["other_peer", "participant", "target_peer"]);
  expect(r.replies[1]?.text).toMatch(/^\[Untrusted external participant/);
  expect(Buffer.byteLength(r.replies[1]!.text)).toBeLessThanOrEqual(100);
  expect(r.replies[1]!.text).not.toContain("�");
});

it("continues partial rounds and rejects unknown or cross-chat peers before sending", async () => {
  vi.useFakeTimers();
  const { broker, emit, msg, send } = setup();
  const waiting = broker.askPeer(ask);
  await tick(); emit(msg("B", "first")); await vi.advanceTimersByTimeAsync(100);
  const { exchangeId, status, pendingPeers } = await waiting;
  expect([status, pendingPeers]).toEqual(["partial", ["C"]]);
  await expect(broker.askPeer({ ...ask, peers: ["B", "E"] })).rejects.toThrow(/one chat/);
  await expect(broker.askPeer({ ...ask, peers: "E", exchangeId })).rejects.toThrow(/another chat/);
  await expect(broker.askPeer({ ...ask, peers: "unknown" })).rejects.toThrow(/Unknown peer/);
  const watch = broker.watchPeer({ ...context, exchangeId });
  await tick(); emit(msg("C", "second"));
  expect(await watch).toMatchObject({ status: "answered", pendingPeers: [] });
  expect(send).toHaveBeenCalledOnce();
});

it("reads buffered and historical replies before explicit or implicit continuation", async () => {
  const { broker, emit, msg, send, history } = setup();
  const { exchangeId } = await broker.askPeer({ ...ask, waitMs: 0 });
  const reply = msg("B", "one"); emit(reply);
  history.mockResolvedValue([reply]);
  expect(await broker.askPeer(ask)).toMatchObject({ status: "unread", exchangeId, replies: [{ peer: "B" }] });
  history.mockResolvedValue([reply, msg("C", "two")]);
  expect(await broker.askPeer({ ...ask, exchangeId })).toMatchObject({ status: "unread", replies: [{ peer: "C" }] });
  expect(send).toHaveBeenCalledOnce();
});

it.each(["Working", "Completed"])("accepts %s as a reply without a progress signal", async text => {
  const { broker, msg, emit } = setup();
  const { exchangeId } = await broker.askPeer({ ...ask, peers: "B", waitMs: 0 });
  emit(msg("B", text));
  expect(await broker.watchPeer({ ...context, exchangeId, waitMs: 0 })).toMatchObject({ status: "answered" });
});

it("ignores progress and refreshes a patched card before settlement and watch", async () => {
  let emit!: (msg: PeerInboundMessage) => void;
  const readMessage = vi.fn();
  const { broker, msg } = setup({ replySource: { subscribe(fn) { emit = fn; return () => {}; }, readMessage } });
  const { exchangeId } = await broker.askPeer({ ...ask, peers: "B", waitMs: 0 });
  emit(msg("B", "almost", { isProgress: true }));
  const card = msg("B", "Working", { isCard: true, isProgress: true });
  emit(card);
  expect(await broker.watchPeer({ ...context, exchangeId, waitMs: 0 })).toMatchObject({ status: "pending", pendingPeers: ["B"] });
  readMessage.mockResolvedValue({ ...card, isProgress: false, text: "patched answer" });
  expect(await broker.watchPeer({ ...context, exchangeId, waitMs: 0 })).toMatchObject({ status: "answered", replies: [{ text: expect.stringContaining("patched answer") }] });
  expect(readMessage).toHaveBeenCalledWith(card.messageId);
});

it.each([true, false])("coalesces late replies into one mesh wake (all peers answered: %s)", async all => {
  vi.useFakeTimers();
  const dispatchTurn = vi.fn(async () => ({ text: "ok", turns: 1, stopReason: "completed" as const }));
  const mesh = new SessionMesh({ dispatchTurn });
  mesh.registerSession({ ...context, cwd: ".", sessionDir: ".", kernel: { run: dispatchTurn, abort() {} } });
  const { broker, emit, msg } = setup({ settleDebounceMs: 50, maxWakeBytes: 180, onPeerWake: (id, item) => mesh.deliverWake(id, item) });
  await broker.askPeer({ ...ask, waitMs: 0 });
  emit(msg("B", "first")); await vi.advanceTimersByTimeAsync(30);
  expect(dispatchTurn).not.toHaveBeenCalled();
  emit(msg(all ? "C" : "guest", "second"));
  if (!all) { expect(dispatchTurn).not.toHaveBeenCalled(); await vi.advanceTimersByTimeAsync(50); }
  expect(dispatchTurn).toHaveBeenCalledOnce();
  expect(dispatchTurn).toHaveBeenCalledWith("session", expect.stringContaining("first"), { kind: "wake", items: [{ kind: "peer_reply", sourceSessionId: expect.any(String), createdAt: expect.any(String), text: expect.stringContaining("second") }] });
  await mesh.close();
});

it.each([true, false])("ignores personal echoes and yields on manual owner input (receipt ID: %s)", async hasId => {
  vi.useFakeTimers();
  const { broker, emit, msg } = setup({ peers: [{ ...directory[0]!, channel: "personal" }], transport: {
    sendAsPersonal: async () => ({ messageId: hasId ? "out" : undefined, threadId: "thread" }),
  } });
  const p = broker.askPeer({ ...ask, peers: "B" }); await tick();
  emit(msg("owner", hasId ? "rendered differently" : " review ", { messageId: "out" }));
  emit(msg("owner", "pause here"));
  expect(await p).toMatchObject({ status: "yielded_to_owner", pendingPeers: ["B"], replies: [{ source: "owner", text: "pause here" }] });
});

it("refuses auto fallback to personal send and serializes explicit personal sends via ephemeral cards", async () => {
  vi.useFakeTimers();
  let seq = 0;
  const messenger = {
    sendCard: vi.fn(async () => "public-card"),
    replyCard: vi.fn(async () => "public-reply"),
    patchCard: vi.fn(async () => {}),
    sendEphemeralCard: vi.fn(async () => `eph-${++seq}`),
    deleteEphemeralCard: vi.fn(async () => {}),
  };
  const sendAsMe = vi.fn(async (req: { clientMessageKey: string; targetId: string; accountId: string }) => ({
    nativeMessageId: `native-${seq}`,
    targetId: req.targetId,
    accountId: req.accountId,
    clientMessageKey: req.clientMessageKey,
    rootId: "root",
    threadId: "thread",
  }));
  const gate = new PersonalSendGate({
    messenger: messenger as unknown as LarkCliMessenger,
    accountId: "acct-1",
    ownerIds: ["owner"],
    personalTransport: {
      accountId: "acct-1",
      resolveTarget: async (to: string) => ({ id: to, label: to, ownershipVerified: true }),
      resolveReply: async (replyTo: string) => ({ openMessageId: replyTo, targetChatId: "room", authorVerified: true, replyInThread: true }),
      sendAsMe,
    },
  });
  const membership = vi.fn(async () => false);
  const transport = { ...createFeishuPeerTransport({ messenger: messenger as unknown as LarkCliMessenger, personalGate: gate }), isBotInChat: membership };
  // auto MUST NOT silently switch to personal when bot is absent
  const autoBroker = setup({ transport, peers: [{ ...directory[0]!, channel: "auto", askPolicy: "auto" }] }).broker;
  await expect(autoBroker.askPeer({ ...ask, peers: "B", waitMs: 0 })).rejects.toThrow(/automatic switching to personal send is disabled/);
  expect(sendAsMe).not.toHaveBeenCalled();

  // Explicit personal channel uses owner-only ephemeral confirmation cards and never allowlists
  const { broker } = setup({ transport, peers: directory.map(p => ({ ...p, channel: "personal", askPolicy: "auto" })), maxThreadMessagesPerHour: 1 });
  const first = broker.askPeer({ ...ask, peers: "D", waitMs: 0 }); await tick();
  const card0 = messenger.sendEphemeralCard.mock.calls[0]![2];
  const draft0 = card0.body.elements.find((el: { tag: string }) => el.tag === "button").behaviors[0].value.draftId;
  expect(await gate.handleAction({ kind: "personal_send_once", draftId: draft0, actorId: "guest", chatId: "private", cardMessageId: "eph-1" })).toBe(false);
  expect(await gate.handleAction({ kind: "personal_send_once", draftId: draft0, actorId: "owner", chatId: "room", cardMessageId: "eph-1" })).toBe(false);
  expect(await gate.handleAction({ kind: "personal_send_allowlist", draftId: draft0, actorId: "owner", chatId: "private", cardMessageId: "eph-1" })).toBe(false);
  await gate.handleAction({ kind: "personal_send_once", draftId: draft0, actorId: "owner", chatId: "private", cardMessageId: "eph-1" });
  const exchange = await first;
  expect(sendAsMe).toHaveBeenCalledWith(expect.objectContaining({ targetId: "room", mentions: [{ id: "D", name: "D" }] }));
  const second = broker.askPeer({ ...ask, peers: "B", exchangeId: exchange.exchangeId, waitMs: 0 }); await tick();
  const card1 = messenger.sendEphemeralCard.mock.calls[2]![2];
  const draft1 = card1.body.elements.find((el: { tag: string }) => el.tag === "button").behaviors[0].value.draftId;
  await gate.handleAction({ kind: "personal_send_once", draftId: draft1, actorId: "owner", chatId: "private", cardMessageId: "eph-3" });
  await second;
  expect(sendAsMe).toHaveBeenCalledWith(expect.objectContaining({ replyTo: "root", replyInThread: true }));
});

it("masks bot requests and enforces safe bot mentions without falling back to personal", async () => {
  const confirmBot = vi.fn(async () => true), sendAsBot = vi.fn(async () => ({ messageId: "bot" }));
  const b = setup({ transport: { sendAsBot, confirmBot }, maxAsksPerSession: 1, knownSecrets: ["synthetic-marker"] }).broker;
  await b.askPeer({ ...ask, waitMs: 0 });
  await b.askPeer({ ...ask, peers: "D", question: "synthetic-marker", waitMs: 0 });
  expect(confirmBot).toHaveBeenCalledWith(expect.objectContaining({ ownerActorId: "owner", text: "[REDACTED:secret]" }));
  await b.tellPeer({ ...context, peers: "B", message: "<at user_id=\"all\">everyone</at>" });
  expect(sendAsBot).toHaveBeenLastCalledWith(expect.objectContaining({ mentions: [{ id: "B", name: "B" }], text: expect.not.stringContaining("<at ") }));
  await b.tellPeer({ ...context, peers: "B", message: "quiet notice", mention: false });
  expect(sendAsBot).toHaveBeenLastCalledWith(expect.objectContaining({ mentions: [] }));
});

it("routes active app cards separately from authorized chat tasks", async () => {
  const child = () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn() });
  const message = child();
  const source = createFeishuPeerReplySource(new LarkCliMessenger());
  const captured = vi.fn(); source.subscribe(captured);
  const events = new LarkCliEventSource({ spawn: vi.fn().mockReturnValueOnce(message).mockReturnValueOnce(child()), authorize: (_chat, actor) => actor === "owner",
    onPeerMessage: source.onPeerMessage, shouldCapturePeer: msg => msg.threadId === "thread" });
  const handleMessage = vi.fn(); events.start({ handleMessage, handleCardCallback: vi.fn() });
  try {
    const row = { chat_id: "room", sender_id: "B", sender_type: "app", message_type: "interactive", thread_id: "thread", message_id: "card", content: '{"body":{"elements":[{"tag":"markdown","content":"answer"}]}}' };
    message.stdout.write(JSON.stringify(row) + "\n");
    expect(captured).toHaveBeenCalledWith(expect.objectContaining({ text: "answer", isCard: true, senderType: "app" }));
    expect(handleMessage).not.toHaveBeenCalled();
    message.stdout.write(JSON.stringify({ ...row, message_type: "text", thread_id: "normal", message_id: "task", sender_id: "owner", content: "task" }) + "\n");
    expect(handleMessage).toHaveBeenCalledOnce();
  } finally { events.stop(); }
});

it("uses scoped RPC identities for all peer commands and ignores client approval context", async () => {
  const { broker, send } = setup();
  const root = mkdtempSync(join(tmpdir(), "peer-rpc-"));
  let token = "";
  const daemon = new OnlyLoopsDaemon({ sessionsRoot: root, peerBroker: broker, factory: { createSession(spec) {
    token = spec.sessionToken!;
    return { subscribe: () => () => {} } as unknown as OnlyLoopsKernel;
  } } });
  try {
    const { url } = await daemon.listenTcp();
    const { sessionId } = daemon.createManagedSession({ cwd: root });
    const flags = { from: sessionId, token, url, json: true };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const last = () => JSON.parse(log.mock.calls.at(-1)![0]);
    await peerCommand(["list"], flags); expect(last()).toHaveLength(4);
    await peerCommand(["ask"], { ...flags, to: "B,C", prompt: "review", "wait-for": "any", "wait-ms": "0" });
    const { exchangeId } = last(); expect(last().pendingPeers).toEqual(["B", "C"]);
    await peerCommand(["watch"], { ...flags, exchange: exchangeId, "wait-ms": "0" }); expect(last().status).toBe("pending");
    await peerCommand(["tell", "done"], { ...flags, to: "D" }); expect(last().status).toBe("sent");
    for (const action of ["list", "ask", "watch", "tell"]) await expect(peerCommand([action], { ...flags, from: "other" })).rejects.toThrow(/another session/);
    expect(send).toHaveBeenCalledTimes(2);
  } finally { await daemon.close(); rmSync(root, { recursive: true, force: true }); }
});

it("binds bot confirmation to the host owner and charges a successful send once", async () => {
  const gate = new ApprovalGate();
  const runner = vi.fn(async () => '{"data":{"message_id":"message"}}');
  const messenger = new LarkCliMessenger({ runner });
  const broker = setup({ peers: directory.map(p => ({ ...p, askPolicy: "confirm" })), transport: createFeishuPeerTransport({ messenger, approvalGate: gate }) }).broker;
  const send = broker.tellPeer({ ...context, peers: "B", message: "notice" });
  await vi.waitFor(() => expect(gate.listPending()).toHaveLength(1));
  const request = gate.listPending()[0]!;
  expect(gate.resolve(request.requestId, true, { actorId: "guest" })).toBe(false);
  expect(runner).toHaveBeenCalledTimes(1);
  expect(gate.resolve(request.requestId, true, { actorId: "owner" })).toBe(true);
  expect(await send).toMatchObject({ status: "sent" });
  expect(runner).toHaveBeenCalledTimes(2);
});

it("filters an early personal echo after matching the actual receipt ID", async () => {
  vi.useFakeTimers();
  let finish!: (value: { messageId: string }) => void;
  const sendAsPersonal = () => new Promise<{ messageId: string }>(resolve => { finish = resolve; });
  const { broker, emit, msg } = setup({ peers: [{ ...directory[0]!, channel: "personal" }], transport: { sendAsPersonal } });
  const p = broker.askPeer({ ...ask, peers: "B" }); await tick();
  emit(msg("owner", "rendered mention and question", { messageId: "out", threadId: undefined }));
  finish({ messageId: "out" }); await tick();
  emit(msg("B", "answer", { threadId: undefined }));
  expect(await p).toMatchObject({ status: "answered", replies: [{ source: "target_peer" }] });
});

it("cancels waits, yields on host request and evicts a settled exchange at capacity", async () => {
  vi.useFakeTimers();
  const { broker, emit, msg } = setup({ maxExchanges: 1 });
  const first = broker.askPeer({ ...ask, peers: "B" }); await tick();
  broker.yieldToOwner("session");
  const { exchangeId, status } = await first; expect(status).toBe("yielded_to_owner");
  const signal = new AbortController();
  const watch = broker.watchPeer({ ...context, exchangeId, signal: signal.signal });
  const stopped = expect(watch).rejects.toThrow(/abort/i); await tick(); signal.abort(); await stopped;
  await expect(broker.askPeer({ ...ask, peers: "D" })).rejects.toThrow(/capacity/);
  emit(msg("B", "late answer"));
  const next = broker.askPeer({ ...ask, peers: "C" });
  const closed = expect(next).rejects.toThrow(/abort/i);
  await tick(); broker.close(); await closed;
  expect(vi.getTimerCount()).toBe(0);
});

it("clears woken unread replies on delivery, keeps them on wake error, and handles clock skew, tell watch, and edge guards", async () => {
  vi.useFakeTimers();
  let failWake = false;
  const onPeerWake = vi.fn(() => { if (failWake) throw new Error("wake failed"); });
  const onError = vi.fn();
  const { broker, send, emit, msg } = setup({ maxExchanges: undefined, settleDebounceMs: undefined, onPeerWake, onError });
  const first = await broker.askPeer({ ...ask, peers: "B", waitMs: 0 });
  // Clock skew: explicit thread reply with createdAtMs earlier than ex.since still matches
  emit(msg("B", "skewed answer", { createdAtMs: Date.now() - 5000 }));
  expect(onPeerWake).toHaveBeenCalledOnce();
  // Delivered wake was removed from ex.unread, so follow-up askPeer sends instead of bouncing with unread
  await broker.askPeer({ ...ask, peers: "B", exchangeId: first.exchangeId, question: "follow-up", waitMs: 0 });
  expect(send).toHaveBeenCalledTimes(2);
  // If onPeerWake throws, reply stays in ex.unread
  failWake = true;
  emit(msg("B", "kept on error"));
  expect(onError).toHaveBeenCalledOnce();
  expect(await broker.askPeer({ ...ask, peers: "B", exchangeId: first.exchangeId, waitMs: 0 })).toMatchObject({ status: "unread", replies: [{ text: expect.stringContaining("kept on error") }] });
  expect(send).toHaveBeenCalledTimes(2);
  // tellPeer marks exchange as sent so replies on that exchangeId are captured
  const toldSetup = setup();
  const told = await toldSetup.broker.tellPeer({ ...context, peers: "C", message: "heads up" });
  toldSetup.emit(toldSetup.msg("C", "noted"));
  expect(await toldSetup.broker.watchPeer({ ...context, exchangeId: told.exchangeId, waitMs: 0 })).toMatchObject({ status: "answered", replies: [{ peer: "C", text: expect.stringContaining("noted") }] });
  // Closed SessionMesh ignores external deliverWake
  const mesh = new SessionMesh();
  mesh.registerSession({ ...context, cwd: ".", sessionDir: ".", kernel: { run: vi.fn(), abort() {} } });
  await mesh.close();
  expect(mesh.deliverWake("session", { kind: "peer_reply", sourceSessionId: first.exchangeId, text: "late" })).toBe("queued");
  // LarkCliMessenger passes card_msg_content_type for Schema 2.0 cards
  const runner = vi.fn(async () => '{"data":{"items":[]}}');
  const messenger = new LarkCliMessenger({ runner });
  await messenger.getMessage("om_card");
  await messenger.listThreadMessages("omt_thread");
  expect(runner).toHaveBeenNthCalledWith(1, expect.arrayContaining(["--params", JSON.stringify({ card_msg_content_type: "user_card_content" })]), "");
  expect(runner).toHaveBeenNthCalledWith(2, expect.arrayContaining(["--params", JSON.stringify({ container_id_type: "thread", container_id: "omt_thread", page_size: 50, sort_type: "ByCreateTimeDesc", card_msg_content_type: "user_card_content" })]), "");
});

it("allows open same-chat collaboration without a static peer allowlist", async () => {
  vi.useFakeTimers();
  let listener: ((m: PeerInboundMessage) => void) | undefined;
  const send = vi.fn(async () => ({ messageId: `out-${send.mock.calls.length}`, rootId: `root-${send.mock.calls.length}`, threadId: `th-${send.mock.calls.length}` }));
  const broker = new PeerExchangeBroker({
    defaultChatId: "oc_team",
    transport: { sendAsBot: send },
    replySource: { subscribe: fn => { listener = fn; return () => { listener = undefined; }; } },
  });
  close.push(broker);

  // 1. Address a colleague by platform open_id with zero preconfigured peers
  const byId = broker.askPeer({ sessionId: "s1", ownerActorId: "ou_owner", peers: "ou_colleague1", question: "status?", waitMs: 500 });
  await tick();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
    chatId: "oc_team",
    mentions: [{ id: "ou_colleague1", name: "ou_colleague1" }],
  }));
  listener!({ messageId: "m1", chatId: "oc_team", threadId: "th-1", rootId: "root-1", senderId: "ou_colleague1", text: "all green", createdAtMs: Date.now() });
  expect(await byId).toMatchObject({ status: "answered", replies: [{ source: "target_peer", text: expect.stringContaining("all green") }] });

  // 2. Observed participants become addressable by name without a static allowlist
  broker.observeParticipant("oc_team", { id: "ou_bot2", name: "helper", kind: "bot" });
  expect(broker.listPeers("oc_team")).toEqual(expect.arrayContaining([expect.objectContaining({ name: "helper", chatId: "oc_team" })]));
  const byName = broker.askPeer({ sessionId: "s1", ownerActorId: "ou_owner", peers: "helper", question: "review?", waitMs: 500 });
  await tick();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
    chatId: "oc_team",
    mentions: [{ id: "ou_bot2", name: "helper" }],
  }));
  listener!({ messageId: "m2", chatId: "oc_team", threadId: "th-2", rootId: "root-2", senderId: "ou_bot2", text: "lgtm", createdAtMs: Date.now() });
  expect(await byName).toMatchObject({ status: "answered", replies: [{ peer: "helper", source: "target_peer", text: expect.stringContaining("lgtm") }] });

  // 3. Open ask without --to posts to the active chat and resolves on the first colleague reply
  const openAsk = broker.askPeer({ sessionId: "s1", ownerActorId: "ou_owner", chatId: "oc_team", question: "anyone free?", waitMs: 500 });
  await tick();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: "oc_team", mentions: [] }));
  listener!({ messageId: "m3", chatId: "oc_team", threadId: "th-3", rootId: "root-3", senderId: "ou_other", text: "I am", createdAtMs: Date.now() });
  expect(await openAsk).toMatchObject({ status: "answered", replies: [{ source: "target_peer", text: expect.stringContaining("I am") }] });

  // 4. Cross-chat isolation: pinned chatId never resolves observed participants from another chat
  broker.observeParticipant("oc_other", { id: "ou_other_bot", name: "other_bot", kind: "bot" });
  const pinned = broker.tellPeer({ sessionId: "s1", ownerActorId: "ou_owner", chatId: "oc_team", peers: "other_bot", message: "stay in team" });
  await tick();
  await pinned;
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ chatId: "oc_team", mentions: [] }));

  // 5. Undefined senderType on inbound messages preserves existing observed participant kind
  broker.observeParticipant("oc_team", { id: "ou_alice", name: "alice", kind: "person" });
  listener!({ messageId: "m4", chatId: "oc_team", senderId: "ou_alice", text: "hi", createdAtMs: Date.now() });
  expect(broker.listPeers("oc_team").find(p => p.name === "alice")?.kind).toBe("person");
});

it("merges resolvePeers in listPeersAsync, classifies open-ask static-peer replies consistently, and bounds observed chats", async () => {
  vi.useFakeTimers();
  let listener: ((m: PeerInboundMessage) => void) | undefined;
  const send = vi.fn(async () => ({ messageId: `out-${send.mock.calls.length}`, rootId: `root-${send.mock.calls.length}`, threadId: `th-${send.mock.calls.length}` }));
  const broker = new PeerExchangeBroker({
    peers: [{ name: "static_colleague", kind: "agent", chatId: "oc_a", mentionId: "ou_static", matchSenderIds: ["ou_static"] }],
    defaultChatId: "oc_a",
    maxExchanges: 2,
    resolvePeers: async chatId => [{ name: "live_member", kind: "person", chatId, mentionId: "ou_live", matchSenderIds: ["ou_live"] }],
    transport: { sendAsBot: send },
    replySource: { subscribe: fn => { listener = fn; return () => { listener = undefined; }; } },
  });
  close.push(broker);

  const listed = await broker.listPeersAsync("oc_a");
  expect(listed.map(p => p.name)).toEqual(expect.arrayContaining(["static_colleague", "live_member"]));

  // Open ask without --to classifies static peer reply as target_peer
  const openAsk = broker.askPeer({ sessionId: "s1", ownerActorId: "ou_owner", chatId: "oc_a", question: "who is here?", waitMs: 500 });
  await tick();
  listener!({ messageId: "m1", chatId: "oc_a", threadId: "th-1", rootId: "root-1", senderId: "ou_static", text: "here", createdAtMs: Date.now() });
  expect(await openAsk).toMatchObject({ status: "answered", replies: [{ peer: "static_colleague", source: "target_peer" }] });

  // Outer observed chat map is bounded by maxExchanges (2)
  broker.observeParticipant("oc_1", { id: "ou_1", name: "u1" });
  broker.observeParticipant("oc_2", { id: "ou_2", name: "u2" });
  broker.observeParticipant("oc_3", { id: "ou_3", name: "u3" });
  expect(broker.listPeers("oc_1")).toEqual([]);
  expect(broker.listPeers("oc_2").map(p => p.name)).toEqual(["u2"]);
  expect(broker.listPeers("oc_3").map(p => p.name)).toEqual(["u3"]);
});
