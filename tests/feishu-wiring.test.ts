import { fakeFeishu } from "./fixtures/feishu.js";
import { currentText } from "./feishu-input.js";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { UserPromptInput } from "../src/core/types.js";
import {
  ApprovalGate,
  ChatBindingStore,
  FeishuSessionBridge,
  LarkCliEventSource,
  LarkCliMessenger,
  createFeishuChatProfileModule,
  getIMMessages,
  normalizeIMLocale,
  resolveIMLocale,
  listAvailableProfiles,
  parseFeishuCardCallback,
  parseWiringCommandArgs,
  renderFeishuWiringCard,
  resolveChatMemoPath,
  type FeishuCard,
  type FeishuSessionContext,
  type FeishuSessionHost,
} from "../src/modules/protocol-im/index.js";

describe("Feishu per-group wiring (ephemeral card, ChatBindingStore, multi-group workdir/profile/sandbox/collaborators)", () => {
  it("persists bindings in ChatBindingStore, lists profiles, guards memo paths, and parses /wire shortcut args", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-wiring-store-"));
    try {
      const storePath = path.join(tmpDir, "chats.json");
      const store1 = new ChatBindingStore({ filePath: storePath });
      expect(store1.isWired("oc_a")).toBe(false);

      store1.set({
        chatId: "oc_a",
        wired: true,
        cwd: "/repo/a",
        profile: "sim",
        requireMention: true,
        collaborators: ["ou_collab_1", "cli_bot_1"],
        sandboxMode: "off",
        memoEnabled: true,
      });
      expect(store1.isWired("oc_a")).toBe(true);

      // Reload from disk
      const store2 = new ChatBindingStore({ filePath: storePath });
      expect(store2.get("oc_a")).toMatchObject({
        chatId: "oc_a",
        wired: true,
        cwd: "/repo/a",
        profile: "sim",
        requireMention: true,
        collaborators: ["ou_collab_1", "cli_bot_1"],
        sandboxMode: "off",
        memoEnabled: true,
      });

      store2.unwire("oc_a");
      expect(store2.isWired("oc_a")).toBe(false);
      expect(new ChatBindingStore({ filePath: storePath }).isWired("oc_a")).toBe(false);

      // Profile discovery & memo path traversal guard
      const profilesDir = path.join(tmpDir, "profiles");
      fs.mkdirSync(path.join(profilesDir, "oncall"), { recursive: true });
      fs.writeFileSync(path.join(profilesDir, "sim.md"), "Simulator role", "utf-8");
      fs.writeFileSync(path.join(profilesDir, "oncall", "AGENTS.md"), "Oncall role", "utf-8");
      expect(listAvailableProfiles({ profilesDir })).toEqual(["default", "oncall", "sim"]);

      const memosDir = path.join(tmpDir, "memos");
      expect(resolveChatMemoPath("oc_a", { memosDir })).toBe(path.join(memosDir, "oc_a.md"));
      expect(resolveChatMemoPath("../escape", { memosDir })).toBeUndefined();
      expect(resolveChatMemoPath("..", { memosDir })).toBeUndefined();

      // Named profile + memo path prompt fragment
      const mod = createFeishuChatProfileModule({
        chatId: "oc_a",
        profile: "sim",
        profilesDir,
        memoPath: resolveChatMemoPath("oc_a", { memosDir }),
      });
      const ctx = {
        sessionId: "s1",
        cwd: tmpDir,
        sessionDir: tmpDir,
        transcriptPath: path.join(tmpDir, "t.json"),
        turn: 0,
        signal: new AbortController().signal,
      };
      const frag = mod.promptFragment?.(ctx) ?? "";
      expect(frag).toContain("Simulator role");
      expect(frag).toContain(path.join(memosDir, "oc_a.md"));

      // Shortcut /wire arg parser
      expect(parseWiringCommandArgs("cwd=/work/sim profile=sim mention=false sandbox=strict memo=true")).toEqual({
        cwd: "/work/sim",
        profile: "sim",
        requireMention: false,
        sandboxMode: "strict",
        memoEnabled: true,
      });
      expect(parseWiringCommandArgs(`cwd="/work/with spaces" profile='dev' memo=0`)).toEqual({
        cwd: "/work/with spaces", profile: "dev", memoEnabled: false,
      });
      expect(parseWiringCommandArgs("unwire")).toEqual({ unwire: true });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("renders owner-only wiring form card with all 6 profile fields and parses form_value callbacks", () => {
    const card = renderFeishuWiringCard({
      chatId: "oc_dev",
      mode: "offer",
      binding: {
        cwd: "/data00/home/alice/sim",
        profile: "sim",
        requireMention: true,
        collaborators: ["ou_alice", "cli_helper"],
        sandboxMode: "off",
        memoEnabled: true,
      },
      profiles: ["default", "sim", "oncall"],
      workspacePresets: ["/workspace/sim", "/tmp/onlyloops"],
      originMessageId: "om_orig_1",
      hasPendingMessage: true,
    });
    const raw = JSON.stringify(card);
    expect(raw).toContain('"default_value":"~/sim"'); expect(raw).not.toContain("/home/alice");
    expect(raw).toContain("only visible to you");
    const zhCard = renderFeishuWiringCard({
      chatId: "oc_dev",
      mode: "offer",
      binding: {
        cwd: "/workspace/sim",
        profile: "sim",
        requireMention: true,
        collaborators: ["ou_alice", "cli_helper"],
        sandboxMode: "off",
        memoEnabled: true,
      },
      profiles: ["default", "sim", "oncall"],
      locale: "zh-CN",
    });
    expect(zhCard.config.summary?.content).toContain("仅你可见");
    expect(zhCard.config.locales).toEqual(["en_us", "zh_cn"]);
    expect(zhCard.config.summary?.i18n_content?.en_us).toContain("only visible to you");
    const form = zhCard.body.elements.find(el => el.tag === "form");
    expect(form?.elements.find(el => el.tag === "button")).toMatchObject({
      text: { i18n_content: { en_us: "Wire group", zh_cn: getIMMessages("zh-CN").wiringSubmitBtn } },
    });
    expect(form?.elements.find(el => el.tag === "select_static" && el.name === "memo_enabled")).toMatchObject({
      options: [{ value: "true", text: { i18n_content: { en_us: "Enabled", zh_cn: getIMMessages("zh-CN").wiringOptionEnabled } } }, { value: "false" }],
    });
    expect(raw).toContain("onlyloops_chat_wiring");
    expect(raw).toContain("/workspace/sim");
    expect(raw).toContain("multi_select_person");
    expect(raw).toContain("cli_helper");
    expect(raw).toContain("sandbox_mode");
    expect(raw).toContain("memo_enabled");

    const parsed = parseFeishuCardCallback({
      operator: { open_id: "ou_owner" },
      context: { open_message_id: "om_ephemeral_1" },
      action: {
        value: { kind: "wire_submit", chatId: "oc_dev", originMessageId: "om_orig_1" },
        form_value: {
          cwd: "/workspace/sim",
          profile: "sim",
          require_mention: "false",
          collaborators: ["ou_alice"],
          sandbox_mode: "strict",
          memo_enabled: "true",
        },
      },
    });
    expect(parsed).toEqual({
      kind: "wire_submit",
      chatId: "oc_dev",
      originMessageId: "om_orig_1",
      cardMessageId: "om_ephemeral_1",
      actorId: "ou_owner",
      form: {
        cwd: "/workspace/sim",
        profile: "sim",
        require_mention: "false",
        collaborators: ["ou_alice"],
        sandbox_mode: "strict",
        memo_enabled: "true",
      },
    });
  });

  it("invokes Feishu ephemeral send/delete APIs in LarkCliMessenger and treats already-deleted as idempotent", async () => {
    const calls: Array<{ args: string[]; input: string }> = [];
    const messenger = new LarkCliMessenger({
      profile: "onlyloops",
      runner: async (args, input) => {
        calls.push({ args, input });
        if (args[2] === "/open-apis/ephemeral/v1/send") {
          return JSON.stringify({ data: { message_id: "om_eph_99" } });
        }
        if (args[2] === "/open-apis/ephemeral/v1/delete") {
          throw new Error("lark-cli api POST exited 1: message already deleted");
        }
        return "{}";
      },
    });
    const card: FeishuCard = { schema: "2.0", config: { update_multi: true }, body: { elements: [] } };
    const id = await messenger.sendEphemeralCard("oc_1", "ou_owner", card);
    expect(id).toBe("om_eph_99");
    expect(calls[0]!.args).toContain("/open-apis/ephemeral/v1/send");
    expect(JSON.parse(calls[0]!.input)).toMatchObject({ chat_id: "oc_1", open_id: "ou_owner", msg_type: "interactive" });

    // Should not throw when Feishu says already deleted
    await expect(messenger.deleteEphemeralCard("om_eph_99")).resolves.toBeUndefined();
    expect(calls[1]!.args).toContain("/open-apis/ephemeral/v1/delete");
  });

  it("initializes new threads from command and picker selections across bridge restarts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-model-"));
    try {
      const filePath = path.join(tmpDir, "chats.json");
      const store = new ChatBindingStore({ filePath });
      const initial = store.set({
        chatId: "chat", wired: true, cwd: "/repo", profile: "dev", model: "old",
        requireMention: true, collaborators: ["peer"], sandboxMode: "off",
      });
      const created: Array<string | undefined> = [];
      const runs: Array<string | undefined> = [];
      const onBindingChange = vi.fn();
      let pickerSession = "";
      const start = (bindings: ChatBindingStore) => new FeishuSessionBridge({
        gate: new ApprovalGate(), replyInThread: true,
        messenger: { sendCard: async () => "sent", replyCard: async () => "reply", patchCard: async () => {} },
        wiring: { store: bindings, ownerIds: ["owner"], onBindingChange },
        listModels: () => ["old", "one", "two"],
        createSession(id, ctx): FeishuSessionHost {
          pickerSession = id;
          let model = ctx?.binding?.model;
          created.push(model);
          return {
            subscribe: () => () => {}, abort() {},
            setRequestedModel(value) { model = value; },
            async run() { runs.push(model); return { text: "ok", stopReason: "completed" }; },
          };
        },
      });
      let bridge = start(store);
      const send = (messageId: string, text: string, rootId?: string) => bridge.handleMessage({
        chatId: "chat", chatType: "group", senderType: "user", senderId: "owner", mentioned: true, messageId, text, rootId,
      });
      await send("command", "/model one");
      await send("fresh", "hello");
      expect(created).toEqual(["old", "one"]);
      bridge = start(new ChatBindingStore({ filePath }));
      await send("restart", "hello");
      const response = await bridge.handleCardCallback({
        operator: { open_id: "owner" },
        action: { value: { kind: "pick_model", sessionId: pickerSession, model: "two" } },
      });
      expect(response.toast.type).toBe("info");
      await send("again", "hello", "restart");
      const reloaded = new ChatBindingStore({ filePath });
      expect(reloaded.get("chat")).toEqual({ ...initial, model: "two", updatedAt: expect.any(String) });
      expect(onBindingChange).toHaveBeenCalledTimes(2);
      bridge = start(reloaded);
      await send("last", "hello");
      expect(created).toEqual(["old", "one", "one", "two"]);
      expect(runs).toEqual(["one", "one", "two", "two"]);

      fs.mkdirSync(`${filePath}.tmp`);
      await expect(send("failed", "/model old")).rejects.toThrow();
      expect(reloaded.get("chat")?.model).toBe("two");
      expect(new ChatBindingStore({ filePath }).get("chat")?.model).toBe("two");
      expect(onBindingChange).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces owner-only ephemeral wiring, replays pending message after submit, isolates multi-group bindings, and supports unwire", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-wiring-e2e-"));
    try {
      const store = new ChatBindingStore({ filePath: path.join(tmpDir, "chats.json") });
      const ephemeralSent: Array<{ chatId: string; openId: string; card: FeishuCard }> = [];
      const ephemeralDeleted: string[] = [];
      const sessionContexts: Array<{ sessionId: string; ctx?: FeishuSessionContext }> = [];
      const runs: Array<{ sessionId: string; input: UserPromptInput }> = [];
      let ephSeq = 0;

      const bridge = new FeishuSessionBridge({
        messenger: {
          sendCard: vi.fn(async () => "om_pub"),
          patchCard: vi.fn(async () => {}),
          replyCard: vi.fn(async () => "om_reply"),
          sendEphemeralCard: vi.fn(async (chatId, openId, card) => {
            ephemeralSent.push({ chatId, openId, card });
            return `om_eph_${++ephSeq}`;
          }),
          deleteEphemeralCard: vi.fn(async (id) => {
            ephemeralDeleted.push(id);
          }),
        },
        gate: new ApprovalGate(),
        replyInThread: true,
        wiring: {
          store,
          ownerIds: ["ou_owner"],
          defaultCwd: "/default/repo",
          defaultSandboxMode: "best-effort",
        },
        createSession(sessionId, ctx): FeishuSessionHost {
          sessionContexts.push({ sessionId, ctx });
          return {
            subscribe: () => () => {},
            abort() {},
            async run(input) {
              runs.push({ sessionId, input });
              return { text: "ok", stopReason: "completed" };
            },
          };
        },
      });

      // 1. Unwired group: non-owner @mention is ignored completely (no ephemeral card, no run)
      await bridge.handleMessage({
        chatId: "oc_group_a",
        chatType: "group",
        messageId: "om_stranger",
        senderId: "ou_stranger",
        mentioned: true,
        text: "run bash",
      });
      expect(ephemeralSent).toHaveLength(0);
      expect(runs).toHaveLength(0);

      // 2. Unwired group: owner @mention triggers owner-only ephemeral wiring card, does NOT run yet
      await bridge.handleMessage({
        chatId: "oc_group_a",
        chatType: "group",
        messageId: "om_owner_1",
        senderId: "ou_owner",
        mentioned: true,
        text: "check simulator status",
      });
      expect(ephemeralSent).toHaveLength(1);
      expect(ephemeralSent[0]!.chatId).toBe("oc_group_a");
      expect(ephemeralSent[0]!.openId).toBe("ou_owner");
      expect(runs).toHaveLength(0);

      // 3. Non-owner trying to submit the wiring card is rejected
      const denied = await bridge.handleCardCallback({
        operator: { open_id: "ou_stranger" },
        action: { value: { kind: "wire_submit", chatId: "oc_group_a", originMessageId: "om_owner_1" }, form_value: { cwd: "/evil" } },
      });
      expect(denied.toast.type).toBe("error");
      expect(store.isWired("oc_group_a")).toBe(false);

      // 4. Owner submits wiring card -> persists binding, deletes ephemeral card, replays pending message with new binding
      const wiredResp = await bridge.handleCardCallback({
        operator: { open_id: "ou_owner" },
        context: { open_message_id: "om_eph_1" },
        action: {
          value: { kind: "wire_submit", chatId: "oc_group_a", originMessageId: "om_owner_1" },
          form_value: {
            cwd: "/repos/simulator",
            profile: "sim",
            require_mention: "false",
            collaborators: ["ou_collab"],
            sandbox_mode: "off",
            memo_enabled: "true",
          },
        },
      });
      expect(wiredResp.toast.type).toBe("info");
      expect(ephemeralDeleted).toContain("om_eph_1");
      // Wait a tick for replayed handleMessage turn to complete
      await new Promise((r) => setTimeout(r, 20));
      expect(runs).toHaveLength(1);
      expect(currentText(runs[0]!.input)).toBe("check simulator status");
      expect(sessionContexts[0]!.ctx?.binding).toMatchObject({
        chatId: "oc_group_a",
        cwd: "/repos/simulator",
        profile: "sim",
        requireMention: false,
        collaborators: ["ou_collab"],
        sandboxMode: "off",
        memoEnabled: true,
      });

      // 5. Collaborator check: listed collaborator allowed (even without @ because requireMention=false), unlisted blocked
      await bridge.handleMessage({
        chatId: "oc_group_a",
        chatType: "group",
        messageId: "om_c1",
        senderId: "ou_collab",
        text: "collab message",
      });
      await bridge.handleMessage({
        chatId: "oc_group_a",
        chatType: "group",
        messageId: "om_s2",
        senderId: "ou_stranger",
        mentioned: true,
        text: "unlisted user",
      });
      expect(runs).toHaveLength(2);
      expect(currentText(runs[1]!.input)).toBe("collab message");

      // 6. Second group wired via inline /wire shortcut gets completely separate workdir & profile
      await bridge.handleMessage({
        chatId: "oc_group_b",
        chatType: "group",
        messageId: "om_b_wire",
        senderId: "ou_owner",
        mentioned: true,
        senderType: "user", text: "/wire cwd=/repos/onlyloops profile=dev sandbox=strict mention=true memo=false",
      });
      await bridge.handleMessage({
        chatId: "oc_group_b",
        chatType: "group",
        messageId: "om_b_1",
        senderId: "ou_owner",
        mentioned: true,
        text: "run onlyloops tests",
      });
      expect(runs).toHaveLength(3);
      expect(sessionContexts.at(-1)!.ctx?.binding).toMatchObject({
        chatId: "oc_group_b",
        cwd: "/repos/onlyloops",
        profile: "dev",
        requireMention: true,
        sandboxMode: "strict",
        memoEnabled: false,
      });

      // 7. Unwire group A -> subsequent messages from collaborator are ignored
      const unwireResp = await bridge.handleCardCallback({
        operator: { open_id: "ou_owner" },
        action: { value: { kind: "wire_unwire", chatId: "oc_group_a" } },
      });
      expect(unwireResp.toast.type).toBe("info");
      expect(store.isWired("oc_group_a")).toBe(false);
      await bridge.handleMessage({
        chatId: "oc_group_a",
        chatType: "group",
        messageId: "om_after_unwire",
        senderId: "ou_collab",
        mentioned: true,
        text: "should be ignored",
      });
      expect(runs).toHaveLength(3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces wiring/collaborator auth on session card callbacks, rebuilds busy stale sessions, handles null collaborators and empty form_value, and cleans up pending ephemeral cards on inline /wire", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-wiring-reg-"));
    try {
      // 1. LarkCliEventSource handles empty string form_value: "" without throwing SyntaxError
      const callbacks: unknown[] = [];
      const errors: unknown[] = [];
      const fake = fakeFeishu();
      const source = new LarkCliEventSource({
        profile: "onlyloops",
        spawn: fake.spawn,
        authorize: () => true,
        onError: (e) => errors.push(e),
      });
      source.start({ handleMessage: () => {}, handleCardCallback: (p) => callbacks.push(p) });
      fake.card({
        chat_id: "oc_1",
        event_id: "ev_empty_form",
        operator_id: "ou_owner",
        action_value: JSON.stringify({ kind: "wire_dismiss", chatId: "oc_1" }),
        form_value: "",
      });
      source.stop();
      expect(errors).toHaveLength(0);
      expect(callbacks).toHaveLength(1);
      expect(parseFeishuCardCallback(callbacks[0])).toMatchObject({ kind: "wire_dismiss", chatId: "oc_1", actorId: "ou_owner" });

      // 2. Full bridge checks: callback auth, busy stale rebuild + unwire abort, null collaborators clear, inline /wire ephemeral cleanup
      const store = new ChatBindingStore({ filePath: path.join(tmpDir, "chats.json") });
      store.set({
        chatId: "oc_busy",
        wired: true,
        cwd: "/repo-v1",
        requireMention: true,
        collaborators: ["ou_alice", "cli_bot_1"],
        sandboxMode: "off",
      });

      let turnGateResolve!: () => void;
      let turnGate = new Promise<void>((r) => { turnGateResolve = r; });
      const createdCwds: string[] = [];
      const runs: UserPromptInput[] = [];
      const aborts: string[] = [];
      const deletedEphemeral: string[] = [];
      let ephSeq = 0;

      const bridge = new FeishuSessionBridge({
        messenger: {
          sendCard: vi.fn(async () => "om_pub"),
          patchCard: vi.fn(async () => {}),
          replyCard: vi.fn(async () => "om_reply"),
          sendEphemeralCard: vi.fn(async () => `om_eph_${++ephSeq}`),
          deleteEphemeralCard: vi.fn(async (id) => { deletedEphemeral.push(id); }),
        },
        gate: new ApprovalGate(),
        replyInThread: true,
        wiring: {
          store,
          ownerIds: ["ou_owner"],
          defaultCwd: "/default",
        },
        createSession(sessionId, ctx): FeishuSessionHost {
          createdCwds.push(ctx?.binding?.cwd ?? "");
          return {
            subscribe: () => () => {},
            abort() {
              aborts.push(sessionId);
              turnGateResolve();
            },
            async run(input) {
              runs.push(input);
              await turnGate;
              return { text: "done", stopReason: "completed" };
            },
          };
        },
      });

      // Start a busy turn in oc_busy (cwd=/repo-v1)
      const busyTurn = bridge.handleMessage({
        chatId: "oc_busy",
        chatType: "group",
        messageId: "om_busy_1",
        senderId: "ou_owner",
        mentioned: true,
        text: "long task",
      });
      await Promise.resolve();
      await Promise.resolve();

      // Unauthorized user clicking reply_option on the active session MUST be rejected
      const activeSid = Array.from((bridge as unknown as { sessions: Map<string, unknown> }).sessions.keys())[0]!;
      const unauthCb = await bridge.handleCardCallback({
        operator: { open_id: "ou_bob" },
        action: { value: { kind: "reply_option", sessionId: activeSid, label: "Proceed" } },
      });
      expect(unauthCb.toast.type).toBe("error");
      expect(runs).toHaveLength(1);

      // While busy, owner updates cwd via inline /wire cwd=/data00/home/alice/repo-v2 -> marks session stale
      await bridge.handleMessage({
        chatId: "oc_busy",
        chatType: "group",
        messageId: "om_rewire",
        senderId: "ou_owner",
        mentioned: true,
        senderType: "user", text: "/wire cwd=/data00/home/alice/repo-v2",
      });
      for (const action of [{ kind: "pick_model", model: "old" }, { kind: "reply_option", label: "Retry" }]) {
        const response = await bridge.handleCardCallback({ operator: { open_id: "ou_owner" },
          action: { value: { ...action, sessionId: activeSid } } });
        expect(response.toast.type).toBe("error");
      }
      // Finish the busy turn -> stale session is evicted on drain() finally
      turnGateResolve();
      await busyTurn;

      // Next message in the SAME thread must recreate the session with cwd=/data00/home/alice/repo-v2
      turnGate = Promise.resolve();
      await bridge.handleMessage({
        chatId: "oc_busy",
        chatType: "group",
        threadId: "omt_busy",
        rootId: "om_busy_1",
        messageId: "om_busy_2",
        senderId: "ou_owner",
        text: "follow up on v2",
      });
      expect(createdCwds).toEqual(["/repo-v1", "/data00/home/alice/repo-v2"]);

      // Clearing collaborators via form_value: { collaborators: null } clears humans while keeping bot cli_bot_1
      const saveResp = await bridge.handleCardCallback({
        operator: { open_id: "ou_owner" },
        action: {
          value: { kind: "wire_save", chatId: "oc_busy" },
          form_value: { cwd: "~/repo-v2", collaborators: null },
        },
      });
      expect(saveResp.toast.type).toBe("info");
      expect(store.get("oc_busy")?.cwd).toBe("/data00/home/alice/repo-v2");
      expect(store.get("oc_busy")?.collaborators).toEqual(["cli_bot_1"]);

      // Unwiring while a turn is busy aborts the active session immediately
      turnGate = new Promise<void>((r) => { turnGateResolve = r; });
      const busyTurn2 = bridge.handleMessage({
        chatId: "oc_busy",
        chatType: "group",
        messageId: "om_busy_3",
        senderId: "ou_owner",
        mentioned: true,
        text: "another long task",
      });
      await Promise.resolve();
      await Promise.resolve();
      await bridge.handleMessage({
        chatId: "oc_busy",
        chatType: "group",
        messageId: "om_unwire_cmd",
        senderId: "ou_owner",
        mentioned: true,
        senderType: "user", text: "/wire unwire",
      });
      await busyTurn2;
      expect(aborts.length).toBeGreaterThanOrEqual(1);

      // Inline /wire cwd=... cleans up any pending ephemeral offer card and clears pendingWiring
      await bridge.handleMessage({
        chatId: "oc_pending_cleanup",
        chatType: "group",
        messageId: "om_p1",
        senderId: "ou_owner",
        mentioned: true,
        text: "first ask",
      });
      const offerCardId = `om_eph_${ephSeq}`;
      await bridge.handleMessage({
        chatId: "oc_pending_cleanup",
        chatType: "group",
        messageId: "om_p2",
        senderId: "ou_owner",
        mentioned: true,
        senderType: "user", text: "/wire cwd=/repo-inline",
      });
      expect(deletedEphemeral).toContain(offerCardId);
      // Clicking the stale offer button afterwards must not replay "first ask"
      const runsBefore = runs.length;
      await bridge.handleCardCallback({
        operator: { open_id: "ou_owner" },
        action: { value: { kind: "wire_submit", chatId: "oc_pending_cleanup", originMessageId: "om_p1" }, form_value: { cwd: "/repo-inline" } },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(runs.length).toBe(runsBefore);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("resolves IM locales deterministically (explicit > ONLYLOOPS_LOCALE > LC_ALL/LANG > en) and localizes wiring cards", () => {
    expect(normalizeIMLocale("zh_CN.UTF-8")).toBe("zh-CN");
    expect(normalizeIMLocale("zh-Hans")).toBe("zh-CN");
    expect(normalizeIMLocale("en_US.UTF-8")).toBe("en");
    expect(normalizeIMLocale("fr_FR")).toBeUndefined();

    expect(resolveIMLocale(undefined, {})).toBe("en");
    expect(resolveIMLocale(undefined, { LANG: "zh_CN.UTF-8" })).toBe("zh-CN");
    expect(resolveIMLocale(undefined, { ONLYLOOPS_LOCALE: "en", LANG: "zh_CN.UTF-8" })).toBe("en");
    expect(resolveIMLocale("zh-CN", { ONLYLOOPS_LOCALE: "en" })).toBe("zh-CN");

    expect(getIMMessages("en").imageMessageTitle).toBe("Image message");
    expect(getIMMessages("zh-CN").imageMessageTitle).toBe("图片消息");
  });
});

it("rejects a foreign command before owner wiring or anchored session side effects", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "foreign-command-"));
  try {
    const store = new ChatBindingStore({ filePath: path.join(tmp, "chats.json") });
    store.set({ chatId: "room", wired: true, cwd: tmp, requireMention: true, collaborators: [], sandboxMode: "off" });
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const abort = vi.fn(() => finish.resolve()), onBindingChange = vi.fn();
    const bridge = new FeishuSessionBridge({
      gate: new ApprovalGate(), nativeCot: false, reactions: false, replyInThread: true,
      messenger: { sendCard: async () => "sent", replyCard: async () => "reply", patchCard: async () => {} },
      wiring: { store, ownerIds: ["owner"], onBindingChange },
      createSession: () => ({
        subscribe: () => () => {}, abort,
        async run() {
          started.resolve();
          await finish.promise;
          return { text: "stopped", stopReason: "cancelled" };
        },
      }),
    });
    const base = { senderType: "user" as const, chatId: "room", chatType: "group" as const, senderId: "owner", threadId: "topic" };
    const turn = bridge.handleMessage({ ...base, mentioned: true, messageId: "root", text: "hello" });
    await started.promise;
    const mentions = [{ key: "@_user_1", id: "ou_other", name: "Other" }];
    for (const text of ["/stop", "/wire unwire", "/line unwire"]) {
      const result = await bridge.handleMessage({ ...base, messageId: text, text, rawText: `@_user_1 ${text}`, mentions, leadingMentions: mentions });
      expect(result).toEqual({ status: "ignored", reason: "addressed_elsewhere" });
      const bodyText = `@Other ${text}`;
      for (const original of [bodyText, undefined]) {
        const post = await bridge.handleMessage({ ...base, messageType: "post", messageId: `post-${original === undefined ? "legacy" : "body"}-${text}`,
          text: `Title\n${text}`, rawText: `Title\n${bodyText}`, bodyText: original, commandText: text, mentions });
        expect(post).toEqual({ status: "ignored", reason: "addressed_elsewhere" });
      }
    }
    expect(store.isWired("room")).toBe(true);
    expect(onBindingChange).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(await bridge.handleMessage({ ...base, messageId: "plain", text: "/stop" })).toMatchObject({ status: "command", command: "/stop" });
    expect(abort).toHaveBeenCalledOnce();
    await turn;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

it.each(["text", "post"])("preserves ambiguous same-name %s mentions through host admission and active wiring", async messageType => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "same-name-"));
  const child = () => Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn(),
  });
  const stream = child(), onError = vi.fn();
  const source = new LarkCliEventSource({ botIds: ["self"], authorize: () => true, onError,
    spawn: vi.fn().mockReturnValueOnce(stream).mockReturnValueOnce(child()),
  });
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const abort = vi.fn(() => finish.resolve()), steer = vi.fn(), onBindingChange = vi.fn();
  const store = new ChatBindingStore({ filePath: path.join(tmp, "bindings.json") });
  store.set({ chatId: "room", wired: true, cwd: tmp, requireMention: true, collaborators: [], sandboxMode: "off" });
  const bridge = new FeishuSessionBridge({ gate: new ApprovalGate(), nativeCot: false, reactions: false,
    messenger: { sendCard: async () => "sent", replyCard: async () => "reply", patchCard: async () => {} },
    wiring: { store, ownerIds: ["owner"], onBindingChange },
    createSession: () => ({ subscribe: () => () => {}, abort, steer, async run() {
      started.resolve();
      await finish.promise;
      return { text: "stopped", stopReason: "cancelled" };
    } }),
  });
  const turn = bridge.handleMessage({ chatId: "room", threadId: "topic", senderId: "owner", chatType: "group",
    messageId: "start", mentioned: true, text: "hello" });
  const host = vi.fn(bridge.handleMessage.bind(bridge));
  const self = { key: "@_user_1", id: "self", name: "Alex" }, other = { key: "@_user_2", id: "other", name: "Alex" };
  const send = async (text: string, mentions = [self, other]) => {
    const content = messageType === "text" ? { text } : { title: "Title", content: [[{ tag: "text", text }]] };
    const index = host.mock.calls.length;
    stream.stdout.write(JSON.stringify({ chat_id: "room", chat_type: "group", thread_id: "topic", sender_id: "owner", sender_type: "user",
      message_id: `message-${index}`, message_type: messageType, content: JSON.stringify(content), mentions }) + "\n");
    const msg = host.mock.calls[index]?.[0];
    return [msg?.commandText ?? msg?.text, (await host.mock.results[index]?.value)?.status];
  };
  try {
    await started.promise;
    source.start({ handleMessage: host, handleCardCallback: vi.fn() });
    for (const cmd of ["/stop", "/wire unwire", "/line unwire"]) {
      expect(await send(`@_user_1 @_user_2 ${cmd}`)).toEqual([`@Alex ${cmd}`, "steered"]);
      expect(await send(`@Alex @Alex ${cmd}`)).toEqual([`@Alex @Alex ${cmd}`, "steered"]);
    }
    expect(steer).toHaveBeenCalledTimes(6);
    expect(abort).not.toHaveBeenCalled();
    expect(onBindingChange).not.toHaveBeenCalled();
    expect(store.isWired("room")).toBe(true);
    expect(await send("@Alex /stop", [self])).toEqual(["/stop", "command"]);
    expect(abort).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  } finally {
    source.stop();
    finish.resolve();
    await turn;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

describe("Feishu /line model & thinking effort support", () => {
  it("parses, validates, persists, and resets model and reasoningEffort in ChatBindingStore and inline /line args", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-effort-"));
    try {
      const filePath = path.join(tmp, "chats.json");
      expect(parseWiringCommandArgs("model=gpt-6 effort=xhigh")).toEqual({
        model: "gpt-6",
        reasoningEffort: "xhigh",
      });
      expect(parseWiringCommandArgs("model=DEFAULT thinking=DEFAULT")).toEqual({
        model: null,
        reasoningEffort: null,
      });
      expect(parseWiringCommandArgs("reasoning_effort=HIGH")).toEqual({
        reasoningEffort: "high",
      });
      expect(parseWiringCommandArgs("effort=turbo").errors?.[0]).toContain("Invalid effort");

      const store = new ChatBindingStore({ filePath });
      const saved = store.set({
        chatId: "oc_e",
        wired: true,
        cwd: "/repo",
        requireMention: true,
        collaborators: [],
        sandboxMode: "off",
        model: "  m1  ",
        reasoningEffort: "xhigh",
      });
      expect(saved.model).toBe("m1");
      expect(saved.reasoningEffort).toBe("xhigh");
      expect(() => store.set({ ...saved, reasoningEffort: "turbo" as never })).toThrow(/Invalid reasoningEffort/);

      // Corrupt on-disk reasoningEffort is ignored cleanly on load.
      fs.writeFileSync(filePath, JSON.stringify({
        version: 1,
        chats: {
          oc_e: { ...saved, reasoningEffort: "turbo" },
        },
      }));
      const reloaded = new ChatBindingStore({ filePath });
      expect(reloaded.get("oc_e")?.reasoningEffort).toBeUndefined();
      expect(reloaded.get("oc_e")?.model).toBe("m1");

      // Explicit reset omits both optional fields.
      const cleared = reloaded.set({ ...reloaded.get("oc_e")!, model: undefined, reasoningEffort: undefined });
      expect("model" in cleared).toBe(false);
      expect("reasoningEffort" in cleared).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders model dropdown when within limit, falls back to input above limit, and renders thinking select inside /line", () => {
    const baseBinding = {
      cwd: "/repo",
      requireMention: true,
      collaborators: [] as string[],
      sandboxMode: "off" as const,
      memoEnabled: false,
    };
    const dropdownCard = renderFeishuWiringCard({
      chatId: "oc_m",
      mode: "settings",
      binding: { ...baseBinding, model: "custom-old", reasoningEffort: "high" },
      profiles: ["default"],
      models: ["model-a", "model-b"],
      defaultModel: "model-a",
      defaultReasoningEffort: "medium",
      locale: "zh-CN",
    });
    const dropdownForm = dropdownCard.body.elements.find((el) => el.tag === "form");
    const modelSelect = dropdownForm?.elements.find((el) => el.tag === "select_static" && el.name === "model");
    expect(modelSelect).toMatchObject({
      initial_option: "custom-old",
    });
    if (modelSelect && modelSelect.tag === "select_static") {
      expect(modelSelect.options.map((o) => o.value)).toEqual([
        "__onlyloops_default_model__",
        "custom-old",
        "model-a",
        "model-b",
      ]);
    }
    const effortSelect = dropdownForm?.elements.find((el) => el.tag === "select_static" && el.name === "reasoning_effort");
    expect(effortSelect).toMatchObject({ initial_option: "high" });
    if (effortSelect && effortSelect.tag === "select_static") {
      expect(effortSelect.options.map((o) => o.value)).toEqual([
        "default", "off", "minimal", "low", "medium", "high", "xhigh",
      ]);
    }

    const manyModels = Array.from({ length: 120 }, (_, i) => `provider/model-${i}`);
    const inputCard = renderFeishuWiringCard({
      chatId: "oc_big",
      mode: "settings",
      binding: baseBinding,
      profiles: ["default"],
      models: manyModels,
      locale: "zh-CN",
    });
    const inputForm = inputCard.body.elements.find((el) => el.tag === "form");
    expect(inputForm?.elements.find((el) => el.tag === "input" && el.name === "model")).toBeTruthy();
    expect(JSON.stringify(inputForm)).toContain("120");
    expect(JSON.stringify(inputForm)).toContain("/model");

    // <= 99 models whose long IDs exceed the 28 KB card budget also fall back with count and /model hint.
    const longModels = Array.from({ length: 80 }, (_, i) => `provider/${"x".repeat(380)}-${i}`);
    const sizeFallbackCard = renderFeishuWiringCard({
      chatId: "oc_huge",
      mode: "settings",
      binding: baseBinding,
      profiles: ["default"],
      models: longModels,
      locale: "zh-CN",
    });
    const sizeForm = sizeFallbackCard.body.elements.find((el) => el.tag === "form");
    expect(sizeForm?.elements.find((el) => el.tag === "input" && el.name === "model")).toBeTruthy();
    expect(JSON.stringify(sizeForm)).toContain("80");
    expect(JSON.stringify(sizeForm)).toContain("/model");
    expect(JSON.stringify(sizeForm)).toContain("卡片体积上限");

    // Standalone pick_thinking callbacks are intentionally not exposed; configure thinking via /line.
    expect(parseFeishuCardCallback({
      operator: { open_id: "ou_owner" },
      action: { value: { kind: "pick_thinking", sessionId: "s1", effort: "xhigh" } },
    })).toBeNull();
  });

  it("handles inline /line model+effort updates, invalid effort rejection, card save, and queued turn-boundary reset", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-line-e2e-"));
    try {
      const filePath = path.join(tmp, "chats.json");
      const store = new ChatBindingStore({ filePath });
      store.set({
        chatId: "oc_dev",
        wired: true,
        cwd: "/repo",
        requireMention: true,
        collaborators: [],
        sandboxMode: "off",
        memoEnabled: true,
      });
      const ephemeral: Array<{ content: string }> = [];
      const replies: Array<{ content: string }> = [];
      const runs: Array<{ model?: string; effort?: string }> = [];

      const bridge = new FeishuSessionBridge({
        gate: new ApprovalGate(),
        replyInThread: true,
        locale: "zh-CN",
        defaultModel: "default-m",
        defaultReasoningEffort: "medium",
        listModels: () => ["default-m", "alt-m"],
        messenger: {
          sendCard: async () => "m",
          replyCard: async (_anchor, card) => {
            replies.push({ content: JSON.stringify(card) });
            return "r";
          },
          patchCard: async () => {},
          sendEphemeralCard: async (_chatId, _openId, card) => {
            ephemeral.push({ content: JSON.stringify(card) });
            return `eph_${ephemeral.length}`;
          },
          deleteEphemeralCard: async () => {},
        },
        wiring: { store, ownerIds: ["ou_owner"] },
        createSession(_id, ctx): FeishuSessionHost {
          let model = ctx?.binding?.model ?? "default-m";
          let effort = ctx?.binding?.reasoningEffort ?? "medium";
          return {
            subscribe: () => () => {},
            abort() {},
            setRequestedModel(value) { model = value; },
            setReasoningEffort(value) { effort = value ?? "medium"; },
            async run() {
              runs.push({ model, effort });
              return { text: "ok", stopReason: "completed" };
            },
          };
        },
      });
      const send = (messageId: string, text: string, rootId?: string) =>
        bridge.handleMessage({
          chatId: "oc_dev",
          chatType: "group",
          senderType: "user",
          senderId: "ou_owner",
          mentioned: true,
          messageId,
          text,
          rootId,
        });

      // Invalid inline effort does not mutate binding and returns an explicit error card.
      await send("m_bad", "/line effort=turbo");
      expect(store.get("oc_dev")?.reasoningEffort).toBeUndefined();
      expect(ephemeral.at(-1)?.content).toContain("Invalid effort");

      // Valid inline /line updates both fields and echoes them in the confirmation card.
      await send("m_ok", "/line model=alt-m effort=xhigh");
      expect(store.get("oc_dev")).toMatchObject({ model: "alt-m", reasoningEffort: "xhigh" });
      expect(ephemeral.at(-1)?.content).toContain("model=alt-m");
      expect(ephemeral.at(-1)?.content).toContain("thinking=xhigh");

      // /line settings card uses dropdown for 2 models and preselects both values.
      await send("m_card", "/line");
      expect(ephemeral.at(-1)?.content).toContain('"initial_option":"alt-m"');
      expect(ephemeral.at(-1)?.content).toContain('"initial_option":"xhigh"');

      // Invalid form reasoning_effort is rejected without mutating stored binding.
      const badSave = await bridge.handleCardCallback({
        operator: { open_id: "ou_owner" },
        context: { open_chat_id: "oc_dev" },
        action: {
          value: { kind: "wire_save", chatId: "oc_dev" },
          form_value: { model: "default-m", reasoning_effort: "turbo" },
        },
      });
      expect(badSave.toast.type).toBe("error");
      expect(store.get("oc_dev")).toMatchObject({ model: "alt-m", reasoningEffort: "xhigh" });

      // Valid form save resets model to default via sentinel and changes effort to low.
      const okSave = await bridge.handleCardCallback({
        operator: { open_id: "ou_owner" },
        context: { open_chat_id: "oc_dev" },
        action: {
          value: { kind: "wire_save", chatId: "oc_dev" },
          form_value: { model: "__onlyloops_default_model__", reasoning_effort: "low" },
        },
      });
      expect(okSave.toast.type).toBe("info");
      expect(store.get("oc_dev")?.model).toBeUndefined();
      expect(store.get("oc_dev")?.reasoningEffort).toBe("low");

      await send("m_run1", "hello");
      expect(runs.at(-1)).toEqual({ model: "default-m", effort: "low" });

      // Resetting thinking effort via /line applies on subsequent turns and removes the override.
      await send("m_think_def", "/line effort=default", "m_run1");
      expect(store.get("oc_dev")?.reasoningEffort).toBeUndefined();
      expect(ephemeral.at(-1)?.content).toContain("thinking=default");

      await send("m_run2", "again", "m_run1");
      expect(runs.at(-1)).toEqual({ model: "default-m", effort: "medium" });

      // /thinking is not a standalone top-level command; it routes as ordinary chat text.
      const thinkOutcome = await send("m_no_cmd", "/thinking high", "m_run1");
      expect(thinkOutcome.status).not.toBe("command");
      expect(replies.some((r) => r.content.includes("pick_thinking"))).toBe(false);

      // Even when createSession ignores ctx.binding.reasoningEffort, the first turn still applies /line effort.
      const applied: Array<string | undefined> = [];
      const fallbackStore = new ChatBindingStore({ filePath: path.join(tmp, "fallback-chats.json") });
      fallbackStore.set({
        chatId: "oc_fb",
        wired: true,
        cwd: "/repo",
        requireMention: true,
        collaborators: [],
        sandboxMode: "off",
      });
      const fbBridge = new FeishuSessionBridge({
        gate: new ApprovalGate(),
        replyInThread: true,
        messenger: {
          sendCard: async () => "m",
          replyCard: async () => "r",
          patchCard: async () => {},
          sendEphemeralCard: async () => "e",
          deleteEphemeralCard: async () => {},
        },
        wiring: { store: fallbackStore, ownerIds: ["ou_owner"] },
        createSession(): FeishuSessionHost {
          let effort: string | undefined;
          return {
            subscribe: () => () => {},
            abort() {},
            setReasoningEffort(value) { effort = value; },
            async run() {
              applied.push(effort);
              return { text: "ok", stopReason: "completed" };
            },
          };
        },
      });
      await fbBridge.handleMessage({ chatId: "oc_fb", chatType: "group", senderType: "user", senderId: "ou_owner", mentioned: true, messageId: "f1", text: "/line effort=xhigh" });
      await fbBridge.handleMessage({ chatId: "oc_fb", chatType: "group", senderType: "user", senderId: "ou_owner", mentioned: true, messageId: "f2", text: "hi" });
      expect(applied).toEqual(["xhigh"]);

      // Busy + queued turn: /line effort=default during turn 1 resets effort at turn 2 boundary.
      const queuedEfforts: Array<string | undefined> = [];
      let notifyStarted!: () => void;
      const started = new Promise<void>((r) => { notifyStarted = r; });
      let unblockFirst!: () => void;
      const firstGate = new Promise<void>((r) => { unblockFirst = r; });
      const qStore = new ChatBindingStore({ filePath: path.join(tmp, "queued-chats.json") });
      qStore.set({
        chatId: "oc_q",
        wired: true,
        cwd: "/repo",
        requireMention: true,
        collaborators: [],
        sandboxMode: "off",
        reasoningEffort: "xhigh",
      });
      const qBridge = new FeishuSessionBridge({
        gate: new ApprovalGate(),
        replyInThread: true,
        messenger: {
          sendCard: async () => "m",
          replyCard: async () => "r",
          patchCard: async () => {},
          sendEphemeralCard: async () => "e",
          deleteEphemeralCard: async () => {},
        },
        wiring: { store: qStore, ownerIds: ["ou_owner"] },
        createSession(): FeishuSessionHost {
          let effort: string | undefined;
          return {
            subscribe: () => () => {},
            abort() {},
            setReasoningEffort(value) { effort = value; },
            async run() {
              if (queuedEfforts.length === 0) {
                notifyStarted();
                await firstGate;
              }
              queuedEfforts.push(effort);
              return { text: "ok", stopReason: "completed" };
            },
          };
        },
      });
      const q1 = qBridge.handleMessage({ chatId: "oc_q", chatType: "group", senderType: "user", senderId: "ou_owner", mentioned: true, messageId: "q1", text: "first" });
      await started;
      const q2 = qBridge.handleMessage({ chatId: "oc_q", chatType: "group", senderType: "user", senderId: "ou_owner", mentioned: true, messageId: "q2", text: "second", rootId: "q1" });
      await qBridge.handleMessage({ chatId: "oc_q", chatType: "group", senderType: "user", senderId: "ou_owner", mentioned: true, messageId: "q3", text: "/line effort=default" });
      unblockFirst();
      await Promise.all([q1, q2]);
      expect(queuedEfforts).toEqual(["xhigh", undefined]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
