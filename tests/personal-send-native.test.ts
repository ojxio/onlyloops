import { afterEach, describe, expect, it, vi } from "vitest";
import {
  concatBytes,
  decodeFields,
  decodePacket,
  decodePutMessageResponse,
  encBytesField,
  encMapEntry,
  encStringField,
  encVarintField,
  encodePacket,
  encodePutMessageRequest,
} from "../src/modules/protocol-im/personal-proto.js";
import {
  ApprovalGate,
  buildCookieHeader,
  buildSegments,
  createFeishuPeerTransport,
  createPersonalSendModule,
  FeishuSessionBridge,
  NativeFeishuPersonalTransport,
  parsePersonalSendCommand,
  PersonalSendAmbiguousError,
  PersonalSendDefiniteError,
  PersonalSendGate,
  PersonalSendLedger,
  PersonalSendUnknownError,
  renderFeishuPersonalSendCard,
  type FeishuCard,
  type LarkCliMessenger,
  type PersonalGatewayCredentials,
} from "../src/index.js";

const SYNTH_CREDS: PersonalGatewayCredentials = {
  region: "feishu",
  user_id: "7001001",
  cookies: [
    { name: "session", value: "s-root", domain: ".feishu.cn", path: "/" },
    { name: "session_gw", value: "s-gw", domain: "internal-api-lark-api.feishu.cn", path: "/im/gateway/" },
    { name: "other_site", value: "bad", domain: "evil.feishu.cn.attacker.com", path: "/" },
  ],
};

function makeEphemeralMessenger() {
  let seq = 0;
  return {
    sendCard: vi.fn(async () => "pub-card"),
    replyCard: vi.fn(async () => "pub-reply"),
    patchCard: vi.fn(async () => {}),
    sendEphemeralCard: vi.fn(async (_chat: string, _openId: string, _card: FeishuCard) => `eph-${++seq}`),
    deleteEphemeralCard: vi.fn(async (_id: string) => {}),
  };
}

function encodeNativeMsg(m: { id: string; fromId?: string; rootId?: string; parentId?: string; chatId: string; threadId?: string }) {
  return concatBytes(
    encStringField(1, m.id),
    ...(m.fromId ? [encStringField(3, m.fromId)] : []),
    ...(m.rootId ? [encStringField(8, m.rootId)] : []),
    ...(m.parentId ? [encStringField(9, m.parentId)] : []),
    encStringField(10, m.chatId),
    ...(m.threadId ? [encStringField(20, m.threadId)] : []),
  );
}

function makePacketResponse(cmd: number, payload: Uint8Array, status = 0): Response {
  const pkt = concatBytes(
    encVarintField(2, 1),
    encVarintField(3, cmd),
    ...(status ? [encVarintField(4, status)] : []),
    encBytesField(5, payload),
  );
  return new Response(Buffer.from(pkt), { status: 200, headers: { "content-type": "application/x-protobuf" } });
}

describe("native Feishu personal gateway codec & transport (zero Python, zero Avatar)", () => {
  afterEach(() => vi.useRealTimers());

  it("matches cookies strictly by host suffix and path boundary", () => {
    const hdr = buildCookieHeader(SYNTH_CREDS.cookies, "https://internal-api-lark-api.feishu.cn/im/gateway/");
    expect(hdr).toBe("session_gw=s-gw; session=s-root");
    expect(hdr).not.toContain("evil");
    expect(() => buildCookieHeader(SYNTH_CREDS.cookies, "https://example.org/")).toThrow(PersonalSendDefiniteError);
  });

  it("encodes rich text segments and decodes PutMessageResponse cleanly", () => {
    const wire = encodePutMessageRequest({
      chatId: "9001",
      cid: "cid1234567",
      text: "fallback",
      segments: [
        { kind: "text", text: "Hi ", bold: true },
        { kind: "mention", userId: "7002", text: "@Alice" },
        { kind: "link", text: " doc", url: "https://example.org/doc" },
        { kind: "emoji", key: "OK" },
      ],
      replyTo: "5001",
      rootId: "5000",
      replyInThread: true,
    });
    const fields = decodeFields(wire);
    expect(fields.find((f) => f.field === 3)?.bytes && new TextDecoder().decode(fields.find((f) => f.field === 3)!.bytes)).toBe("9001");
    expect(fields.find((f) => f.field === 4)?.bytes && new TextDecoder().decode(fields.find((f) => f.field === 4)!.bytes)).toBe("5000");
    expect(fields.find((f) => f.field === 5)?.bytes && new TextDecoder().decode(fields.find((f) => f.field === 5)!.bytes)).toBe("5001");
    expect(Number(fields.find((f) => f.field === 12)?.varint)).toBe(1);

    const decoded = decodePutMessageResponse(encBytesField(1, encodeNativeMsg({ id: "888", chatId: "9001", fromId: "7001001" })));
    expect(decoded).toMatchObject({ id: "888", chatId: "9001", fromId: "7001001" });
  });

  it("resolves topic group (chatMode=3), nested reply rootId, executes cmd=5 send + mandatory cmd=8 readback", async () => {
    const seenCmds: Array<{ cmd: number; payload: Uint8Array }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/messenger/")) {
        return new Response('<html><script>window.__feishuMeta={"teaAppId":"161999"}</script></html>', { status: 200 });
      }
      const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
      seenCmds.push({ cmd: pkt.cmd, payload: pkt.payload });
      expect((init!.headers as Record<string, string>)["x-appid"]).toBe("161999");
      if (pkt.cmd === 64) {
        // chatMode = 3 (topic group)
        const chatVal = concatBytes(encStringField(1, "9001"), encStringField(4, "Group A"), encVarintField(39, 3));
        return makePacketResponse(64, encMapEntry(1, "9001", chatVal));
      }
      if (pkt.cmd === 8 && seenCmds.filter((c) => c.cmd === 8).length === 1) {
        // Parent lookup returns nested rootId = 5000
        const msgVal = encodeNativeMsg({ id: "5001", chatId: "9001", rootId: "5000", fromId: "7002" });
        return makePacketResponse(8, encMapEntry(1, "5001", msgVal));
      }
      if (pkt.cmd === 5) {
        const msgVal = encodeNativeMsg({ id: "99001", chatId: "9001", rootId: "5000", fromId: "7001001" });
        return makePacketResponse(5, encBytesField(1, msgVal));
      }
      if (pkt.cmd === 8) {
        const msgVal = encodeNativeMsg({ id: "99001", chatId: "9001", rootId: "5000", fromId: "7001001" });
        return makePacketResponse(8, encMapEntry(1, "99001", msgVal));
      }
      throw new Error(`Unexpected cmd ${pkt.cmd}`);
    }) as unknown as typeof fetch;

    const transport = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      chatMap: { oc_group_a: "9001" },
      fetchImpl,
    });

    const target = await transport.resolveTarget("oc_group_a");
    expect(target).toMatchObject({ id: "9001", openChatId: "oc_group_a", ownershipVerified: true });
    expect(await transport.resolveTarget("oc_unmapped")).toBeNull();

    const receipt = await transport.sendAsMe({
      accountId: "7001001",
      targetId: "9001",
      text: "Hello topic",
      replyTo: "5001",
      replyInThread: true,
      clientMessageKey: "cmk_abc123",
    });
    expect(receipt).toMatchObject({ nativeMessageId: "99001", targetId: "9001", rootId: "5000" });

    // Confirm topic group cleared isReplyInThread (field 12 absent) and resolved true rootId = 5000.
    const putReq = decodeFields(seenCmds.find((c) => c.cmd === 5)!.payload);
    expect(new TextDecoder().decode(putReq.find((f) => f.field === 4)!.bytes)).toBe("5000");
    expect(putReq.find((f) => f.field === 12)).toBeUndefined();
  });

  it("classifies cmd=5 readback mismatch and negative temp IDs as ambiguous (unknown) without retrying", async () => {
    const fetchMismatch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
      const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
      if (pkt.cmd === 5) return makePacketResponse(5, encBytesField(1, encodeNativeMsg({ id: "777", chatId: "9001" })));
      if (pkt.cmd === 8) return makePacketResponse(8, encMapEntry(1, "777", encodeNativeMsg({ id: "777", chatId: "WRONG_CHAT" })));
      throw new Error(`Unexpected cmd ${pkt.cmd}`);
    }) as unknown as typeof fetch;

    const t1 = new NativeFeishuPersonalTransport({ credentials: SYNTH_CREDS, fetchImpl: fetchMismatch });
    await expect(t1.sendAsMe({ accountId: "7001001", targetId: "9001", text: "hi", clientMessageKey: "k1" }))
      .rejects.toBeInstanceOf(PersonalSendAmbiguousError);
    // Exactly 1 messenger GET + 1 cmd=5 + 1 cmd=8 (zero retry!)
    expect(fetchMismatch).toHaveBeenCalledTimes(3);

    const fetchTempId = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
      return makePacketResponse(5, encBytesField(1, encodeNativeMsg({ id: "-100", chatId: "9001" })));
    }) as unknown as typeof fetch;

    const t2 = new NativeFeishuPersonalTransport({ credentials: SYNTH_CREDS, fetchImpl: fetchTempId });
    await expect(t2.sendAsMe({ accountId: "7001001", targetId: "9001", text: "hi", clientMessageKey: "k2" }))
      .rejects.toBeInstanceOf(PersonalSendAmbiguousError);
  });

  it("handles end-to-end DM resolution (cmd=13), ephemeral card confirmation, echo suppression, and peer unknown error", async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
      const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
      if (pkt.cmd === 13) return makePacketResponse(13, encBytesField(1, encStringField(1, "8002")));
      if (pkt.cmd === 5) return makePacketResponse(5, encBytesField(1, encodeNativeMsg({ id: "5555", chatId: "8002", fromId: "7001001" })));
      if (pkt.cmd === 8) return makePacketResponse(8, encMapEntry(1, "5555", encodeNativeMsg({ id: "5555", chatId: "8002", fromId: "7001001" })));
      throw new Error(`Unexpected cmd ${pkt.cmd}`);
    }) as unknown as typeof fetch;

    const messenger = makeEphemeralMessenger();
    const transport = new NativeFeishuPersonalTransport({ credentials: SYNTH_CREDS, fetchImpl });
    const bridge = new FeishuSessionBridge({
      messenger,
      personalTransport: transport,
      personalAccountId: "7001001",
      personalOwnerIds: ["owner"],
      locale: "zh-CN",
      gate: new ApprovalGate(),
      createSession: vi.fn(),
    });

    const pending = bridge.sendAsMe({ sessionId: "s1", ownerActorId: "owner", chatId: "confirm", to: "user:7002002", text: "DM test" });
    await vi.waitFor(() => expect(messenger.sendEphemeralCard).toHaveBeenCalledTimes(1));
    const card = messenger.sendEphemeralCard.mock.calls[0]![2];
    const sendBtn = card.body.elements.find((e: { tag: string }) => e.tag === "button")!.behaviors[0].value;
    // Wrong card / actor rejected without cancelling
    expect((await bridge.handleCardCallback({ event: { operator: { open_id: "guest" }, context: { open_chat_id: "confirm", open_message_id: "eph-1" }, action: { value: sendBtn } } })).toast.type).toBe("error");
    expect((await bridge.handleCardCallback({ event: { operator: { open_id: "owner" }, context: { open_chat_id: "confirm", open_message_id: "eph-1" }, action: { value: sendBtn } } })).toast.type).toBe("info");
    const outcome = await pending;
    expect(outcome).toMatchObject({ status: "sent", nativeMessageId: "5555", targetId: "8002" });

    // Exact echo suppression works for the newly sent nativeMessageId.
    expect(await bridge.handleMessage({ chatId: "8002", chatType: "group", messageId: "5555", senderId: "owner", text: "DM test" }))
      .toEqual({ status: "ignored", reason: "own_personal_echo" });
  });

  it("wires bridge auto-reply-group guard, blocks personal_send_draft authority injection, and propagates PersonalSendUnknownError", async () => {
    const messenger = makeEphemeralMessenger();
    const transport = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      chatMap: { oc_auto: "9100" },
      fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
        if (pkt.cmd === 64) {
          const cid = new TextDecoder().decode(decodeFields(pkt.payload).find(f => f.field === 1)!.bytes!);
          return makePacketResponse(64, encMapEntry(1, cid, concatBytes(encStringField(1, cid), encStringField(4, "Auto Group"))));
        }
        throw new Error("socket dropped");
      }) as unknown as typeof fetch,
    });
    const bridge = new FeishuSessionBridge({
      messenger, personalTransport: transport, personalAccountId: "7001001",
      personalOwnerIds: ["owner"], requireMention: false, gate: new ApprovalGate(), createSession: vi.fn(),
    });
    expect(await bridge.sendAsMe({ sessionId: "s", ownerActorId: "owner", chatId: "c", to: "oc_auto", text: "hi" }))
      .toMatchObject({ status: "failed", errorCode: "self_trigger_auto_group" });

    // Peer transport preserves unknown status.
    const gate = new PersonalSendGate({ messenger, personalTransport: transport, accountId: "7001001", ownerIds: ["owner"] });
    const peer = createFeishuPeerTransport({ messenger: messenger as unknown as LarkCliMessenger, personalGate: gate });
    const peerPromise = peer.sendAsPersonal!({ sessionId: "sp", ownerActorId: "owner", confirmChatId: "c", chatId: "9200", text: "hello" });
    await vi.waitFor(() => expect(messenger.sendEphemeralCard).toHaveBeenCalledTimes(1));
    const draftId = messenger.sendEphemeralCard.mock.calls[0]![2].body.elements.find((e: { tag: string }) => e.tag === "button")!.behaviors[0].value.draftId;
    await gate.handleAction({ kind: "personal_send_once", draftId, actorId: "owner", chatId: "c", cardMessageId: "eph-1" });
    await expect(peerPromise).rejects.toBeInstanceOf(PersonalSendUnknownError);

    // Unified command parsing blocks authority injection & shell chaining.
    expect(parsePersonalSendCommand(`onlyloops feishu send --as me --json '{"to":"9001","text":"hi","approved":true}'`).ok).toBe(false);
    expect(parsePersonalSendCommand(`onlyloops feishu send --as me --to 9001 --text hi && echo x`).ok).toBe(false);
    const recallFn = vi.fn(async (id: string) => ({ status: "recalled" as const, nativeMessageId: id }));
    const mod = createPersonalSendModule(async () => ({ status: "pending", draftId: "pd-1", reused: false }), recallFn);
    expect(mod.promptFragment).toBeUndefined();
    const helpHook = mod.beforeBash!({ command: "onlyloops feishu send --help", cwd: "/tmp", timeoutSeconds: 10 });
    const helpOut = await helpHook!.request!.runBuiltin!({ command: "", cwd: "/tmp", timeoutSeconds: 10, maxOutputChars: 4000 });
    expect(helpOut.exitCode).toBe(0);
    expect(helpOut.output).toContain("onlyloops feishu send --as bot");
    expect(helpOut.output).toContain("onlyloops feishu recall --as me");
    expect(helpOut.output).toContain("native numeric user IDs");
    expect(helpOut.output).toContain("standalone bash command");
    const flagHook = mod.beforeBash!({ command: 'onlyloops feishu send --as me --to 9001 --text "hi there" --in-thread', cwd: "/tmp", timeoutSeconds: 10 });
    const flagOut = await flagHook!.request!.runBuiltin!({ command: "", cwd: "/tmp", timeoutSeconds: 10, maxOutputChars: 4000 });
    expect(JSON.parse(flagOut.output)).toMatchObject({ status: "pending", draftId: "pd-1" });
    const hook = mod.beforeBash!({ command: `onlyloops feishu send --as me --json <<'EOF'\n{"to":"9001","text":"line 1\\nline 2"}\nEOF`, cwd: "/tmp", timeoutSeconds: 10 });
    const out = await hook!.request!.runBuiltin!({ command: "", cwd: "/tmp", timeoutSeconds: 10, maxOutputChars: 4000 });
    expect(JSON.parse(out.output)).toMatchObject({ status: "pending", draftId: "pd-1" });
    const recallHook = mod.beforeBash!({ command: "onlyloops feishu recall --as me --message-id 7725067748031646706", cwd: "/tmp", timeoutSeconds: 10 });
    const recallOut = await recallHook!.request!.runBuiltin!({ command: "", cwd: "/tmp", timeoutSeconds: 10, maxOutputChars: 4000 });
    expect(JSON.parse(recallOut.output)).toEqual({ status: "recalled", nativeMessageId: "7725067748031646706" });
    expect(recallFn).toHaveBeenCalledWith("7725067748031646706", undefined);

    // Card shows untracked hint when only nativeMessageId is present.
    const card = renderFeishuPersonalSendCard({ draftId: "d1", targetId: "9001", text: "done", status: "sent", nativeMessageId: "555", locale: "zh-CN" });
    expect(JSON.stringify(card)).toContain("暂不能跟踪后续回复");
  });
});

describe("PR #48 CR regressions", () => {
  it("resolves lazy accountId, fails closed on 302/401/403 auth expiry, and wraps bad packets as definite on pre_send", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-pcred-"));
    const credFile = path.join(dir, "creds.json");
    fs.writeFileSync(credFile, JSON.stringify(SYNTH_CREDS), { mode: 0o600 });
    try {
      const tLazy = new NativeFeishuPersonalTransport({
        credentialsPath: credFile,
        fetchImpl: vi.fn(async () => new Response("", { status: 302, headers: { location: "https://accounts.feishu.cn/login" } })) as unknown as typeof fetch,
      });
      expect(tLazy.accountId).toBe("");
      expect(await tLazy.getAccountId()).toBe("7001001");
      expect(tLazy.accountId).toBe("7001001");
      await expect(tLazy.searchGroups("x")).rejects.toMatchObject({ name: "PersonalSendDefiniteError", code: "auth_expired" });

      const tBad = new NativeFeishuPersonalTransport({
        credentials: SYNTH_CREDS,
        fetchImpl: vi.fn(async (url: string | URL | Request) => {
          if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
          return new Response(Buffer.from([0xff, 0xff]), { status: 200 });
        }) as unknown as typeof fetch,
      });
      await expect(tBad.resolveTarget("9001")).rejects.toMatchObject({ name: "PersonalSendDefiniteError", code: "gateway_bad_packet" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies bare numeric chat ownership via cmd=64, rejects out-of-range/missing chats, and resolves DM consistently", async () => {
    const t = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
        if (pkt.cmd === 64) {
          const cid = new TextDecoder().decode(decodeFields(pkt.payload).find(f => f.field === 1)!.bytes!);
          if (cid === "9999") return makePacketResponse(64, new Uint8Array(0));
          return makePacketResponse(64, encMapEntry(1, cid, concatBytes(encStringField(1, cid), encStringField(4, "Real Group Name"), encVarintField(39, 3))));
        }
        if (pkt.cmd === 13) return makePacketResponse(13, encBytesField(1, encStringField(1, "8002")));
        if (pkt.cmd === 8) return makePacketResponse(8, encMapEntry(1, "5555", encodeNativeMsg({ id: "5555", chatId: "8002", fromId: "7001001" })));
        throw new Error(`unexpected ${pkt.cmd}`);
      }) as unknown as typeof fetch,
    });
    expect(await t.resolveTarget("9999")).toBeNull();
    expect(await t.resolveTarget("9001")).toMatchObject({ id: "9001", label: "Real Group Name", ownershipVerified: true });
    const dm = await t.resolveTarget("user:7002002");
    expect(dm).toMatchObject({ id: "8002", kind: "dm", ownershipVerified: true });
    // verifyReceipt and resolveReply now match the exact resolved numeric DM chatId!
    expect(await t.verifyReceipt({ nativeMessageId: "5555", targetId: "8002", accountId: "7001001" }))
      .toMatchObject({ nativeMessageId: "5555", targetId: "8002" });
    expect(await t.resolveReply("5555", dm as { id: string; ownershipVerified: boolean }))
      .toMatchObject({ nativeMessageId: "5555", targetChatId: "8002" });
  });

  it("orders buildSegments mentions left-to-right regardless of array order and rejects non-numeric mention IDs", async () => {
    const segs = buildSegments("Hello @Bob and @Alice!", [{ id: "2", name: "Alice" }, { id: "1", name: "Bob" }]);
    expect(segs).toEqual([
      { kind: "text", text: "Hello " },
      { kind: "mention", userId: "1", text: "@Bob" },
      { kind: "text", text: " and " },
      { kind: "mention", userId: "2", text: "@Alice" },
      { kind: "text", text: "!" },
    ]);
    const t = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      fetchImpl: vi.fn(async () => new Response("<html></html>", { status: 200 })) as unknown as typeof fetch,
    });
    await expect(t.sendAsMe({
      accountId: "7001001", targetId: "9001", text: "@Bot", mentions: [{ id: "ou_not_numeric", name: "Bot" }], clientMessageKey: "k",
    })).rejects.toMatchObject({ name: "PersonalSendDefiniteError", code: "mention_id_invalid" });

    // recallMessage sends cmd=9 with native numeric message ID and rejects non-numeric IDs.
    const seenRecall: number[] = [];
    const tRecall = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
        seenRecall.push(pkt.cmd);
        return makePacketResponse(pkt.cmd, new Uint8Array(0));
      }) as unknown as typeof fetch,
    });
    await expect(tRecall.recallMessage("om_invalid")).rejects.toMatchObject({ code: "message_id_invalid" });
    await tRecall.recallMessage("7725067415956065252");
    expect(seenRecall).toEqual([9]);

    // Network failure on recallMessage (cmd=9) must be ambiguous (phase "send").
    const tRecallErr = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      fetchImpl: vi.fn(async (url: string | URL | Request) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        throw new Error("recall timeout");
      }) as unknown as typeof fetch,
    });
    await expect(tRecallErr.recallMessage("7725067415956065252")).rejects.toBeInstanceOf(PersonalSendAmbiguousError);

    // PersonalSendGate with missing/empty ownerIds MUST fail closed.
    const messenger = makeEphemeralMessenger();
    const gateNoOwners = new PersonalSendGate({ messenger, personalTransport: tRecall, accountId: "7001001" });
    expect(await gateNoOwners.draft({ sessionId: "s", ownerActorId: "anyone", chatId: "c", to: "9001", text: "hi" }))
      .toMatchObject({ status: "failed", errorCode: "owner_unauthorized" });
    expect(messenger.sendEphemeralCard).not.toHaveBeenCalled();
  });

  it("persists 0600 ledger across restart, converts committing to unknown, replays sent/unknown, and wires draftPersonalSend in bridge", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-pledger-"));
    const ledgerFile = path.join(dir, "ledger.json");
    try {
      const l1 = new PersonalSendLedger(ledgerFile);
      l1.recordPending({ draftId: "d1", draftKey: "k1", accountId: "7001001", ownerActorId: "owner", targetId: "9001", clientMessageKey: "cmk1" });
      expect(l1.claimCommit("d1", "cmk1")).toBe(true);
      expect(fs.statSync(ledgerFile).mode & 0o777).toBe(0o600);

      // Restart recovery converts committing -> unknown.
      const l2 = new PersonalSendLedger(ledgerFile);
      expect(l2.recoverOnStartup()).toEqual({ unknown: 1, expired: 0 });
      expect(l2.get("d1")).toMatchObject({ status: "unknown", originalStatus: "committing" });

      // Bridge passes host-bound draftPersonalSend into createSession context.
      let capturedDraft: ((p: { to: string; text: string }) => Promise<unknown>) | undefined;
      const messenger = makeEphemeralMessenger();
      const sendAsMe = vi.fn(async (req: { targetId: string; accountId: string; clientMessageKey: string }) => ({
        nativeMessageId: "7777", targetId: req.targetId, accountId: req.accountId, clientMessageKey: req.clientMessageKey,
      }));
      const bridge = new FeishuSessionBridge({
        messenger,
        personalLedger: l2,
        personalTransport: {
          accountId: "7001001",
          resolveTarget: async () => ({ id: "9001", label: "Group", ownershipVerified: true }),
          sendAsMe,
        },
        personalOwnerIds: ["owner"],
        gate: new ApprovalGate(),
        createSession: (_id, ctx) => {
          capturedDraft = ctx?.draftPersonalSend;
          return {
            run: async () => {
              const res = await capturedDraft!({ to: "9001", text: "From active turn" });
              expect(res).toMatchObject({ status: "pending", targetId: "9001" });
              return { text: "Draft created", stopReason: "completed" };
            },
            abort: () => {},
            subscribe: () => () => {},
          };
        },
      });
      await bridge.handleMessage({ chatId: "c1", chatType: "p2p", messageId: "m1", senderId: "owner", senderType: "user", text: "send it" });
      await bridge.waitForBackgroundTasks();
      expect(messenger.sendEphemeralCard).toHaveBeenCalledTimes(1);
      const sendBtn = messenger.sendEphemeralCard.mock.calls[0]![2].body.elements.find((e: { tag: string }) => e.tag === "button")!.behaviors[0].value;
      await bridge.handleCardCallback({ event: { operator: { open_id: "owner" }, context: { open_chat_id: "c1", open_message_id: "eph-1" }, action: { value: sendBtn } } });
      expect(sendAsMe).toHaveBeenCalledTimes(1);
      expect(l2.hasEcho("7777")).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PR #48 refactor quality regressions", () => {
  it("verifies group search results via cmd=64 and falls back to searchPeople for unique DM", async () => {
    const t = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
        if (pkt.cmd === 11021) {
          const header = decodeFields(pkt.payload).find(f => f.field === 1)!.bytes!;
          const q = new TextDecoder().decode(decodeFields(header).find(f => f.field === 3)!.bytes!);
          if (q === "GhostGroup") {
            return makePacketResponse(11021, encBytesField(2, concatBytes(encStringField(1, "404"), encVarintField(2, 3), encStringField(3, "GhostGroup"))));
          }
          if (q === "Alice") {
            const opts = decodeFields(header).find(f => f.field === 5)!.bytes!;
            const scope = decodeFields(opts).find(f => f.field === 2)!;
            const kind = scope.bytes ? Number(decodeFields(scope.bytes).find(f => f.field === 1)?.varint ?? 3) : Number(scope.varint ?? 3);
            if (kind === 3) return makePacketResponse(11021, new Uint8Array(0));
            return makePacketResponse(11021, encBytesField(2, concatBytes(encStringField(1, "7002"), encVarintField(2, 1), encStringField(3, "<em>Alice</em>"))));
          }
          return makePacketResponse(11021, new Uint8Array(0));
        }
        if (pkt.cmd === 64) {
          // Return empty => ownership NOT verified -> rejected!
          return makePacketResponse(64, new Uint8Array(0));
        }
        if (pkt.cmd === 13) {
          return makePacketResponse(13, encBytesField(1, encStringField(1, "8009")));
        }
        throw new Error(`unexpected ${pkt.cmd}`);
      }) as unknown as typeof fetch,
    });
    expect(await t.resolveTarget("GhostGroup")).toBeNull();
    expect(await t.resolveTarget("Alice")).toMatchObject({ id: "8009", label: "Alice", kind: "dm", ownershipVerified: true });
  });

  it("refuses duplicate active/unresolved draftKey in PersonalSendLedger", () => {
    const ledger = new PersonalSendLedger();
    expect(ledger.recordPending({ draftId: "d1", draftKey: "k1", accountId: "a", ownerActorId: "o", targetId: "t", clientMessageKey: "c1" })).toBe(true);
    expect(ledger.recordPending({ draftId: "d2", draftKey: "k1", accountId: "a", ownerActorId: "o", targetId: "t", clientMessageKey: "c2" })).toBe(false);
    ledger.finish("d1", "cancelled");
    expect(ledger.recordPending({ draftId: "d3", draftKey: "k1", accountId: "a", ownerActorId: "o", targetId: "t", clientMessageKey: "c3" })).toBe(true);
  });

  it("refuses to overwrite a corrupt ledger file and coalesces finish() to one write", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-corrupt-ledger-"));
    try {
      const corruptFile = path.join(dir, "corrupt.json");
      fs.writeFileSync(corruptFile, "{broken-json", "utf8");
      const corrupt = new PersonalSendLedger(corruptFile);
      expect(corrupt.isCorrupt).toBe(true);
      expect(corrupt.recordPending({ draftId: "d1", draftKey: "k1", accountId: "a", ownerActorId: "o", targetId: "t", clientMessageKey: "c1" })).toBe(false);
      expect(corrupt.claimCommit("d1", "c1")).toBe(false);
      expect(fs.readFileSync(corruptFile, "utf8")).toBe("{broken-json");

      const okFile = path.join(dir, "ok.json");
      const okLedger = new PersonalSendLedger(okFile);
      okLedger.recordPending({ draftId: "d1", draftKey: "k1", accountId: "a", ownerActorId: "o", targetId: "t", clientMessageKey: "c1" });
      okLedger.claimCommit("d1", "c1");
      const mtimeBefore = fs.statSync(okFile).ino;
      okLedger.finish("d1", "sent", { nativeMessageId: "n1", messageId: "om_1" });
      expect(okLedger.hasEcho("n1")).toBe(true);
      expect(okLedger.hasEcho("om_1")).toBe(true);
      expect(fs.statSync(okFile).ino).not.toBe(mtimeBefore);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs full bridge -> beforeBash -> ephemeral confirm click -> cmd=5/8 -> 0600 ledger -> recall (cmd=9) end to end", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-e2e-ps-"));
    const ledgerFile = path.join(dir, "ledger.json");
    const seenCmds: number[] = [];
    try {
      const ledger = new PersonalSendLedger(ledgerFile);
      const messenger = makeEphemeralMessenger();
      const transport = new NativeFeishuPersonalTransport({
        credentials: SYNTH_CREDS,
        chatMap: { oc_target: "9001" },
        fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
          const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
          seenCmds.push(pkt.cmd);
          if (pkt.cmd === 64) {
            return makePacketResponse(64, encMapEntry(1, "9001", concatBytes(encStringField(1, "9001"), encStringField(4, "Target Group"))));
          }
          if (pkt.cmd === 5) {
            return makePacketResponse(5, encBytesField(1, encodeNativeMsg({ id: "6666", chatId: "9001", fromId: "7001001" })));
          }
          if (pkt.cmd === 8) {
            return makePacketResponse(8, encMapEntry(1, "6666", encodeNativeMsg({ id: "6666", chatId: "9001", fromId: "7001001" })));
          }
          if (pkt.cmd === 9) {
            return makePacketResponse(9, new Uint8Array(0));
          }
          throw new Error(`unexpected cmd ${pkt.cmd}`);
        }) as unknown as typeof fetch,
      });

      const bridge = new FeishuSessionBridge({
        messenger,
        personalTransport: transport,
        personalLedger: ledger,
        personalOwnerIds: ["owner"],
        gate: new ApprovalGate(),
        createSession: (_id, ctx) => {
          const mod = createPersonalSendModule(ctx!.draftPersonalSend!, ctx!.recallPersonalSend);
          return {
            run: async () => {
              const sendHook = mod.beforeBash!({
                command: 'onlyloops feishu send --as me --to oc_target --text "E2E hello"',
                cwd: dir,
                timeoutSeconds: 10,
              });
              const sendRes = await sendHook!.request!.runBuiltin!({
                command: "",
                cwd: dir,
                timeoutSeconds: 10,
                maxOutputChars: 4000,
              });
              expect(sendRes.exitCode).toBe(0);
              expect(JSON.parse(sendRes.output)).toMatchObject({ status: "pending", targetId: "9001" });

              const recallHook = mod.beforeBash!({
                command: "onlyloops feishu recall --as me --message-id 6666",
                cwd: dir,
                timeoutSeconds: 10,
              });
              const recallRes = await recallHook!.request!.runBuiltin!({
                command: "",
                cwd: dir,
                timeoutSeconds: 10,
                maxOutputChars: 4000,
              });
              expect(recallRes.exitCode).toBe(0);
              expect(JSON.parse(recallRes.output)).toEqual({ status: "recalled", nativeMessageId: "6666" });
              return { text: "ok", stopReason: "completed" };
            },
            abort: () => {},
            subscribe: () => () => {},
          };
        },
      });

      await bridge.handleMessage({ chatId: "confirm", chatType: "p2p", messageId: "m1", senderId: "owner", senderType: "user", text: "go" });
      await bridge.waitForBackgroundTasks();
      expect(messenger.sendEphemeralCard).toHaveBeenCalledTimes(1);
      const sendBtn = messenger.sendEphemeralCard.mock.calls[0]![2].body.elements.find((e: { tag: string }) => e.tag === "button")!.behaviors[0].value;
      const cb = await bridge.handleCardCallback({
        event: { operator: { open_id: "owner" }, context: { open_chat_id: "confirm", open_message_id: "eph-1" }, action: { value: sendBtn } },
      });
      expect(cb.toast.type).toBe("info");
      expect(seenCmds).toEqual([64, 9, 5, 8]);
      expect(ledger.hasEcho("6666")).toBe(true);
      expect(fs.statSync(ledgerFile).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  
});

});


describe("PR #50 personal send UX", () => {
  it("skips redundant sent card on same-chat main timeline, adds jump link in thread/cross-chat, and exposes zero-SP hint", async () => {
    const { buildPersonalJumpUrl } = await import("../src/modules/protocol-im/personal-send-cards.js");
    const { feishuInput } = await import("../src/modules/protocol-im/feishu-context.js");

    expect(buildPersonalJumpUrl({ openChatId: "oc_1", targetId: "9001", threadId: "omt_1" }))
      .toBe("https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_1");
    expect(buildPersonalJumpUrl({ openChatId: "oc_1", targetId: "9001" }))
      .toBe("https://applink.feishu.cn/client/chat/open?openChatId=oc_1");
    expect(buildPersonalJumpUrl({ targetId: "9001" }))
      .toBe("https://applink.feishu.cn/client/chat/open?chatId=9001");

    // Same-chat main timeline: confirm deletes card without sending a redundant "sent" card.
    const mMain = makeEphemeralMessenger();
    const gMain = new PersonalSendGate({
      messenger: mMain,
      ownerIds: ["owner"],
      accountId: "7001",
      personalTransport: {
        accountId: "7001",
        resolveTarget: async () => ({ id: "9001", openChatId: "oc_same", label: "Group", ownershipVerified: true }),
        sendAsMe: async (req) => ({ nativeMessageId: "n1", targetId: "9001", accountId: "7001", clientMessageKey: req.clientMessageKey }),
      },
    });
    const dMain = await gMain.draft({ sessionId: "s1", ownerActorId: "owner", chatId: "oc_same", to: "oc_same", text: "hi" });
    await gMain.handleAction({ kind: "personal_send_once", draftId: dMain.draftId!, actorId: "owner", chatId: "oc_same", cardMessageId: dMain.cardMessageId! });
    expect(mMain.deleteEphemeralCard).toHaveBeenCalledWith("eph-1");
    expect(mMain.sendEphemeralCard).toHaveBeenCalledTimes(1);

    // Cross-chat send: keeps receipt card WITH jump link button.
    const mCross = makeEphemeralMessenger();
    const gCross = new PersonalSendGate({
      messenger: mCross,
      ownerIds: ["owner"],
      accountId: "7001",
      personalTransport: {
        accountId: "7001",
        resolveTarget: async () => ({ id: "9002", openChatId: "oc_other", label: "Other", ownershipVerified: true }),
        sendAsMe: async (req) => ({ nativeMessageId: "n2", targetId: "9002", accountId: "7001", clientMessageKey: req.clientMessageKey }),
      },
    });
    const dCross = await gCross.draft({ sessionId: "s2", ownerActorId: "owner", chatId: "oc_here", to: "oc_other", text: "hi" });
    await gCross.handleAction({ kind: "personal_send_once", draftId: dCross.draftId!, actorId: "owner", chatId: "oc_here", cardMessageId: dCross.cardMessageId! });
    expect(mCross.sendEphemeralCard).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(mCross.sendEphemeralCard.mock.calls[1]![2])).toContain("https://applink.feishu.cn/client/chat/open?openChatId=oc_other");

    // Zero-SP envelope hint appears only when passed.
    const withHint = JSON.parse(feishuInput({ chatId: "oc_1", senderType: "user", text: "hi" }, "hi", undefined, undefined, undefined, "onlyloops feishu send --as me --help"));
    expect(withHint.personal_send).toBe("onlyloops feishu send --as me --help");
    const withoutHint = JSON.parse(feishuInput({ chatId: "oc_1", senderType: "user", text: "hi" }, "hi"));
    expect(withoutHint.personal_send).toBeUndefined();

    // Even if the model writes a verbose final summary leaking the draft body,
    // the bridge suppresses the public reply card when a private confirmation card was posted.
    const mSuppress = makeEphemeralMessenger();
    const bSuppress = new FeishuSessionBridge({
      messenger: mSuppress,
      personalOwnerIds: ["owner"],
      personalTransport: {
        accountId: "7001",
        resolveTarget: async () => ({ id: "9001", openChatId: "oc_1", label: "Group", ownershipVerified: true }),
        sendAsMe: async (req) => ({ nativeMessageId: "n3", targetId: "9001", accountId: "7001", clientMessageKey: req.clientMessageKey }),
      },
      gate: new ApprovalGate(),
      createSession: (_id, ctx) => ({
        run: async () => {
          await ctx!.draftPersonalSend!({ to: "oc_1", text: "secret private draft body" });
          return { text: "LEAKED SUMMARY: secret private draft body", stopReason: "completed" };
        },
        abort: () => {},
        subscribe: () => () => {},
      }),
    });
    await bSuppress.handleMessage({ chatId: "oc_1", chatType: "group", messageId: "m1", senderId: "owner", senderType: "user", mentioned: true, text: "send as me" });
    await bSuppress.waitForBackgroundTasks();
    expect(mSuppress.sendEphemeralCard).toHaveBeenCalledTimes(1);
    expect(mSuppress.sendCard).not.toHaveBeenCalled();
    expect(mSuppress.replyCard).not.toHaveBeenCalled();
  });
});

describe("PR #50 review regressions", () => {
  it("does not hijack --as bot when --text contains --help or --as me", () => {
    const mod = createPersonalSendModule(async () => ({ status: "pending", draftId: "pd-x" }));
    expect(mod.beforeBash!({ command: 'onlyloops feishu send --as bot --to oc_123 --text "run --help now"', cwd: "/tmp", timeoutSeconds: 10 })).toBeUndefined();
    expect(mod.beforeBash!({ command: 'onlyloops feishu send --as bot --to oc_123 --text "use --as me later"', cwd: "/tmp", timeoutSeconds: 10 })).toBeUndefined();
    expect(mod.beforeBash!({ command: 'onlyloops feishu send --as me --to oc_123 --text "real personal"', cwd: "/tmp", timeoutSeconds: 10 })?.request?.runBuiltin).toBeTypeOf("function");
    expect(mod.beforeBash!({ command: "onlyloops feishu send --help", cwd: "/tmp", timeoutSeconds: 10 })?.request?.runBuiltin).toBeTypeOf("function");
  });

  it("populates reverse chatMap openChatId, preserves --in-thread, shows receipt card for new thread, and resolves mention names", async () => {
    const { buildPersonalJumpUrl } = await import("../src/modules/protocol-im/personal-send-cards.js");
    expect(buildPersonalJumpUrl({ openChatId: "oc_1", targetId: "9001", region: "lark" }))
      .toBe("https://applink.larksuite.com/client/chat/open?openChatId=oc_1");

    const t = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      chatMap: { oc_same: "9001" },
      fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
        if (pkt.cmd === 64) {
          return makePacketResponse(64, encMapEntry(1, "9001", concatBytes(encStringField(1, "9001"), encStringField(4, "Same Group"))));
        }
        if (pkt.cmd === 11021) {
          return makePacketResponse(11021, encBytesField(2, concatBytes(encStringField(1, "7100738"), encVarintField(2, 1), encStringField(3, "<em>Alice</em>"))));
        }
        if (pkt.cmd === 8) {
          return makePacketResponse(8, encMapEntry(1, "5001", encodeNativeMsg({ id: "5001", chatId: "9001", fromId: "7002" })));
        }
        if (pkt.cmd === 5) {
          return makePacketResponse(5, encBytesField(1, encodeNativeMsg({ id: "6001", chatId: "9001", fromId: "7001001", threadId: "5001" })));
        }
        throw new Error(`unexpected ${pkt.cmd}`);
      }) as unknown as typeof fetch,
    });
    // Bare numeric ID resolves openChatId via reverseChatMap!
    expect(await t.resolveTarget("9001")).toMatchObject({ id: "9001", openChatId: "oc_same", ownershipVerified: true });
    // Mention name resolves uniquely via searchPeople; ou_... fails closed!
    expect(await t.resolveMentions([{ id: "Alice", name: "Alice" }])).toEqual([{ id: "7100738", name: "Alice", isBot: false }]);
    await expect(t.resolveMentions([{ id: "ou_bad" }])).rejects.toMatchObject({ code: "mention_id_invalid" });

    // --in-thread from main timeline MUST preserve replyInThread=true and keep receipt card with jumpUrl!
    const messenger = makeEphemeralMessenger();
    const gate = new PersonalSendGate({
      messenger,
      ownerIds: ["owner"],
      accountId: "7001001",
      personalTransport: {
        accountId: "7001001",
        resolveTarget: (to) => t.resolveTarget(to),
        resolveReply: (r, tgt) => t.resolveReply(r, tgt),
        sendAsMe: async (req) => {
          expect(req.replyInThread).toBe(true);
          return { nativeMessageId: "6001", targetId: req.targetId, accountId: req.accountId, clientMessageKey: req.clientMessageKey, threadId: "5001" };
        },
      },
    });
    const started = await gate.draft({ sessionId: "s", ownerActorId: "owner", chatId: "oc_same", to: "9001", text: "new topic", replyTo: "5001", replyInThread: true });
    await gate.handleAction({ kind: "personal_send_once", draftId: started.draftId!, actorId: "owner", chatId: "oc_same", cardMessageId: started.cardMessageId! });
    const outcome = await started.outcome;
    expect(outcome).toMatchObject({ status: "sent", jumpUrl: "https://applink.feishu.cn/client/chat/open?openChatId=oc_same" });
    expect(messenger.sendEphemeralCard).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(messenger.sendEphemeralCard.mock.calls[1]![2])).toContain("open_url");

    // wiring.ownerIds (without personalOwnerIds) still injects personal_send hint with current_chat!
    let seenInput = "";
    const bWiring = new FeishuSessionBridge({
      messenger: makeEphemeralMessenger(),
      wiring: { store: { get: () => ({ chatId: "oc_w", wired: true, cwd: "/tmp", requireMention: true, collaborators: [], sandboxMode: "off", memoEnabled: false }) } as never, ownerIds: ["owner"] },
      personalTransport: { accountId: "7001001", sendAsMe: vi.fn() },
      gate: new ApprovalGate(),
      createSession: () => ({
        run: async (inp) => { seenInput = String(inp); return { text: "ok", stopReason: "completed" }; },
        abort: () => {},
        subscribe: () => () => {},
      }),
    });
    await bWiring.handleMessage({ chatId: "oc_w", chatType: "group", messageId: "mw1", senderId: "owner", senderType: "user", mentioned: true, text: "hi" });
    await bWiring.waitForBackgroundTasks();
    expect(JSON.parse(seenInput).personal_send).toContain("current_chat=oc_w");
  });
});

describe("PR #50 om_... reply pairing and omt_... jump URL", () => {
  it("resolves --reply-to om_... via openApiLookup + cmd=43 exact timestamp, pairs omt_... thread jump link, and fails closed on ambiguity/cross-chat", async () => {
    const targetSec = 1798638037;
    const sentSec = 1798638100;
    let sent = false;
    const openApiLookup = {
      getMessage: vi.fn(async (id: string) => {
        if (id === "om_parent") return { messageId: "om_parent", chatId: "oc_target", createTimeMs: targetSec * 1000 + 250, threadId: sent ? "omt_real_thread" : undefined };
        if (id === "om_cross") return { messageId: "om_cross", chatId: "oc_other", createTimeMs: targetSec * 1000 };
        return undefined;
      }),
      listChatMessages: vi.fn(async (_chat: string, threadId?: string) =>
        threadId === "omt_real_thread"
          ? [{ messageId: "om_sent_1", chatId: "oc_target", createTimeMs: sentSec * 1000 + 100, threadId: "omt_real_thread", senderType: "user", text: "ping in thread" }]
          : [],
      ),
    };

    const transport = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      chatMap: { oc_target: "9001" },
      openApiLookup,
      fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
        if (pkt.cmd === 64) {
          return makePacketResponse(64, encMapEntry(1, "9001", concatBytes(encStringField(1, "9001"), encStringField(4, "Target Group"), encVarintField(15, 20))));
        }
        if (pkt.cmd === 43) {
          const msgBytes = concatBytes(encStringField(1, "7725099"), encStringField(3, "7002"), encVarintField(4, targetSec), encStringField(10, "9001"), encVarintField(13, 18));
          return makePacketResponse(43, encBytesField(1, concatBytes(encVarintField(1, 18), encBytesField(2, msgBytes))));
        }
        if (pkt.cmd === 8) {
          const msgBytes = concatBytes(encStringField(1, "7725100"), encStringField(3, "7001001"), encVarintField(4, sentSec), encStringField(8, "7725099"), encStringField(10, "9001"), encStringField(20, "7725099"));
          return makePacketResponse(8, encMapEntry(1, "7725100", msgBytes));
        }
        if (pkt.cmd === 5) {
          sent = true;
          const msgBytes = concatBytes(encStringField(1, "7725100"), encStringField(3, "7001001"), encVarintField(4, sentSec), encStringField(8, "7725099"), encStringField(10, "9001"), encStringField(20, "7725099"));
          return makePacketResponse(5, encBytesField(1, msgBytes));
        }
        throw new Error(`unexpected ${pkt.cmd}`);
      }) as unknown as typeof fetch,
    });

    const target = await transport.resolveTarget("oc_target");
    expect(await transport.resolveReply("om_cross", target as { id: string; openChatId: string })).toBeNull();
    const anchor = await transport.resolveReply("om_parent", target as { id: string; openChatId: string });
    expect(anchor).toMatchObject({ openMessageId: "om_parent", nativeMessageId: "7725099", rootNativeMessageId: "7725099", targetChatId: "9001" });

    const receipt = await transport.sendAsMe({
      accountId: "7001001", targetId: "9001", openChatId: "oc_target", text: "ping in thread",
      replyTo: anchor!.nativeMessageId, replyOpenMessageId: anchor!.openMessageId, rootId: anchor!.rootNativeMessageId, replyInThread: true, clientMessageKey: "cmk_pair_1",
    });
    expect(receipt).toMatchObject({ nativeMessageId: "7725100", messageId: "om_sent_1", threadId: "omt_real_thread" });

    const { buildPersonalJumpUrl } = await import("../src/modules/protocol-im/personal-send-cards.js");
    expect(buildPersonalJumpUrl({ openChatId: "oc_target", targetId: "9001", threadId: receipt.threadId }))
      .toBe("https://applink.feishu.cn/client/thread/open?open_chat_id=oc_target&open_thread_id=omt_real_thread");

    const tAmb = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      chatMap: { oc_target: "9001" },
      openApiLookup,
      fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
        if (pkt.cmd === 64) return makePacketResponse(64, encMapEntry(1, "9001", concatBytes(encStringField(1, "9001"), encVarintField(15, 2))));
        if (pkt.cmd === 43) {
          const m1 = concatBytes(encStringField(1, "1"), encVarintField(4, targetSec), encStringField(10, "9001"));
          const m2 = concatBytes(encStringField(1, "2"), encVarintField(4, targetSec), encStringField(10, "9001"));
          return makePacketResponse(43, concatBytes(encBytesField(1, concatBytes(encVarintField(1, 1), encBytesField(2, m1))), encBytesField(1, concatBytes(encVarintField(1, 2), encBytesField(2, m2)))));
        }
        throw new Error(`unexpected ${pkt.cmd}`);
      }) as unknown as typeof fetch,
    });
    expect(await tAmb.resolveReply("om_parent", { id: "9001", openChatId: "oc_target" })).toBeNull();
  });

  it("suppresses redundant ephemeral outcome card when cmd=8 echoes threadId === nativeMessageId on main-timeline send", async () => {
    const messenger = makeEphemeralMessenger();
    const transport = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      chatMap: { oc_same: "9001" },
      openApiLookup: {
        getMessage: vi.fn(async () => undefined),
        listChatMessages: vi.fn(async () => {
          throw new Error("must not query listChatMessages for non-thread main-timeline send");
        }),
      },
      fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
        if (pkt.cmd === 64) {
          return makePacketResponse(64, encMapEntry(1, "9001", concatBytes(encStringField(1, "9001"), encStringField(4, "Same Group"))));
        }
        if (pkt.cmd === 5) {
          const msgBytes = concatBytes(encStringField(1, "7725999"), encStringField(3, "7001001"), encStringField(10, "9001"), encStringField(20, "7725999"));
          return makePacketResponse(5, encBytesField(1, msgBytes));
        }
        if (pkt.cmd === 8) {
          const msgBytes = concatBytes(encStringField(1, "7725999"), encStringField(3, "7001001"), encStringField(10, "9001"), encStringField(20, "7725999"));
          return makePacketResponse(8, encMapEntry(1, "7725999", msgBytes));
        }
        throw new Error(`unexpected ${pkt.cmd}`);
      }) as unknown as typeof fetch,
    });
    const gate = new PersonalSendGate({
      messenger,
      personalTransport: transport,
      ownerIds: ["ou_owner"],
    });
    const draft = await gate.draft({
      sessionId: "s-main",
      ownerActorId: "ou_owner",
      chatId: "oc_same",
      to: "oc_same",
      text: "hello main",
    });
    expect(draft.status).toBe("pending");
    await gate.handleAction({
      kind: "personal_send_once",
      draftId: draft.draftId!,
      actorId: "ou_owner",
      chatId: "oc_same",
      cardMessageId: draft.cardMessageId!,
    });
    const outcome = await draft.outcome;
    expect(outcome).toMatchObject({ status: "sent", nativeMessageId: "7725999" });
    expect(messenger.deleteEphemeralCard).toHaveBeenCalledWith(draft.cardMessageId);
    expect(messenger.sendEphemeralCard).toHaveBeenCalledTimes(1);
  });

  it("fails closed on main-timeline quoted om_... mismatch, falls back to rootId only in-thread, detects cross-chunk ambiguity, supports media snapshots, and pairs auto-prefixed mentions", async () => {
    const { createMessengerOpenApiLookup } = await import("../src/modules/protocol-im/personal-gateway-transport.js");

    // (a) Media message snapshot without peerMessage still resolves via top-level snap fields.
    const lookup = createMessengerOpenApiLookup({
      getInboundSnapshot: vi.fn(async () => ({
        kind: "image" as const,
        chatId: "oc_target",
        messageId: "om_img",
        senderId: "ou_author",
        senderType: "user" as const,
        createdAtMs: 1798638050_200,
        mentions: [],
        leadingMentions: [],
        rawText: "",
        bodyText: "",
        text: "",
        commandText: "",
        imageKeys: ["img_v2_123"],
        isCard: false,
        isProgress: false,
        peerMessage: undefined,
      })),
      listScopeMessages: vi.fn(async () => ({ items: [], next: undefined })),
    });
    expect(await lookup.getMessage("om_img")).toEqual({
      messageId: "om_img",
      chatId: "oc_target",
      createTimeMs: 1798638050_200,
      rootId: undefined,
      threadId: undefined,
      senderId: "ou_author",
      senderType: "user",
      text: undefined,
    });

    // (b) Main-timeline quoted message (has rootId, NO threadId) MUST fail closed when target ts misses.
    // (c) Threaded message (has threadId AND rootId) MAY fall back to rootId and updates openMessageId to rootId.
    const rootSec = 1798638000;
    const missSec = 1798638050;
    const openApiLookup = {
      getMessage: vi.fn(async (id: string) => {
        if (id === "om_main_quote") return { messageId: "om_main_quote", chatId: "oc_target", createTimeMs: missSec * 1000, rootId: "om_root", senderId: "ou_a" };
        if (id === "om_thread_child") return { messageId: "om_thread_child", chatId: "oc_target", createTimeMs: missSec * 1000, rootId: "om_root", threadId: "omt_1", senderId: "ou_b" };
        if (id === "om_root") return { messageId: "om_root", chatId: "oc_target", createTimeMs: rootSec * 1000, threadId: "omt_1", senderId: "ou_root" };
        return undefined;
      }),
      listChatMessages: vi.fn(async (_chat: string, threadId?: string) =>
        threadId === "omt_1"
          ? [{ messageId: "om_sent_m", chatId: "oc_target", createTimeMs: 1798638100 * 1000, threadId: "omt_1", senderType: "user", text: "@Alice ping" }]
          : [],
      ),
    };
    const tRoot = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      chatMap: { oc_target: "9001" },
      openApiLookup,
      fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
        if (pkt.cmd === 64) return makePacketResponse(64, encMapEntry(1, "9001", concatBytes(encStringField(1, "9001"), encVarintField(15, 2))));
        if (pkt.cmd === 43) {
          const m = concatBytes(encStringField(1, "77001"), encStringField(3, "7002"), encVarintField(4, rootSec), encStringField(10, "9001"), encVarintField(13, 1));
          return makePacketResponse(43, encBytesField(1, concatBytes(encVarintField(1, 1), encBytesField(2, m))));
        }
        if (pkt.cmd === 5) {
          const m = concatBytes(encStringField(1, "77002"), encStringField(3, "7001001"), encVarintField(4, 1798638100), encStringField(8, "77001"), encStringField(10, "9001"), encStringField(20, "77001"));
          return makePacketResponse(5, encBytesField(1, m));
        }
        if (pkt.cmd === 8) {
          const m = concatBytes(encStringField(1, "77002"), encStringField(3, "7001001"), encVarintField(4, 1798638100), encStringField(8, "77001"), encStringField(10, "9001"), encStringField(20, "77001"));
          return makePacketResponse(8, encMapEntry(1, "77002", m));
        }
        throw new Error(`unexpected ${pkt.cmd}`);
      }) as unknown as typeof fetch,
    });
    expect(await tRoot.resolveReply("om_main_quote", { id: "9001", openChatId: "oc_target" })).toBeNull();
    const threadFallback = await tRoot.resolveReply("om_thread_child", { id: "9001", openChatId: "oc_target" });
    expect(threadFallback).toMatchObject({ openMessageId: "om_root", nativeMessageId: "77001", threadId: "omt_1", authorId: "7002" });

    // (d) Auto-prefixed mention ("ping" + mention Alice -> "@Alice ping") still pairs om_sent_m.
    const sent = await tRoot.sendAsMe({
      accountId: "7001001",
      targetId: "9001",
      openChatId: "oc_target",
      text: "ping",
      mentions: [{ id: "7100738", name: "Alice" }],
      replyTo: "77001",
      replyOpenMessageId: "om_root",
      threadId: "omt_1",
      replyInThread: true,
      clientMessageKey: "cmk_mention_pair",
    });
    expect(sent).toMatchObject({ nativeMessageId: "77002", messageId: "om_sent_m", threadId: "omt_1" });

    // (e) Cross-chunk boundary same-second ambiguity (pos 50 and pos 51 share ts) MUST fail closed.
    const boundarySec = 1798639000;
    const tBoundary = new NativeFeishuPersonalTransport({
      credentials: SYNTH_CREDS,
      chatMap: { oc_target: "9001" },
      openApiLookup: {
        getMessage: vi.fn(async () => ({ messageId: "om_b", chatId: "oc_target", createTimeMs: boundarySec * 1000 })),
      },
      fetchImpl: vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/messenger/")) return new Response("<html></html>", { status: 200 });
        const pkt = decodePacket(new Uint8Array(init!.body as Uint8Array));
        if (pkt.cmd === 64) return makePacketResponse(64, encMapEntry(1, "9001", concatBytes(encStringField(1, "9001"), encVarintField(15, 60))));
        if (pkt.cmd === 43) {
          const reqFields = decodeFields(pkt.payload);
          const positions = reqFields.filter((f) => f.field === 2 && f.varint !== undefined).map((f) => Number(f.varint));
          const entries: Uint8Array[] = [];
          for (const pos of positions) {
            const ct = pos === 50 || pos === 51 ? boundarySec : boundarySec + (pos - 50);
            const id = pos === 50 ? "50000" : pos === 51 ? "51000" : String(pos);
            const m = concatBytes(encStringField(1, id), encVarintField(4, ct), encStringField(10, "9001"), encVarintField(13, pos));
            entries.push(encBytesField(1, concatBytes(encVarintField(1, pos), encBytesField(2, m))));
          }
          return makePacketResponse(43, concatBytes(...entries));
        }
        throw new Error(`unexpected ${pkt.cmd}`);
      }) as unknown as typeof fetch,
    });
    expect(await tBoundary.resolveReply("om_b", { id: "9001", openChatId: "oc_target" })).toBeNull();
  });
});
