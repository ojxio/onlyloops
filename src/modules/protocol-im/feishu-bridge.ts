import { startsWithToken } from "./feishu-tokens.js";
import { isFeishuNoReply } from "./feishu-card-content.js";
import { createHash } from "node:crypto";
import type { Conversation, FeishuSessionHost, TurnMessage } from "./feishu-conversation.js";
import { FeishuHistory, type ReadFeishuHistory } from "./feishu-history.js";
import { FeishuInputContext, feishuInput, type FeishuUnreadNotice } from "./feishu-context.js";
import { createIMAdapterModule } from "./adapter.js";
import { ApprovalGate, TurnSnapshotTracker, type IMCallbackAction } from "./primitives.js";
import {
  parseFeishuCardCallback, renderFeishuFinalCard, renderFeishuModelListCard, renderFeishuNoticeCard,
  renderFeishuApprovalCard, renderFeishuProviderOptInCard, sanitizeDisplayTitle,
  type FeishuCard, type FeishuCardMention, type ProviderOptInCandidate,
} from "./feishu-cards.js";
import type { ChatBinding } from "./feishu-wiring.js";
import { FeishuNativeCotSession } from "./feishu-cot.js";
import { FeishuReactionStateMachine } from "./feishu-reactions.js";
import { FeishuMentionDirectory } from "./feishu-mentions.js";
import { LarkCliMessenger, type LarkCliEventSource } from "./lark-cli.js";
import { PersonalSendGate, type PersonalDraftRequest, type PersonalTransport } from "./personal-send.js";
import type { PersonalSendLedger } from "./personal-send-ledger.js"; import type { StartPersonalDraftFn } from "./personal-send-command.js";
import { getIMMessages, type IMLocale } from "./i18n.js";
import { deliverTerminalFallback } from "./feishu-delivery.js";
import { FeishuOpenApiClient, type FeishuClientOptions, type FeishuMessenger, type FeishuQuotedMessage } from "./feishu-openapi.js";
import { FeishuAnchorStore, addBounded, isFeishuAddressedElsewhere, type FeishuInboundMention } from "./feishu-anchors.js";
import { FeishuInbox, isElsewhere, type AdmittedMessage, type FeishuMessage } from "./feishu-inbox.js";
import { FeishuWiringController, type FeishuWiringOptions } from "./feishu-wiring-controller.js";
import { FeishuOptionCardLock } from "./feishu-option-lock.js";
export { FeishuOpenApiClient, isFeishuAddressedElsewhere };
export type { FeishuClientOptions, FeishuInboundMention, FeishuMessage, FeishuMessenger, FeishuQuotedMessage, FeishuWiringOptions };

export type FeishuInboundOutcome =
  | { status: "dispatched"; sessionId: string }
  | { status: "steered"; sessionId: string }
  | { status: "command"; sessionId: string; command: string }
  | { status: "wiring_handled" }
  | { status: "ready_replied"; sessionId: string }
  | { status: "ignored"; reason: "addressed_elsewhere" | "duplicate" | "unmentioned_group" | "progress_card" | "own_personal_echo" | "empty_message" | "closing" };

export type { FeishuSessionHost } from "./feishu-conversation.js";
export interface FeishuSessionContext {
  readUnseenScopeMessages?: ReadFeishuHistory;
  draftPersonalSend?: StartPersonalDraftFn;
  chatId: string;
  threadId?: string;
  rootId?: string;
  senderId?: string;
  binding?: ChatBinding;
}
export interface FeishuBridgeOptions {
  /** Scope host tools to the turn anchor, including subsequent steering messages. */
  withTurnContext?<T>(context: { chatId: string; messageId?: string }, run: () => Promise<T>): Promise<T>;
  messenger?: FeishuMessenger;
  profile?: string;
  personalTransport?: PersonalTransport; personalGate?: PersonalSendGate; personalLedger?: PersonalSendLedger;
  personalAccountId?: string; personalOwnerIds?: string[]; personalBotIds?: string[]; personalTimeoutMs?: number;
  /** Hosts exposing the history command can skip automatic thread reads. */
  historyMode?: "on-demand" | "automatic";
  gate: ApprovalGate;
  createSession(sessionId: string, context?: FeishuSessionContext): FeishuSessionHost;
  reactions?: boolean;
  nativeCot?: boolean;
  showModel?: boolean;
  replyInThread?: boolean;
  /** Require @mention for unanchored top-level group messages (default: true). Anchored threads admit follow-ups without @mention. */
  requireMention?: boolean;
  /** Optional JSON file path to persist thread/root/message anchors across restarts. */
  statePath?: string;
  /** Optional directory for downloaded inbound image attachments. */
  mediaDir?: string;
  /** Optional UI locale for cards, notices, and toasts (defaults to LC_ALL / LC_MESSAGES / LANG / "en"). */
  locale?: IMLocale | string;
  /** Optional per-group wiring configuration (enables owner-only ephemeral wiring cards and per-chat cwd/profile/sandbox/collaborators). */
  wiring?: FeishuWiringOptions;
  mentionsPath?: string;
  resolveMentions?(chatId: string): FeishuCardMention[] | Promise<FeishuCardMention[]>;
  listProviders?(sessionId: string): ProviderOptInCandidate[] | Promise<ProviderOptInCandidate[]>;
  listModels?(sessionId: string): string[] | Promise<string[]>;
  defaultModel?: string;
  onImportProvider?(action: Extract<IMCallbackAction, { kind: "import_provider" }>): void | Promise<void>;
  onError?(error: unknown): void;
}

export class FeishuSessionBridge {
  private readonly inbox = new FeishuInbox();
  private readonly background = new Set<Promise<unknown>>();
  private readonly sessions = new Map<string, Conversation>();
  private readonly cotDisabledChats = new Set<string>();
  private readonly modelDisplayDisabledChats = new Set<string>();
  private readonly chatModels = new Map<string, string>();
  private readonly unread = new Map<string, { count: number; after_ms: number; last_message_id?: string; mentions_others: boolean }>();
  private readonly history: FeishuHistory;
  private readonly anchors: FeishuAnchorStore;
  private readonly wiringCtrl?: FeishuWiringController<AdmittedMessage>;
  private readonly messenger: FeishuMessenger;
  private readonly reactions?: FeishuReactionStateMachine;
  private readonly personal?: PersonalSendGate;
  private readonly directory: FeishuMentionDirectory;
  private readonly optionCards = new FeishuOptionCardLock();
  private source?: LarkCliEventSource;

  constructor(private readonly options: FeishuBridgeOptions) {
    this.directory = new FeishuMentionDirectory(options.mentionsPath);
    this.messenger = options.messenger ?? new LarkCliMessenger({ profile: options.profile });
    this.anchors = new FeishuAnchorStore(options.statePath);
    this.history = new FeishuHistory(this.messenger, this.anchors, options.onError);
    if (options.wiring) {
      this.wiringCtrl = new FeishuWiringController<AdmittedMessage>({
        wiring: options.wiring,
        messenger: this.messenger,
        defaultRequireMention: options.requireMention ?? true,
        locale: options.locale,
        evictChatSessions: (chatId, opts) => this.evictChatSessions(chatId, opts),
        replayMessage: (msg) => this.trackBackground(this.dispatch(msg)).then(() => {}),
        onError: options.onError,
      });
    }
    if (options.reactions !== false && this.messenger.addReaction && this.messenger.removeReaction) {
      this.reactions = new FeishuReactionStateMachine({
        transport: {
          addReaction: (messageId, emojiType) => this.messenger.addReaction!(messageId, emojiType),
          removeReaction: (messageId, reactionId) => this.messenger.removeReaction!(messageId, reactionId),
        },
        onError: options.onError,
      });
    }
    this.personal = options.personalGate ?? (options.personalTransport ? new PersonalSendGate({
      messenger: this.messenger, personalTransport: options.personalTransport, accountId: options.personalAccountId,
      ownerIds: options.personalOwnerIds ?? options.wiring?.ownerIds, botIds: options.personalBotIds,
      ledger: options.personalLedger, locale: options.locale, timeoutMs: options.personalTimeoutMs, onError: options.onError,
      isAutoReplyGroup: id => (this.wiringCtrl?.getBinding(id)?.requireMention ?? this.options.requireMention ?? true) === false,
      isAnchoredBotThread: id => this.anchors.isAnchoredThread(id),
    }) : undefined);
  }

  private recordBotMessage(s: Conversation, messageId?: string) {
    if (!messageId) return; this.anchors.recordBotMessage(s.id, messageId); addBounded(s.deliveredMessageIds, messageId);
  }

  private rememberUnread(msg: FeishuMessage) {
    if (msg.chatType !== "group") return;
    const previous = this.unread.get(msg.chatId);
    const next = {
      count: Math.min(100, (previous?.count ?? 0) + 1),
      after_ms: previous?.after_ms ?? Date.now(),
      ...(msg.messageId ? { last_message_id: msg.messageId } : previous?.last_message_id ? { last_message_id: previous.last_message_id } : {}),
      mentions_others: Boolean(previous?.mentions_others || (msg.mentions?.length ?? 0) > 0),
    };
    if (!this.unread.has(msg.chatId) && this.unread.size >= 256) {
      const oldest = this.unread.keys().next().value;
      if (oldest) this.unread.delete(oldest);
    }
    this.unread.set(msg.chatId, next);
  }

  private consumeUnread(chatId: string, isGroup: boolean): FeishuUnreadNotice | undefined {
    if (!isGroup) return;
    const pending = this.unread.get(chatId);
    if (!pending || pending.count < 1) return;
    this.unread.delete(chatId);
    return {
      ...pending,
      command: `${"read_unseen_scope_messages"} --chat ${chatId}`,
    };
  }

  private evictChatSessions(chatId: string, opts?: { abortBusy?: boolean }) {
    this.chatModels.delete(chatId);
    for (const [id, session] of this.sessions.entries()) {
      if (session.chatId !== chatId) continue;
      if (!session.busy && session.queue.length === 0) {
        this.sessions.delete(id);
      } else {
        session.stale = true;
        if (opts?.abortBusy) this.stopTurn(session);
      }
    }
  }

  // Card callbacks acknowledge immediately, but the host must retain this bridge
  // until the resulting turns and their final card writes have settled.
  private trackBackground<T>(task: Promise<T>): Promise<T> {
    this.background.add(task);
    return task.finally(() => this.background.delete(task));
  }

  async waitForBackgroundTasks(): Promise<void> {
    while (this.background.size) await Promise.allSettled([...this.background]);
  }

  attachEventSource(source: LarkCliEventSource) {
    this.source?.stop();
    source.start({
      handleMessage: msg => this.trackBackground(this.dispatch(msg)),
      handleCardCallback: payload => this.trackBackground(this.handleCardCallback(payload)),
    }, this.inbox);
    this.source = source;
  }
  stop() { this.source?.stop(); }
  private closing = false;
  async shutdown() {
    this.closing = true;
    this.stop();
    for (const session of this.sessions.values()) this.stopTurn(session);
    await this.waitForBackgroundTasks();
    await this.personal?.drain();
  }
  async sendAsMe(input: PersonalDraftRequest) {
    if (!this.personal) throw new Error("Personal send transport is not configured");
    return this.personal.sendAsMe(input);
  }
  isPersonalTargetAllowlisted(id: string) { return this.personal?.isPersonalTargetAllowlisted(id) ?? false; }
  revokePersonalTargetAllowlist(id: string) { return this.personal?.revokePersonalTargetAllowlist(id) ?? false; }
  listPersonalTargetAllowlist() { return this.personal?.listPersonalTargetAllowlist() ?? []; }

  private conversation(msg: FeishuMessage, resolvedSessionId?: string, binding?: ChatBinding) {
    const scopeKey =
      this.options.replyInThread && msg.chatType !== "p2p"
        ? (msg.threadId ?? msg.rootId ?? msg.messageId ?? null)
        : (msg.threadId ?? null);
    const id = resolvedSessionId ?? ("im_" + createHash("sha256").update(JSON.stringify([msg.chatId, scopeKey])).digest("hex"));
    let s = this.sessions.get(id);
    if (s?.stale && !s.busy && s.queue.length === 0) {
      this.sessions.delete(id);
      s = undefined;
    }
    if (!s) {
      // The group gate may have yielded before a concurrent model selection.
      if (binding) binding = this.wiringCtrl?.getBinding(msg.chatId) ?? binding;
      const ctx: FeishuSessionContext = {
        ...(msg.chatType === "group" && this.messenger.listScopeMessages ? {
          readUnseenScopeMessages: async (signal?: AbortSignal, maxChars?: number) => {
            if (!s?.active?.executing || this.sessions.get(id) !== s) throw new Error("No active Feishu turn");
            return this.history.read({ chatId: s.chatId, threadId: s.active.threadId }, s.deliveredMessageIds, signal, maxChars);
          },
        } : {}),
        ...(this.personal ? { draftPersonalSend: async (payload, signal) => {
          const act = s?.active;
          if (!act?.senderId) return { status: "failed" as const, error: "No active verified owner turn", errorCode: "owner_missing" };
          const out = await this.personal!.draft({ ...payload, sessionId: id, turnKey: s?.anchor ?? act.threadId ?? id, ownerActorId: act.senderId, chatId: msg.chatId, threadId: act.threadId, replyToMessageId: s?.anchor, signal });
          return { status: out.status, draftId: out.draftId, reused: out.reused, cardMessageId: out.cardMessageId, targetId: out.targetId, targetLabel: out.targetLabel, redacted: out.redacted, error: out.error, errorCode: out.errorCode };
        } } : {}),
        chatId: msg.chatId,
        ...(msg.threadId ? { threadId: msg.threadId } : {}),
        ...(msg.rootId ? { rootId: msg.rootId } : {}),
        ...(msg.senderId ? { senderId: msg.senderId } : {}),
        ...(binding ? { binding } : {}),
      };
      s = {
        id,
        chatId: msg.chatId,
        chatType: msg.chatType,
        threadId: msg.threadId,
        host: this.options.createSession(id, ctx),
        ...(binding?.model ? { model: binding.model } : {}),
        offered: new Set(),
        deliveredMessageIds: new Set(),
        imageDeliveries: new Map(),
        queue: [],
        busy: false,
      };
      this.sessions.set(id, s);
    }
    if (!s.threadId && msg.threadId) s.threadId = msg.threadId;
    if (msg.messageId) s.anchor = msg.messageId;
    this.anchors.bind(s.id, msg, this.options.replyInThread);
    return s;
  }

  private send(s: Conversation, card: FeishuCard, anchor = s.anchor, threadId = s.threadId) {
    if (threadId || (this.options.replyInThread && anchor)) {
      if (!anchor) throw new Error("A thread message needs a messageId for reply_in_thread");
      return this.messenger.replyCard(anchor, card, { replyInThread: true });
    }
    return this.messenger.sendCard(s.chatId, card);
  }

  private stopTurn(s: Conversation) {
    this.personal?.cancelSession(s.id);
    for (const q of s.queue.splice(0)) { this.reactions?.withdraw(q.reactionMessageId); q.resolve(); }
    if (s.active) s.active.stop = true; if (s.active?.executing) s.host.abort(); this.options.gate.cancelSession(s.id);
  }

  private supportsCot() { const { createCot, appendCot, completeCot } = this.messenger; return this.options.nativeCot !== false && Boolean(createCot && appendCot && completeCot); }

  private chatFlag(s: Conversation, key: "nativeCot" | "showModel", disabled: Set<string>) {
    return s.chatType !== "p2p" && this.wiringCtrl ? this.wiringCtrl.getBinding(s.chatId)?.[key] !== false : !disabled.has(s.chatId);
  }
  private setChatFlag(s: Conversation, key: "nativeCot" | "showModel", value: boolean, disabled: Set<string>) {
    const wiring = s.chatType === "p2p" ? undefined : this.options.wiring;
    if (!wiring) { if (value) disabled.delete(s.chatId); else disabled.add(s.chatId); return; }
    const binding = wiring.store.get(s.chatId); if (!binding?.wired) throw new Error("Chat is not wired");
    const saved = wiring.store.set({ ...binding, [key]: value, updatedAt: new Date().toISOString() }); wiring.onBindingChange?.(saved);
  }
  private cotEnabled(s: Conversation) { return this.supportsCot() && this.chatFlag(s, "nativeCot", this.cotDisabledChats); }
  private showModelEnabled(s: Conversation) { return this.options.showModel !== false && this.chatFlag(s, "showModel", this.modelDisplayDisabledChats); }
  private async handleToggle(s: Conversation, cmd: string, argText: string, anchor: string | undefined, threadId: string | undefined, key: "nativeCot" | "showModel", disabled: Set<string>, enabled: boolean, title: string, status: (on: boolean) => string, unavailable: string) {
    const arg = argText.trim().toLowerCase();
    if (enabled && (arg === "on" || arg === "off")) this.setChatFlag(s, key, arg === "on", disabled);
    const body = enabled ? status(this.chatFlag(s, key, disabled)) : unavailable;
    await this.send(s, renderFeishuNoticeCard(body, { title, color: "blue" }), anchor, threadId);
    return { status: "command" as const, sessionId: s.id, command: cmd };
  }

  private selectModel(s: Conversation, model: string) {
    if (!s.host.setRequestedModel) throw new Error("Session host does not support model selection");
    if (s.stale || this.sessions.get(s.id) !== s) throw new Error("Session is no longer current");
    const wiring = s.chatType === "p2p" ? undefined : this.options.wiring;
    if (wiring) {
      const binding = wiring.store.get(s.chatId);
      if (!binding?.wired) throw new Error("Chat is not wired");
      // Existing hosts adopt the saved selection at the next turn boundary.
      const saved = wiring.store.set({ ...binding, model, updatedAt: new Date().toISOString() });
      wiring.onBindingChange?.(saved);
    } else {
      if (!s.busy) this.applyModel(s, model);
      this.chatModels.set(s.chatId, model);
    }
  }

  private selectedModel(s: Conversation) { return s.chatType !== "p2p" && this.wiringCtrl ? this.wiringCtrl.getBinding(s.chatId)?.model ?? s.model : this.chatModels.get(s.chatId) ?? s.model; }
  private applyModel(s: Conversation, model: string) { if (!s.host.setRequestedModel) throw new Error("Session host does not support model selection"); s.host.setRequestedModel(model); s.model = model; }

  private async handleModelCommand(s: Conversation, rawArg: string, anchor?: string) {
    const query = rawArg.trim();
    const current = this.selectedModel(s) ?? this.options.defaultModel;
    if (!this.options.listModels) {
      if (!query) {
        await this.send(s, renderFeishuNoticeCard(`Current model: \`${current ?? "(auto)"}\`\nUse \`/model <model-id>\` to switch.`, { title: "Model", color: "blue" }), anchor);
        return;
      }
      this.selectModel(s, query);
      return;
    }
    const all = await this.options.listModels(s.id);
    if (!query) {
      await this.send(s, renderFeishuModelListCard({ current, models: all, total: all.length, sessionId: s.id }), anchor);
      return;
    }
    const lower = query.toLowerCase();
    const exact = all.find(m => m.toLowerCase() === lower);
    if (exact) {
      this.selectModel(s, exact);
      await this.send(s, renderFeishuNoticeCard(`Switched model to \`${exact}\` for this chat.`, { title: "Model updated", color: "green" }), anchor);
      return;
    }
    const matches = all.filter(m => m.toLowerCase().includes(lower));
    if (matches.length === 1) {
      this.selectModel(s, matches[0]!);
      await this.send(s, renderFeishuNoticeCard(`Switched model to \`${matches[0]!}\` for this chat.`, { title: "Model updated", color: "green" }), anchor);
      return;
    }
    if (matches.length > 1) {
      await this.send(s, renderFeishuModelListCard({ current, filter: query, models: matches, total: all.length, sessionId: s.id }), anchor);
      return;
    }
    await this.send(s, renderFeishuNoticeCard(`No models matching \`${query}\` (${all.length} available). Send \`/model\` to view all.`, { title: "Model not found", color: "orange" }), anchor);
  }

  async handleMessage(msg: FeishuMessage): Promise<FeishuInboundOutcome> {
    const result = this.inbox.admit(msg);
    return result.status === "ignored" ? result : this.dispatch(result.message);
  }

  private async dispatch(msg: AdmittedMessage): Promise<FeishuInboundOutcome> {
    if (this.personal?.isOwnPersonalEcho(msg.messageId)) return { status: "ignored", reason: "own_personal_echo" };
    let rawText = msg.text.trim();
    // Only the current human text or post body can carry a slash command.
    // Missing sender metadata, titles, cards, history and quoted text confer no authority.
    let commandText = msg.senderType !== "user" ? ""
      : msg.messageType === "post" ? msg.commandText?.trim() ?? ""
      : !msg.messageType || msg.messageType === "text" ? rawText : "";
    const isDm = msg.chatType === "p2p";
    let binding: ChatBinding | undefined;

    if (this.wiringCtrl && !isDm) {
      const gated = await this.wiringCtrl.gateGroupMessage(msg, commandText);
      if (gated.handled) return { status: "wiring_handled" };
      binding = gated.binding;
    }

    this.directory.observeMentions(msg.chatId, msg.mentions);
    const resolvedSessionId = this.anchors.resolveSessionId(msg);
    const anchored = Boolean(resolvedSessionId);
    const mentionedSelf = msg.mentioned === true;
    if (!isDm && !mentionedSelf) {
      const requireMention = binding ? binding.requireMention : (this.options.requireMention ?? true);
      if (requireMention && !anchored && (msg.chatType === "group" || msg.mentioned === false)) {
        this.rememberUnread(msg);
        return { status: "ignored", reason: "unmentioned_group" };
      }
      const received = msg.rawText ?? msg.text;
      if (isElsewhere(msg)) {
        // A compact event may render a literal @name and a real mention identically.
        // Only borrow positions from the same revision, never targets or commands.
        if (msg.leadingMentions || !msg.messageId || !this.messenger.getInboundSnapshot ||
            !msg.mentions?.length || !received.trimStart().startsWith("@") ||
            msg.mentions.some(m => m.key && received.includes(m.key))) {
          this.rememberUnread(msg);
          return { status: "ignored", reason: "addressed_elsewhere" };
        }
        const full = await this.messenger.getInboundSnapshot(msg.messageId).catch(error => {
          this.options.onError?.(error);
          return undefined;
        });
        const signature = (list: FeishuInboundMention[]) => JSON.stringify(list.map(m => [m.key, m.id, m.name]).sort());
        if (!full || full.messageId !== msg.messageId || full.chatId !== msg.chatId || full.senderId !== msg.senderId ||
            full.kind !== (msg.messageType ?? "text") || full.peerMessage?.text !== received ||
            signature(full.mentions) !== signature(msg.mentions) || full.leadingMentions.length ||
            !full.mentions.some(m => m.key && full.rawText.includes(m.key))) {
          this.rememberUnread(msg);
          return { status: "ignored", reason: "addressed_elsewhere" };
        }
        rawText = received.trim();
        commandText = "";
      }
    }

    const unread = this.consumeUnread(msg.chatId, !isDm);
    const s = this.conversation(msg, resolvedSessionId, binding);
    if (commandText === "/stop") {
      this.stopTurn(s);
      return { status: "command", sessionId: s.id, command: "/stop" };
    }
    if (startsWithToken(commandText, "/cot")) {
      const m = getIMMessages(this.options.locale);
      return this.handleToggle(s, "/cot", commandText.slice(4), msg.messageId, msg.threadId, "nativeCot", this.cotDisabledChats, this.supportsCot(), "CoT", m.cotStatus, m.cotUnavailable);
    }
    if (startsWithToken(commandText, "/model-display")) {
      const m = getIMMessages(this.options.locale);
      return this.handleToggle(s, "/model-display", commandText.slice(14), msg.messageId, msg.threadId, "showModel", this.modelDisplayDisabledChats, this.options.showModel !== false, "Model display", m.modelDisplayStatus, m.modelDisplayDisabled);
    }
    if (startsWithToken(commandText, "/model")) {
      await this.handleModelCommand(s, commandText.slice(6), msg.messageId);
      return { status: "command", sessionId: s.id, command: "/model" };
    }
    if (commandText === "/providers") {
      const list = await this.options.listProviders?.(s.id) ?? [];
      await this.send(s, renderFeishuProviderOptInCard(list, s.id), msg.messageId, msg.threadId);
      s.offered = new Set(list.map(c => c.id));
      return { status: "command", sessionId: s.id, command: "/providers" };
    }

    let effectiveText = rawText;
    if (!effectiveText && msg.messageType === "interactive" && msg.messageId && this.messenger.getMessage) {
      try {
        const full = await this.messenger.getMessage(msg.messageId);
        if (full?.isProgress) return { status: "ignored", reason: "progress_card" };
        if (full && full.text.trim()) {
          effectiveText = full.text.trim();
        }
      } catch (error) {
        this.options.onError?.(error);
      }
    }

    const context = new FeishuInputContext(this.messenger, this.anchors, this.options, this.history);
    const inbound = !msg.imageKeys?.length && (msg.messageType === "image" || msg.messageType === "post")
      ? await context.resolveInboundImages(msg, effectiveText)
      : { imageKeys: msg.imageKeys, text: effectiveText };
    const { imageKeys, text } = inbound;
    // Resolve the explicit quote before thread history can mark a post delivered as text only.
    const quoted = msg.parentId ? await context.fetchQuotedContext(s, msg) : undefined;
    const threadContext = this.options.historyMode !== "on-demand" && msg.threadId && this.messenger.listThreadMessages
      ? await context.fetchThreadContext(s, msg, quoted?.messageId)
      : undefined;
    if (msg.messageId && (effectiveText || imageKeys?.length)) {
      addBounded(s.deliveredMessageIds, msg.messageId);
      if (msg.messageType === "interactive") this.history.rememberCard(msg.messageId, msg.rawText || effectiveText);
    }

    const textPrompt = text || threadContext?.length || quoted ? feishuInput(msg, text, threadContext, quoted, unread) : "";
    const input = quoted?.images.length || imageKeys?.length
      ? await context.buildMultimodalInput({ ...msg, ...inbound }, textPrompt, s.imageDeliveries, quoted)
      : textPrompt;
    const hasImages = Array.isArray(input) && input.some(p => p.type === "input_image");
    if (!textPrompt && !hasImages) {
      if (msg.mentioned && msg.messageType !== "interactive") {
        await this.send(
          s,
          renderFeishuNoticeCard("I'm here — tell me what you need, or quote a message and @mention me.", { title: "Ready", color: "blue" }),
          msg.messageId,
          msg.threadId,
        );
        return { status: "ready_replied", sessionId: s.id };
      }
      return { status: "ignored", reason: "empty_message" };
    }
    const fallback = hasImages ? getIMMessages(this.options.locale).imageMessageTitle : quoted?.text || threadContext?.at(-1)?.text;
    const displayTitle = sanitizeDisplayTitle(text || fallback || "", 80, "Task");
    if (this.closing) return { status: "ignored", reason: "closing" };
    const steered = await this.enqueue(s, {
      input,
      displayTitle,
      textSummary: textPrompt || "[image]",
      messageId: msg.messageId,
      threadId: msg.threadId,
      reactionMessageId: msg.messageId,
      senderId: msg.senderId,
    });
    return { status: steered ? "steered" : "dispatched", sessionId: s.id };
  }

  private async enqueue(s: Conversation, turnMsg: TurnMessage): Promise<boolean> {
    if (this.closing) return false;
    const { input, messageId, reactionMessageId } = turnMsg;
    if (s.active?.executing && !s.active.stop && s.host.steer) {
      s.host.steer(input);
      this.reactions?.confirmed(reactionMessageId ?? messageId);
      return true;
    }
    if (s.active?.executing && !s.active.stop) {
      this.reactions?.blocked(reactionMessageId ?? messageId, s.active.phase);
    } else {
      this.reactions?.received(reactionMessageId ?? messageId);
    }
    await new Promise<void>((resolve, reject) => {
      s.queue.push({ ...turnMsg, messageId: messageId ?? s.anchor, resolve, reject });
      if (!s.busy) void this.drain(s);
    });
    return false;
  }

  private async drain(s: Conversation) {
    s.busy = true;
    try {
      while (s.queue.length) {
        const next = s.queue.shift()!;
        try { await this.turn(s, next); next.resolve(); }
        catch (error) { next.reject(error); }
      }
    } finally {
      s.busy = false;
      if (s.stale && s.queue.length === 0 && this.sessions.get(s.id) === s) {
        this.sessions.delete(s.id);
      }
    }
  }

  private async turn(s: Conversation, { input, displayTitle, messageId: anchor, threadId, reactionMessageId, senderId }: TurnMessage) {
    // Resolve at the turn boundary so queued work follows the latest chat selection.
    const model = this.selectedModel(s);
    const tracker = new TurnSnapshotTracker(s.id, displayTitle);
    if (model) tracker.setModel(model);
    const active: NonNullable<Conversation["active"]> = {
      senderId,
      threadId,
      stop: false,
      executing: false,
      phase: "inference",
      activeTools: new Set(),
      unkeyedTools: 0,
    };
    s.active = active;
    const { messenger } = this;
    const { gate } = this.options;
    let approvalCardId: string | undefined;
    let writes = Promise.resolve();
    let unsubscribe: (() => void) | undefined, unsubscribeGate: (() => void) | undefined;
    let reactionSettled = false, terminalDelivered = false;
    const canCot = this.cotEnabled(s);
    let cot: FeishuNativeCotSession | undefined;
    const refreshApproval = () => {
      const write = writes.then(async () => {
        const pending = gate.listPending(s.id)[0];
        if (pending) {
          const card = renderFeishuApprovalCard(pending);
          if (approvalCardId) await messenger.patchCard(approvalCardId, card);
          else {
            approvalCardId = await this.send(s, card, anchor, threadId);
            this.recordBotMessage(s, approvalCardId);
          }
        } else if (approvalCardId) {
          await messenger.patchCard(approvalCardId, renderFeishuNoticeCard("This request is closed.", { title: "Command approval" }));
          approvalCardId = undefined;
        }
      });
      writes = write.catch(error => this.options.onError?.(error));
      return write;
    };
    try {
      if (canCot) {
        const useThreadOrigin = Boolean(threadId || s.threadId || this.options.replyInThread);
        cot = new FeishuNativeCotSession({
          transport: {
            createCot: (chatId, opts) => messenger.createCot!(chatId, opts),
            appendCot: (cotId, messageId, events) => messenger.appendCot!(cotId, messageId, events),
            completeCot: (cotId, messageId, reason) => messenger.completeCot!(cotId, messageId, reason),
          },
          chatId: s.chatId,
          threadId: threadId ?? s.threadId ?? anchor ?? s.id,
          runId: `run-${Date.now()}`,
          originMessageId: useThreadOrigin ? anchor : undefined,
          replyInThread: useThreadOrigin && Boolean(anchor),
          onStarted: handle => this.recordBotMessage(s, handle.messageId),
          onError: this.options.onError,
        });
      }
      active.refresh = () => { void refreshApproval(); };
      const adapter = createIMAdapterModule({ tracker, onIMEvent: () => {} });
      unsubscribe = s.host.subscribe(ev => {
        let phaseChanged = false;
        if (ev.type === "tool_start") {
          if (ev.callId) active.activeTools.add(ev.callId);
          else active.unkeyedTools += 1;
          if (active.phase !== "tool") {
            active.phase = "tool";
            phaseChanged = true;
          }
        } else if (ev.type === "tool_end") {
          if (ev.callId) active.activeTools.delete(ev.callId);
          else active.unkeyedTools = Math.max(0, active.unkeyedTools - 1);
          if (active.activeTools.size === 0 && active.unkeyedTools === 0 && active.phase !== "inference") {
            active.phase = "inference";
            phaseChanged = true;
          }
        } else if (ev.type === "turn_start") {
          active.activeTools.clear();
          active.unkeyedTools = 0;
          active.phase = "inference";
          phaseChanged = true;
        }
        // Only reflect blocking phase (OneSecond / OnIt) on queued follow-up messages
        // that have their own messageId; never flicker the active message already confirmed with OK.
        if (phaseChanged) {
          for (const queued of s.queue) {
            this.reactions?.blocked(queued.reactionMessageId, active.phase);
          }
        }
        cot?.onKernelEvent(ev);
        void adapter.onEvent?.(ev);
      });
      unsubscribeGate = gate.subscribe(a => { if (a.sessionId === s.id) return refreshApproval(); });
      let answer = "Stopped";
      let outcome: "done" | "aborted" | "failed" = "aborted";
      let suppressReply = false;
      try {
        if (!active.stop) {
          if (model && model !== s.model) this.applyModel(s, model);
          active.executing = true;
          this.reactions?.confirmed(reactionMessageId);
          reactionSettled = true;
          const run = () => s.host.run(input);
          const result = await (this.options.withTurnContext
            ? this.options.withTurnContext({ chatId: s.chatId, messageId: anchor }, run)
            : run());
          active.stop ||= result.stopReason === "cancelled";
          suppressReply = !active.stop && result.stopReason === "completed" && isFeishuNoReply(result.text);
          answer = result.text || (active.stop ? "Stopped" : result.stopReason);
          outcome = active.stop ? "aborted" : result.stopReason === "max_turns" ? "failed" : "done";
          tracker.finish(outcome, answer);
        } else {
          outcome = "aborted";
          tracker.finish("aborted", answer);
        }
      } catch (error) {
        answer = error instanceof Error ? error.message : String(error);
        outcome = active.stop ? "aborted" : "failed";
        tracker.finish(outcome, answer);
      }
      active.executing = false;
      delete active.refresh;
      unsubscribe?.();
      unsubscribe = undefined;
      gate.cancelSession(s.id);
      await writes;
      if (approvalCardId) {
        refreshApproval();
        await writes;
      }
      if (!reactionSettled) {
        this.reactions?.withdraw(reactionMessageId);
        reactionSettled = true;
      }
      const reportTerminalError = (error: unknown) => {
        try { this.options.onError?.(error); } catch { /* reporting must not block terminal recovery */ }
      };
      const sendTerminalFallback = async (deliveryError: unknown) => {
        if (terminalDelivered) return;
        const fallbackId = await deliverTerminalFallback({
          messenger, chatId: s.chatId, anchor, threadId, replyInThread: this.options.replyInThread,
          snapshot: tracker.snapshot, outcome, answer, error: deliveryError, showModel: this.showModelEnabled(s),
          sendCard: card => this.send(s, card, anchor, threadId), onError: reportTerminalError,
        });
        terminalDelivered = true;
        this.recordBotMessage(s, fallbackId);
      };
      try {
        await cot?.finish(outcome);
      } catch (error) {
        reportTerminalError(error);
      }
      try {
        await this.reactions?.flush();
        if (suppressReply) {
          terminalDelivered = true;
          return;
        }
        const mentions = await this.directory.forCard(s.chatId, this.options);
        const card = renderFeishuFinalCard(tracker.snapshot, answer, { mentions, showModel: this.showModelEnabled(s) });
        const outId = await this.send(s, card, anchor, threadId);
        terminalDelivered = true;
        this.recordBotMessage(s, outId);
        this.optionCards.record(outId, s.id, card);
        await this.reactions?.flush();
      } catch (error) {
        reportTerminalError(error);
        try {
          await sendTerminalFallback(error);
        } catch (fallbackError) {
          reportTerminalError(fallbackError);
          throw fallbackError;
        }
        // Keep the original delivery error observable after recovery. The queue
        // can continue draining independently, but callers still need the
        // failure that caused this turn to degrade to a fallback card.
        throw error;
      }
    } finally {
      unsubscribe?.();
      unsubscribeGate?.();
      gate.cancelSession(s.id);
      if (!reactionSettled) {
        this.reactions?.withdraw(reactionMessageId);
        await this.reactions?.flush();
      }
      delete s.active;
    }
  }
  async handleCardCallback(payload: unknown) {
    const action = parseFeishuCardCallback(payload);
    const toast = (type: "info" | "error", content: string) => ({ toast: { type, content } });
    if (!action) return toast("error", "Invalid action");
    try {
      const m = getIMMessages(this.options.locale);
      if ("draftId" in action) return await this.personal?.handleAction(action) ? toast("info", m.personalSendToastDecision) : toast("error", m.personalSendToastExpired);
      if ("chatId" in action) {
        if (!this.wiringCtrl) return toast("error", "Wiring unavailable");
        return await this.wiringCtrl.handleCardAction(action);
      }
      const s = action.sessionId ? this.sessions.get(action.sessionId) : undefined;
      const chat = (payload as { chat_id?: unknown })?.chat_id;
      if (s && chat !== undefined && chat !== s.chatId) return toast("error", "Wrong chat");
      if (s && this.wiringCtrl && s.chatType !== "p2p") {
        const binding = this.wiringCtrl.getBinding(s.chatId);
        const ownerChat = !binding && this.options.wiring?.allowOwnerChats && this.wiringCtrl.isOwner(action.actorId);
        if (!binding?.wired && !ownerChat) return toast("error", "Chat is not wired");
        if (binding && !this.wiringCtrl.isAuthorized(binding, action.actorId)) return toast("error", "Not authorized in this chat");
      }
      if (action.kind === "import_provider") {
        if (!this.options.onImportProvider || (action.sessionId && !s?.offered.delete(action.providerId))) return toast("error", "Provider unavailable");
        try { await this.options.onImportProvider(action); }
        catch (error) { s?.offered.add(action.providerId); throw error; }
        return toast("info", "Provider enabled");
      }
      if (!s || ((this.closing || s.stale) && action.kind === "reply_option") || (s.stale && action.kind === "pick_model")) {
        return toast("error", "Session unavailable");
      }
      switch (action.kind) {
        case "stop": this.stopTurn(s); break;
        case "pick_model":
          this.selectModel(s, action.model);
          void this.trackBackground(this.send(s, renderFeishuNoticeCard(`Switched model to \`${action.model}\` for this chat.`, { title: "Model updated", color: "green" }))).catch(e => this.options.onError?.(e));
          return toast("info", `Model: ${action.model}`);
        case "approve": case "deny": {
          const pending = this.options.gate.listPending(s.id).find(a => a.requestId === action.requestId);
          const owner = pending?.ownerActorId ?? s.active?.senderId;
          if (owner !== undefined && action.actorId !== owner) return toast("error", "Approval requires its owner");
          if (!this.options.gate.resolve(action.requestId, action.kind === "approve", action)) return toast("error", "Approval expired");
          s.active?.refresh?.();
          break;
        }
        case "reply_option": return await this.optionCards.handle(action, {
          messenger: this.messenger, locale: this.options.locale, onError: this.options.onError,
          track: task => this.trackBackground(task),
          enqueue: () => {
            const optText = action.value ?? action.label;
            return this.enqueue(s, { input: feishuInput({ chatId: s.chatId, text: optText, senderType: "user" }, optText), displayTitle: sanitizeDisplayTitle(optText, 80, "Task"), textSummary: optText, senderId: action.actorId });
          },
        });
      }
      return toast("info", "Action received");
    } catch (error) { this.options.onError?.(error); return toast("error", "Action failed"); }
  }
}
