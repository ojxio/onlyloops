import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFeishuPeerTransport,
  createPersonalSendModule,
  FeishuSessionBridge,
  isReceiptVerified,
  nextOccurrenceUtc,
  parseFeishuCardCallback,
  parsePersonalSendCommand,
  PersonalScheduleRunner,
  PersonalSendGate,
  PersonalSendPreconditionError,
  PersonalSendStore,
  PersonalSendUnknownError,
  renderFeishuPersonalSendCard,
  resolveLocalTimeUtc,
  ApprovalGate,
  type FeishuCard,
  type LarkCliMessenger,
  type PersonalSendRequest,
  type PersonalTransport,
} from "../src/index.js";

function makeEphemeralMessenger() {
  let seq = 0;
  return {
    sendCard: vi.fn(async () => "public-card"),
    replyCard: vi.fn(async () => "public-reply"),
    patchCard: vi.fn(async () => {}),
    sendEphemeralCard: vi.fn(async (_chatId: string, _openId: string, _card: FeishuCard) => `eph-${++seq}`),
    deleteEphemeralCard: vi.fn(async (_id: string) => {}),
  };
}

function makeTransport(overrides: Partial<PersonalTransport> = {}) {
  const sendAsMe = vi.fn(async (req: PersonalSendRequest) => ({
    nativeMessageId: "nat-1",
    targetId: req.targetId,
    accountId: req.accountId,
    clientMessageKey: req.clientMessageKey,
  }));
  const transport: PersonalTransport = {
    accountId: "acct-1",
    accountLabel: "Work",
    resolveTarget: vi.fn(async (to: string) => ({
      id: to === "groupA" ? "chat-a" : to,
      label: to === "groupA" ? "Release Group A" : to,
      kind: "chat" as const,
      organization: "Org A",
      ownershipVerified: true,
    })),
    resolveReply: vi.fn(async (replyTo: string, target) => ({
      openMessageId: replyTo,
      nativeMessageId: `n_${replyTo}`,
      rootOpenMessageId: `root_${replyTo}`,
      rootNativeMessageId: `n_root_${replyTo}`,
      targetChatId: target.id,
      replyInThread: true,
      authorVerified: true,
    })),
    resolveMentions: vi.fn(async (mentions) => mentions.map((m) => ({ ...m, isBot: false }))),
    sendAsMe,
    ...overrides,
  };
  return { transport, sendAsMe };
}

function buttonsOf(card: FeishuCard): Array<{ onlyloops_action?: string; draftId?: string; taskId?: string; version?: number; executionId?: string }> {
  return card.body.elements.flatMap((el) =>
    el.tag === "button" ? [el.behaviors[0].value as Record<string, unknown>] : [],
  );
}

describe("personal-send v3: identity, addressing, self-trigger prevention & ephemeral cards", () => {
  const stores: PersonalSendStore[] = [];
  afterEach(() => {
    while (stores.length) stores.pop()!.close();
    vi.useRealTimers();
  });

  it("fails closed when ownerActorId is missing or ephemeral messaging is unavailable", async () => {
    const { transport, sendAsMe } = makeTransport();
    const messenger = makeEphemeralMessenger();
    const gate = new PersonalSendGate({ messenger, personalTransport: transport, accountId: "acct-1", ownerIds: ["owner"] });

    const noOwner = await gate.draft({ sessionId: "s1", chatId: "confirm", to: "groupA", text: "hi" });
    expect(noOwner).toMatchObject({ status: "failed", errorCode: "owner_missing" });
    const badOwner = await gate.draft({ sessionId: "s1", ownerActorId: "guest", chatId: "confirm", to: "groupA", text: "hi" });
    expect(badOwner).toMatchObject({ status: "failed", errorCode: "owner_unauthorized" });
    expect(messenger.sendEphemeralCard).not.toHaveBeenCalled();

    const publicOnly = { sendCard: vi.fn(async () => "pub"), replyCard: vi.fn(async () => "pub"), patchCard: vi.fn(async () => {}) };
    const gateNoEph = new PersonalSendGate({ messenger: publicOnly, personalTransport: transport, accountId: "acct-1", ownerIds: ["owner"] });
    const res = await gateNoEph.draft({ sessionId: "s1", ownerActorId: "owner", chatId: "confirm", to: "groupA", text: "hi" });
    expect(res).toMatchObject({ status: "failed", errorCode: "ephemeral_unavailable" });
    expect(publicOnly.sendCard).not.toHaveBeenCalled();
    expect(sendAsMe).not.toHaveBeenCalled();
  });

  it("rejects ambiguous, unverified, cross-chat, and self-triggering targets/mentions", async () => {
    const messenger = makeEphemeralMessenger();
    const ambiguous = makeTransport({
      resolveTarget: async () => [
        { id: "c1", label: "Ops", ownershipVerified: true },
        { id: "c2", label: "Ops", ownershipVerified: true },
      ],
    });
    const g1 = new PersonalSendGate({ messenger, personalTransport: ambiguous.transport, accountId: "acct-1", ownerIds: ["owner"] });
    expect(await g1.draft({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "Ops", text: "hi" }))
      .toMatchObject({ status: "failed", errorCode: "target_ambiguous" });

    const unverified = makeTransport({ resolveTarget: async () => ({ id: "c1", ownershipVerified: false }) });
    const g2 = new PersonalSendGate({ messenger, personalTransport: unverified.transport, accountId: "acct-1", ownerIds: ["owner"] });
    expect(await g2.draft({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "c1", text: "hi" }))
      .toMatchObject({ status: "failed", errorCode: "target_unverified" });

    const base = makeTransport();
    const g3 = new PersonalSendGate({
      messenger,
      personalTransport: base.transport,
      accountId: "acct-1",
      ownerIds: ["owner"],
      botIds: ["bot-self"],
      isAutoReplyGroup: (id) => id === "auto-group",
      isAnchoredBotThread: (id) => id === "anchored-thread",
    });
    expect(await g3.draft({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "bot-self", text: "hi" }))
      .toMatchObject({ status: "failed", errorCode: "self_trigger_bot_dm" });
    expect(await g3.draft({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "auto-group", text: "hi" }))
      .toMatchObject({ status: "failed", errorCode: "self_trigger_auto_group" });
    expect(await g3.draft({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "groupA", text: "hi", mentions: [{ id: "all", name: "all" }] }))
      .toMatchObject({ status: "failed", errorCode: "mention_all_blocked" });
    expect(await g3.draft({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "groupA", text: "hi", mentions: [{ id: "bot-self", name: "Bot" }] }))
      .toMatchObject({ status: "failed", errorCode: "self_trigger_mention_bot" });

    const crossChat = makeTransport({
      resolveReply: async () => ({ openMessageId: "m1", targetChatId: "other-chat", authorVerified: true, replyInThread: true }),
    });
    const g4 = new PersonalSendGate({ messenger, personalTransport: crossChat.transport, accountId: "acct-1", ownerIds: ["owner"] });
    expect(await g4.draft({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "groupA", text: "hi", replyTo: "m1" }))
      .toMatchObject({ status: "failed", errorCode: "reply_cross_chat" });
  });

  it("reuses identical pending drafts within the same turn, shows redaction notice, and suppresses exact echoes", async () => {
    const messenger = makeEphemeralMessenger();
    const { transport, sendAsMe } = makeTransport();
    const store = new PersonalSendStore(":memory:");
    stores.push(store);
    const gate = new PersonalSendGate({ messenger, personalTransport: transport, accountId: "acct-1", ownerIds: ["owner"], store });

    const d1 = await gate.draft({
      sessionId: "s1",
      turnKey: "t1",
      ownerActorId: "owner",
      chatId: "confirm-chat",
      to: "groupA",
      text: "Here is key sk-1234567890abcdefghijklmnop",
    });
    expect(d1.status).toBe("pending");
    expect(d1.reused).toBe(false);
    expect(d1.redacted).toBe(true);
    const cardJson = JSON.stringify(messenger.sendEphemeralCard.mock.calls[0]![2]);
    expect(cardJson).toContain("redacted");

    // Same turn + identical draft reuses the existing private card.
    const d2 = await gate.draft({
      sessionId: "s1",
      turnKey: "t1",
      ownerActorId: "owner",
      chatId: "confirm-chat",
      to: "groupA",
      text: "Here is key sk-1234567890abcdefghijklmnop",
    });
    expect(d2.reused).toBe(true);
    expect(d2.draftId).toBe(d1.draftId);
    expect(messenger.sendEphemeralCard).toHaveBeenCalledTimes(1);

    // Approve once -> exact echo tracked by nativeMessageId only.
    const approved = await gate.handleAction({
      kind: "personal_send_once",
      draftId: d1.draftId!,
      actorId: "owner",
      chatId: "confirm-chat",
      cardMessageId: "eph-1",
    });
    expect(approved).toBe(true);
    expect(sendAsMe).toHaveBeenCalledTimes(1);
    expect(gate.isOwnPersonalEcho("nat-1")).toBe(true);
    expect(gate.isOwnPersonalEcho("different-id")).toBe(false);

    const bridge = new FeishuSessionBridge({ messenger, personalGate: gate, gate: new ApprovalGate(), createSession: vi.fn() });
    const echoResult = await bridge.handleMessage({ chatId: "chat-a", chatType: "group", messageId: "nat-1", senderId: "owner", text: "echo" });
    expect(echoResult).toEqual({ status: "ignored", reason: "own_personal_echo" });
  });

  it("distinguishes precondition failure vs ambiguous unknown outcomes and never retries", async () => {
    const messenger = makeEphemeralMessenger();
    const { transport, sendAsMe } = makeTransport();
    const store = new PersonalSendStore(":memory:");
    stores.push(store);
    const gate = new PersonalSendGate({ messenger, personalTransport: transport, accountId: "acct-1", ownerIds: ["owner"], store });

    // Pre-send rejection -> failed
    sendAsMe.mockRejectedValueOnce(new PersonalSendPreconditionError("rate limited", "pre_rejected"));
    const dFail = await gate.draft({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "groupA", text: "hi" });
    await gate.handleAction({ kind: "personal_send_once", draftId: dFail.draftId!, actorId: "owner", chatId: "c", cardMessageId: dFail.cardMessageId! });
    expect(await dFail.outcome).toMatchObject({ status: "failed", errorCode: "pre_rejected" });

    // Receipt mismatch (wrong account/target) -> unknown
    sendAsMe.mockResolvedValueOnce({ nativeMessageId: "nat-x", targetId: "WRONG", accountId: "acct-1", clientMessageKey: "k" });
    const dUnk = await gate.draft({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "groupA", text: "hi2" });
    await gate.handleAction({ kind: "personal_send_once", draftId: dUnk.draftId!, actorId: "owner", chatId: "c", cardMessageId: dUnk.cardMessageId! });
    expect(await dUnk.outcome).toMatchObject({ status: "unknown", errorCode: "receipt_unverified" });
    expect(sendAsMe).toHaveBeenCalledTimes(2);

    // Pure verifier check
    expect(isReceiptVerified({ nativeMessageId: "n1", targetId: "t", accountId: "a" }, { accountId: "a", targetId: "t", clientMessageKey: "k" })).toBe(true);
    expect(isReceiptVerified({ clientMessageKey: "k", targetId: "t", accountId: "a" }, { accountId: "a", targetId: "t", clientMessageKey: "k" })).toBe(true);
    expect(isReceiptVerified({ targetId: "t", accountId: "a" }, { accountId: "a", targetId: "t", clientMessageKey: "k" })).toBe(false);
    expect(isReceiptVerified({ nativeMessageId: "n1", targetId: "other", accountId: "a" }, { accountId: "a", targetId: "t", clientMessageKey: "k" })).toBe(false);

    // feishu-peers preserves unknown via PersonalSendUnknownError
    sendAsMe.mockRejectedValueOnce(new Error("socket dropped"));
    const peerTransport = createFeishuPeerTransport({ messenger: messenger as unknown as LarkCliMessenger, personalGate: gate });
    const peerPromise = peerTransport.sendAsPersonal!({
      sessionId: "s-peer",
      ownerActorId: "owner",
      confirmChatId: "c",
      chatId: "groupA",
      text: "hi3",
    });
    await vi.waitFor(() => expect(messenger.sendEphemeralCard).toHaveBeenCalledTimes(5));
    const draftId = buttonsOf(messenger.sendEphemeralCard.mock.calls[4]![2])[0]!.draftId!;
    await gate.handleAction({ kind: "personal_send_once", draftId, actorId: "owner", chatId: "c", cardMessageId: "eph-5" });
    await expect(peerPromise).rejects.toBeInstanceOf(PersonalSendUnknownError);
  });

  it("recovers in-flight committing entries to unknown on startup and expires unconfirmed drafts", () => {
    const store = new PersonalSendStore(":memory:");
    stores.push(store);
    store.recordDraft({ draftId: "d1", draftKey: "k1", accountId: "a", ownerActorId: "o", targetId: "t", confirmChatId: "c" });
    expect(store.claimDraftCommit("d1", "cmk-1")).toBe(true);
    expect(store.claimDraftCommit("d1", "cmk-2")).toBe(false);
    store.recordDraft({ draftId: "d2", draftKey: "k2", accountId: "a", ownerActorId: "o", targetId: "t", confirmChatId: "c" });

    const recovered = store.recoverOnStartup();
    expect(recovered).toEqual({ unknownDrafts: 1, unknownExecutions: 0, expiredDrafts: 1 });
    expect(store.getDraft("d1")).toMatchObject({ status: "unknown", originalStatus: "committing" });
    expect(store.getDraft("d2")).toMatchObject({ status: "expired" });
  });

  it("parses personal_send_draft heredoc safely and blocks authority injection", async () => {
    const parsed = parsePersonalSendCommand(`personal_send_draft <<'EOF'\n{"to":"groupA","text":"line 1\\nline 2"}\nEOF`);
    expect(parsed).toEqual({ ok: true, payload: { to: "groupA", text: "line 1\nline 2" } });

    const bad = parsePersonalSendCommand(`personal_send_draft --json '{"to":"g","text":"hi","approved":true}'`);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("approved");

    const chained = parsePersonalSendCommand(`personal_send_draft --json '{"to":"g","text":"hi"}' && echo pwned`);
    expect(chained.ok).toBe(false);

    const startDraft = vi.fn(async () => ({ status: "pending" as const, draftId: "pd-1", reused: false }));
    const mod = createPersonalSendModule(startDraft);
    const hook = mod.beforeBash!({ command: `personal_send_draft <<'EOF'\n{"to":"groupA","text":"hello"}\nEOF`, cwd: "/tmp", timeoutSeconds: 10 });
    expect(hook?.request?.runBuiltin).toBeTypeOf("function");
    const out = await hook!.request!.runBuiltin!({ command: "", cwd: "/tmp", timeoutSeconds: 10, maxOutputChars: 4000 });
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.output)).toMatchObject({ status: "pending", draftId: "pd-1" });
  });

  it("renders untracked OpenAPI hint when only nativeMessageId is present", () => {
    const card = renderFeishuPersonalSendCard({
      draftId: "d1",
      targetId: "t1",
      text: "done",
      status: "sent",
      nativeMessageId: "nat-99",
      locale: "zh-CN",
    });
    const text = JSON.stringify(card);
    expect(text).toContain("nat-99");
    expect(text).toContain("暂不能跟踪后续回复");
  });

  it("parses task callback actions with chatId and cardMessageId", () => {
    const action = parseFeishuCardCallback({
      event: {
        operator: { open_id: "owner" },
        context: { open_chat_id: "room", open_message_id: "card-9" },
        action: { value: { onlyloops_action: "personal_task_confirm", taskId: "pt_1", version: 2 } },
      },
    });
    expect(action).toEqual({
      kind: "personal_task_confirm",
      taskId: "pt_1",
      version: 2,
      actorId: "owner",
      chatId: "room",
      cardMessageId: "card-9",
    });
  });
});

describe("personal-send v3: scheduled authorization, DST rules, concurrency & reconciliation", () => {
  const stores: PersonalSendStore[] = [];
  afterEach(() => {
    while (stores.length) stores.pop()!.close();
  });

  it("handles DST spring-forward gap (skip) and fall-back fold (first occurrence)", () => {
    // America/New_York 2026-03-08: 02:30 does not exist (springs 02:00 -> 03:00).
    expect(resolveLocalTimeUtc(2026, 3, 8, 2, 30, "America/New_York")).toBeNull();
    const afterGap = nextOccurrenceUtc(
      { kind: "daily", hour: 2, minute: 30 },
      "America/New_York",
      Date.UTC(2026, 2, 8, 5, 0, 0),
    );
    expect(afterGap).toBe(resolveLocalTimeUtc(2026, 3, 9, 2, 30, "America/New_York"));

    // America/New_York 2026-11-01: 01:30 occurs twice (EDT UTC-4, then EST UTC-5). Must pick first (EDT = 05:30 UTC).
    const fold = resolveLocalTimeUtc(2026, 11, 1, 1, 30, "America/New_York");
    expect(fold).toBe(Date.UTC(2026, 10, 1, 5, 30, 0));
  });

  it("executes due task once after creation confirmation, skips >5m late, and handles edit/revoke/reconcile", async () => {
    let clock = Date.UTC(2026, 11, 30, 0, 50, 0); // 2026-12-30 08:50 Asia/Shanghai
    const store = new PersonalSendStore(":memory:");
    stores.push(store);
    const messenger = makeEphemeralMessenger();
    const { transport, sendAsMe } = makeTransport();

    const runner = new PersonalScheduleRunner({
      store,
      transport,
      messenger,
      accountId: "acct-1",
      ownerIds: ["owner"],
      now: () => clock,
    });

    // Create daily 09:00 Asia/Shanghai task (01:00 UTC)
    const { task, cardMessageId } = await runner.draftCreate({
      ownerActorId: "owner",
      confirmChatId: "confirm-chat",
      kind: "recurring",
      timezone: "Asia/Shanghai",
      schedule: { kind: "daily", hour: 9, minute: 0 },
      startAtUtcMs: clock,
      maxRuns: 3,
      to: "groupA",
      text: "Release reminder",
    });
    expect(task.status).toBe("pending_confirm");

    // Unauthorized click rejected without affecting task
    expect(await runner.handleCardAction({
      kind: "personal_task_confirm",
      taskId: task.taskId,
      version: 1,
      actorId: "guest",
      chatId: "confirm-chat",
      cardMessageId,
    })).toBe(false);

    // Owner approves once
    expect(await runner.handleCardAction({
      kind: "personal_task_confirm",
      taskId: task.taskId,
      version: 1,
      actorId: "owner",
      chatId: "confirm-chat",
      cardMessageId,
    })).toBe(true);

    // Early tick -> zero claims
    await runner.tick();
    expect(sendAsMe).not.toHaveBeenCalled();

    // Exact due time (01:00 UTC) -> fires once; repeated tick -> still once!
    clock = Date.UTC(2026, 11, 30, 1, 0, 0);
    const firstTick = await runner.tick();
    const dupTick = await runner.tick();
    expect(firstTick).toHaveLength(1);
    expect(firstTick[0]!.status).toBe("sent");
    expect(dupTick).toHaveLength(0);
    expect(sendAsMe).toHaveBeenCalledTimes(1);

    // Next day late by 10 minutes (>5 min grace) -> skipped_missed
    clock = Date.UTC(2026, 11, 31, 1, 10, 0);
    const missedTick = await runner.tick();
    expect(missedTick[0]!.status).toBe("skipped_missed");
    expect(sendAsMe).toHaveBeenCalledTimes(1);

    // Edit pauses old version; confirm timeout keeps old version paused!
    const edit = await runner.draftEdit({
      taskId: task.taskId,
      ownerActorId: "owner",
      confirmChatId: "confirm-chat",
      to: "groupA",
      text: "Updated reminder",
    });
    expect(edit.ok).toBe(true);
    expect(store.getTask(task.taskId)!.status).toBe("paused");
    store.expirePendingVersion(task.taskId, 2, clock + 121_000);
    expect(store.getTask(task.taskId)!.status).toBe("paused");

    // Resume future period, then fail ambiguously -> unknown -> manual reconcile preserves original_status
    expect(store.resumeTask(task.taskId, "owner", clock + 122_000).ok).toBe(true);
    sendAsMe.mockRejectedValueOnce(new Error("timeout"));
    clock = Date.UTC(2027, 0, 1, 1, 0, 0);
    const unkTick = await runner.tick();
    expect(unkTick[0]!.status).toBe("unknown");

    const rec = store.reconcileExecution({
      executionId: unkTick[0]!.executionId,
      actorId: "owner",
      resolution: "confirmed_sent",
      source: "checked_chat_ui",
      nowMs: clock + 5000,
    });
    expect(rec.ok).toBe(true);
    expect(rec.execution).toMatchObject({
      status: "confirmed_sent",
      originalStatus: "unknown",
      reconcileSource: "checked_chat_ui",
    });

    // Revoke permanently; resume rejected; sensitive payloads pruned!
    expect(store.revokeTask(task.taskId, "owner", clock + 6000).ok).toBe(true);
    expect(store.resumeTask(task.taskId, "owner", clock + 7000)).toMatchObject({ ok: false, reason: "revoked" });
    expect(store.pruneSensitivePayloads()).toBeGreaterThan(0);
    expect(store.getTaskVersion(task.taskId, 1)?.payload).toBeUndefined();
  });
});

describe("personal-send v3: PR #46 review regressions", () => {
  const stores: PersonalSendStore[] = [];
  afterEach(() => {
    while (stores.length) stores.pop()!.close();
  });

  it("pauses active recurring task on unknown / crash recovery and blocks resume until reconciled", async () => {
    let clock = Date.UTC(2026, 11, 30, 1, 0, 0);
    const store = new PersonalSendStore(":memory:");
    stores.push(store);
    const messenger = makeEphemeralMessenger();
    const { transport, sendAsMe } = makeTransport();
    const runner = new PersonalScheduleRunner({
      store, transport, messenger, accountId: "acct-1", ownerIds: ["owner"], now: () => clock,
    });

    const { task, cardMessageId } = await runner.draftCreate({
      ownerActorId: "owner", confirmChatId: "c", kind: "recurring",
      timezone: "Asia/Shanghai", schedule: { kind: "daily", hour: 9, minute: 0 },
      startAtUtcMs: clock, maxRuns: 5, to: "groupA", text: "Ping",
    });
    expect(await runner.handleCardAction({
      kind: "personal_task_confirm", taskId: task.taskId, version: 1,
      actorId: "owner", chatId: "c", cardMessageId,
    })).toBe(true);

    // Ambiguous send -> unknown MUST pause the parent recurring task immediately.
    sendAsMe.mockRejectedValueOnce(new Error("network drop"));
    const [exec] = await runner.tick();
    expect(exec!.status).toBe("unknown");
    expect(store.getTask(task.taskId)).toMatchObject({ status: "paused", nextRunAtUtcMs: undefined });
    expect(store.resumeTask(task.taskId, "owner", clock + 1000)).toMatchObject({ ok: false, reason: "unresolved_unknown" });

    // Even after advancing to next day, paused task must NOT fire.
    clock = Date.UTC(2026, 11, 31, 1, 0, 0);
    expect(await runner.tick()).toHaveLength(0);
    expect(sendAsMe).toHaveBeenCalledTimes(1);

    // Reconcile via draftReconcile + strict callback binding -> then resume works.
    const recCard = await runner.draftReconcile({ executionId: exec!.executionId, ownerActorId: "owner", confirmChatId: "c" });
    expect(await runner.handleCardAction({
      kind: "personal_task_reconcile_sent", taskId: "wrong-task", executionId: exec!.executionId,
      actorId: "owner", chatId: "c", cardMessageId: recCard.cardMessageId,
    })).toBe(false);
    expect(await runner.handleCardAction({
      kind: "personal_task_reconcile_sent", taskId: task.taskId, executionId: exec!.executionId,
      actorId: "owner", chatId: "c", cardMessageId: "wrong-card",
    })).toBe(false);
    expect(await runner.handleCardAction({
      kind: "personal_task_reconcile_sent", taskId: task.taskId, executionId: exec!.executionId,
      actorId: "owner", chatId: "c", cardMessageId: recCard.cardMessageId,
    })).toBe(true);
    expect(store.resumeTask(task.taskId, "owner", clock + 2000).ok).toBe(true);

    // Simulate process crash while committing -> recoverOnStartup pauses active task.
    clock = Date.UTC(2027, 0, 1, 1, 0, 0);
    const claimed = store.claimOnce({ taskId: task.taskId, scheduledAtUtcMs: clock, accountId: "acct-1", nowMs: clock });
    expect(claimed.outcome).toBe("claimed");
    expect(store.getTask(task.taskId)!.status).toBe("active");
    expect(store.recoverOnStartup(clock + 100).unknownExecutions).toBe(1);
    expect(store.getTask(task.taskId)).toMatchObject({ status: "paused", nextRunAtUtcMs: undefined });
    expect(store.resumeTask(task.taskId, "owner", clock + 200)).toMatchObject({ ok: false, reason: "unresolved_unknown" });
  });

  it("fails closed on missing confirmCardId/confirmChatId for approve and cancel", async () => {
    const store = new PersonalSendStore(":memory:");
    stores.push(store);
    const now = Date.UTC(2026, 11, 30, 0, 0, 0);
    const { task } = store.createTask({
      accountId: "acct-1", ownerActorId: "owner", kind: "once",
      timezone: "UTC", schedule: { kind: "once", runAtUtcMs: now + 60_000 },
      startAtUtcMs: now, targetId: "chat-a", payload: { text: "hi" },
      confirmChatId: "c", confirmExpiresAtMs: now + 120_000, nowMs: now,
    });
    // confirmCardId is NOT set yet -> MUST fail closed.
    expect(store.approveTaskVersion({ taskId: task.taskId, version: 1, actorId: "owner", accountId: "acct-1", confirmChatId: "c", confirmCardId: "any", nowMs: now }))
      .toMatchObject({ ok: false, reason: "card_mismatch" });
    store.setVersionCardId(task.taskId, 1, "card-1");
    expect(store.approveTaskVersion({ taskId: task.taskId, version: 1, actorId: "owner", accountId: "acct-1", confirmChatId: undefined, confirmCardId: "card-1", nowMs: now }))
      .toMatchObject({ ok: false, reason: "chat_mismatch" });

    const messenger = makeEphemeralMessenger();
    const { transport } = makeTransport();
    const runner = new PersonalScheduleRunner({ store, transport, messenger, accountId: "acct-1", ownerIds: ["owner"], now: () => now });
    expect(await runner.handleCardAction({
      kind: "personal_task_cancel", taskId: task.taskId, version: 1, actorId: "owner", chatId: "c", cardMessageId: undefined,
    })).toBe(false);
    expect(store.getTask(task.taskId)!.status).toBe("pending_confirm");
  });

  it("wires anti-loop guards in FeishuSessionBridge, re-checks ownership at due time, and tracks scheduled echoes", async () => {
    const messenger = makeEphemeralMessenger();
    const { transport, sendAsMe } = makeTransport();
    const bridge = new FeishuSessionBridge({
      messenger, personalTransport: transport, personalAccountId: "acct-1",
      personalOwnerIds: ["owner"], requireMention: false,
      gate: new ApprovalGate(), createSession: vi.fn(),
    });
    // Global requireMention=false -> auto-reply group blocked by default bridge wiring.
    const blocked = await bridge.sendAsMe({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "groupA", text: "hi" });
    expect(blocked).toMatchObject({ status: "failed", errorCode: "self_trigger_auto_group" });

    // Scheduled runner re-verifies ownership at due time and records echo IDs.
    let clock = Date.UTC(2026, 11, 30, 0, 50, 0);
    const store = new PersonalSendStore(":memory:");
    stores.push(store);
    const gate = new PersonalSendGate({ messenger, personalTransport: transport, accountId: "acct-1", ownerIds: ["owner"], store });
    const runner = new PersonalScheduleRunner({
      store, transport, messenger, accountId: "acct-1", ownerIds: ["owner"], personalGate: gate, now: () => clock,
    });
    const { task, cardMessageId } = await runner.draftCreate({
      ownerActorId: "owner", confirmChatId: "c", kind: "recurring",
      timezone: "Asia/Shanghai", schedule: { kind: "daily", hour: 9, minute: 0 },
      startAtUtcMs: clock, maxRuns: 3, to: "groupA", text: "Scheduled ping",
    });
    await runner.handleCardAction({ kind: "personal_task_confirm", taskId: task.taskId, version: 1, actorId: "owner", chatId: "c", cardMessageId });

    // Successful scheduled send records echo ID.
    clock = Date.UTC(2026, 11, 30, 1, 0, 0);
    await runner.tick();
    expect(gate.isOwnPersonalEcho("nat-1")).toBe(true);

    // Ownership revoked before next day -> due-time re-check pauses task without sending.
    (transport.resolveTarget as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ id: "chat-a", ownershipVerified: false });
    clock = Date.UTC(2026, 11, 31, 1, 0, 0);
    await runner.tick();
    expect(sendAsMe).toHaveBeenCalledTimes(1);
    expect(store.getTask(task.taskId)).toMatchObject({ status: "paused", nextRunAtUtcMs: undefined });
  });

  it("replays durable draftKey across restarts, jumps multi-day missed backlog, and rejects editing terminal tasks", async () => {
    const store = new PersonalSendStore(":memory:");
    stores.push(store);
    const messenger = makeEphemeralMessenger();
    const { transport, sendAsMe } = makeTransport();

    const gate1 = new PersonalSendGate({ messenger, personalTransport: transport, accountId: "acct-1", ownerIds: ["owner"], store });
    const first = await gate1.draft({ sessionId: "s1", turnKey: "t1", ownerActorId: "owner", chatId: "c", to: "groupA", text: "Hello" });
    await gate1.handleAction({ kind: "personal_send_once", draftId: first.draftId!, actorId: "owner", chatId: "c", cardMessageId: first.cardMessageId! });
    expect((await first.outcome)!.status).toBe("sent");

    // Fresh gate instance simulating restart -> MUST replay durable sent receipt without re-drafting.
    const gate2 = new PersonalSendGate({ messenger, personalTransport: transport, accountId: "acct-1", ownerIds: ["owner"], store });
    const replayed = await gate2.draft({ sessionId: "s1", turnKey: "t1", ownerActorId: "owner", chatId: "c", to: "groupA", text: "Hello" });
    expect(replayed).toMatchObject({ status: "replayed", reused: true, draftId: first.draftId });
    expect(sendAsMe).toHaveBeenCalledTimes(1);

    // Multi-day downtime -> single skipped_missed jumping directly past now.
    const start = Date.UTC(2026, 11, 1, 0, 50, 0);
    const { task } = store.createTask({
      accountId: "acct-1", ownerActorId: "owner", kind: "recurring",
      timezone: "Asia/Shanghai", schedule: { kind: "daily", hour: 9, minute: 0 },
      startAtUtcMs: start, targetId: "chat-a", payload: { text: "daily" },
      confirmChatId: "c", confirmExpiresAtMs: start + 120_000, nowMs: start,
    });
    store.setVersionCardId(task.taskId, 1, "card-x");
    store.approveTaskVersion({ taskId: task.taskId, version: 1, actorId: "owner", accountId: "acct-1", confirmChatId: "c", confirmCardId: "card-x", nowMs: start });
    const fiveDaysLater = Date.UTC(2026, 11, 6, 2, 0, 0);
    const skip = store.claimOnce({ taskId: task.taskId, scheduledAtUtcMs: Date.UTC(2026, 11, 1, 1, 0, 0), accountId: "acct-1", nowMs: fiveDaysLater });
    expect(skip.outcome).toBe("skipped_missed");
    expect(skip.task!.nextRunAtUtcMs).toBe(Date.UTC(2026, 11, 7, 1, 0, 0));

    // Completed task cannot be edited (P2).
    const once = store.createTask({
      accountId: "acct-1", ownerActorId: "owner", kind: "once",
      timezone: "UTC", schedule: { kind: "once", runAtUtcMs: start + 60_000 },
      startAtUtcMs: start, targetId: "chat-a", payload: { text: "once" },
      confirmChatId: "c", confirmExpiresAtMs: start + 120_000, nowMs: start,
    });
    store.setVersionCardId(once.task.taskId, 1, "card-o");
    store.approveTaskVersion({ taskId: once.task.taskId, version: 1, actorId: "owner", accountId: "acct-1", confirmChatId: "c", confirmCardId: "card-o", nowMs: start });
    store.claimOnce({ taskId: once.task.taskId, scheduledAtUtcMs: start + 60_000, accountId: "acct-1", nowMs: start + 60_000 });
    expect(store.getTask(once.task.taskId)!.status).toBe("completed");
    expect(store.beginEditTask({
      taskId: once.task.taskId, actorId: "owner", targetId: "chat-a",
      payload: { text: "edited" }, confirmChatId: "c", confirmExpiresAtMs: start + 240_000, nowMs: start + 70_000,
    })).toMatchObject({ ok: false, reason: "completed" });
  });
});
