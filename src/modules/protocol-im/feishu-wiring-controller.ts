import { startsWithToken } from "./feishu-tokens.js";
import { redact } from "./redact.js";
import os from "node:os";
import path from "node:path";
import type { ReasoningEffort } from "../../core/types.js";
import type { IMCallbackAction } from "./primitives.js";
import { localizedWiringCard, renderFeishuNoticeCard, renderFeishuWiringCard, type FeishuCard } from "./feishu-cards.js";
import type { FeishuMessenger } from "./feishu-openapi.js";
import {
  ChatBindingStore,
  WIRING_DEFAULT_MODEL_VALUE,
  isReasoningEffort,
  listAvailableProfiles,
  normalizeSandboxMode,
  parseWiringCommandArgs,
  type ChatBinding,
  type ChatSandboxMode,
} from "./feishu-wiring.js";
import { getIMMessages, type IMLocale } from "./i18n.js";

export interface FeishuWiringOptions {
  store: ChatBindingStore;
  /** Open IDs of owners authorized to wire, configure, or unwire groups. */
  ownerIds: string[];
  /** Allow owners to use unconfigured groups without granting access to other members. */
  allowOwnerChats?: boolean;
  /** Default workdir prefilled on the wiring card (defaults to process.cwd()). */
  defaultCwd?: string;
  /** Default sandbox mode prefilled on the wiring card (defaults to "best-effort"). */
  defaultSandboxMode?: ChatSandboxMode;
  /** Optional suggested workspace paths shown as hints on the wiring card. */
  workspacePresets?: string[];
  /** Optional profiles directory for listing profile options on the wiring card. */
  profilesDir?: string;
  /** Optional callback fired whenever a chat binding is created, updated, or unwired. */
  onBindingChange?(binding: ChatBinding): void;
}

export type WireCallbackAction = Extract<
  IMCallbackAction,
  { kind: "wire_submit" | "wire_save" | "wire_unwire" | "wire_dismiss" }
>;

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.resolve(path.join(os.homedir(), trimmed.slice(2)));
  return path.resolve(trimmed);
}

function parseFormCollaborators(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return [];
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).map((v) => v.trim());
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).map((v) => v.trim());
        }
      } catch {
        /* fall through to comma split */
      }
    }
    return trimmed.split(/[,\s]+/).map((v) => v.trim()).filter(Boolean);
  }
  return undefined;
}

export interface WiringControllerDeps<TMessage extends { chatId: string; messageId?: string; senderId?: string; mentioned?: boolean }> {
  wiring: FeishuWiringOptions;
  messenger: FeishuMessenger;
  defaultRequireMention: boolean;
  defaultModel?: string;
  defaultReasoningEffort?: ReasoningEffort;
  listModels?(chatId: string): string[] | Promise<string[]>;
  locale?: IMLocale | string;
  evictChatSessions(chatId: string, opts?: { abortBusy?: boolean }): void;
  replayMessage(msg: TMessage): Promise<void>;
  onError?(error: unknown): void;
}

export class FeishuWiringController<
  TMessage extends { chatId: string; messageId?: string; senderId?: string; mentioned?: boolean },
> {
  private readonly pending = new Map<string, { originMessage?: TMessage; cardMessageId?: string }>();

  constructor(private readonly deps: WiringControllerDeps<TMessage>) {}

  isOwner(actorId?: string): boolean {
    const owners = this.deps.wiring.ownerIds;
    if (!owners.length || !actorId) return false;
    return owners.includes(actorId);
  }

  isAuthorized(binding: ChatBinding, senderId?: string): boolean {
    if (this.isOwner(senderId)) return true;
    if (binding.collaborators.length === 0) return true;
    return Boolean(senderId && binding.collaborators.includes(senderId));
  }

  getBinding(chatId: string): ChatBinding | undefined {
    return this.deps.wiring.store.get(chatId);
  }

  private async sendCard(chatId: string, openId: string, card: FeishuCard): Promise<string> {
    if (this.deps.messenger.sendEphemeralCard) {
      return this.deps.messenger.sendEphemeralCard(chatId, openId, card);
    }
    throw new Error("Private wiring cards require Feishu ephemeral messaging");
  }

  private async dismissCard(messageId?: string): Promise<void> {
    if (!messageId || !this.deps.messenger.deleteEphemeralCard) return;
    try {
      await this.deps.messenger.deleteEphemeralCard(messageId);
    } catch (error) {
      this.deps.onError?.(error);
    }
  }

  private async offerCard(chatId: string, openId: string, mode: "offer" | "settings", originMessage?: TMessage): Promise<void> {
    const { wiring, defaultRequireMention, locale } = this.deps;
    const existing = wiring.store.get(chatId);
    const binding = {
      cwd: existing?.cwd ?? wiring.defaultCwd ?? process.cwd(),
      model: existing?.model,
      reasoningEffort: existing?.reasoningEffort,
      profile: existing?.profile,
      requireMention: existing?.requireMention ?? defaultRequireMention,
      collaborators: existing?.collaborators ?? [],
      sandboxMode: existing?.sandboxMode ?? wiring.defaultSandboxMode ?? "best-effort",
      memoEnabled: existing?.memoEnabled ?? false,
    };
    const profiles = listAvailableProfiles({ profilesDir: wiring.profilesDir });
    let models: string[] | undefined;
    if (this.deps.listModels) {
      try {
        models = await this.deps.listModels(chatId);
      } catch (error) {
        this.deps.onError?.(error);
      }
    }
    const prev = this.pending.get(chatId);
    if (prev?.cardMessageId) {
      await this.dismissCard(prev.cardMessageId);
    }
    const effectiveOrigin = originMessage ?? (mode === "offer" ? prev?.originMessage : undefined);
    const card = renderFeishuWiringCard({
      chatId,
      mode,
      binding,
      profiles,
      models,
      defaultModel: this.deps.defaultModel,
      defaultReasoningEffort: this.deps.defaultReasoningEffort,
      workspacePresets: wiring.workspacePresets,
      originMessageId: effectiveOrigin?.messageId,
      hasPendingMessage: Boolean(effectiveOrigin),
      locale,
    });
    const cardMessageId = await this.sendCard(chatId, openId, card);
    this.pending.set(chatId, { originMessage: effectiveOrigin, cardMessageId });
  }

  /**
   * Handle `/wire`/`/line` commands and enforce per-group admission for non-DM messages.
   * Returns `{ handled: true }` if the message was consumed or rejected, or `{ handled: false, binding }` to proceed.
   */
  async gateGroupMessage(msg: TMessage, rawText: string): Promise<{ handled: true } | { handled: false; binding: ChatBinding }> {
    const { wiring, defaultRequireMention, locale } = this.deps;
    const command = ["/wire", "/line"].find(name => startsWithToken(rawText, name));
    if (command) {
      if (!this.isOwner(msg.senderId)) return { handled: true };
      const rawArgs = rawText.slice(command.length).trim();
      const parsed = parseWiringCommandArgs(rawArgs);
      if (parsed.unwire) {
        const unwired = wiring.store.unwire(msg.chatId);
        this.deps.evictChatSessions(msg.chatId, { abortBusy: true });
        const prev = this.pending.get(msg.chatId);
        this.pending.delete(msg.chatId);
        await this.dismissCard(prev?.cardMessageId);
        if (unwired) wiring.onBindingChange?.(unwired);
        await this.sendCard(
          msg.chatId,
          msg.senderId!,
          localizedWiringCard(locale, t => renderFeishuNoticeCard(t.wiringUnwiredNoticeBody(msg.chatId), { title: t.wiringUnwiredNoticeTitle, color: "grey" })),
        );
        return { handled: true };
      }
      if (parsed.errors?.length) {
        await this.sendCard(
          msg.chatId,
          msg.senderId!,
          localizedWiringCard(locale, t => renderFeishuNoticeCard(
            parsed.errors!.join("\n"),
            { title: t.wiringInvalidArgsTitle, color: "orange" },
          )),
        );
        return { handled: true };
      }
      const hasInlineUpdates =
        parsed.cwd !== undefined ||
        parsed.profile !== undefined ||
        parsed.requireMention !== undefined ||
        parsed.sandboxMode !== undefined ||
        parsed.memoEnabled !== undefined ||
        parsed.model !== undefined ||
        parsed.reasoningEffort !== undefined;
      if (hasInlineUpdates) {
        const existing = wiring.store.get(msg.chatId);
        const next = wiring.store.set({
          chatId: msg.chatId,
          wired: true,
          cwd: expandHome(parsed.cwd ?? existing?.cwd ?? wiring.defaultCwd ?? process.cwd()),
          profile:
            parsed.profile !== undefined
              ? parsed.profile === "default" ? undefined : parsed.profile
              : existing?.profile,
          requireMention: parsed.requireMention ?? existing?.requireMention ?? defaultRequireMention,
          collaborators: existing?.collaborators ?? [],
          sandboxMode: parsed.sandboxMode ?? existing?.sandboxMode ?? wiring.defaultSandboxMode ?? "best-effort",
          allowNetwork: existing?.allowNetwork,
          memoEnabled: parsed.memoEnabled ?? existing?.memoEnabled ?? false,
          nativeCot: existing?.nativeCot,
          model: parsed.model === null ? undefined : (parsed.model ?? existing?.model),
          reasoningEffort: parsed.reasoningEffort === null ? undefined : (parsed.reasoningEffort ?? existing?.reasoningEffort),
        });
        this.deps.evictChatSessions(msg.chatId);
        const prev = this.pending.get(msg.chatId);
        this.pending.delete(msg.chatId);
        await this.dismissCard(prev?.cardMessageId);
        wiring.onBindingChange?.(next);
        await this.sendCard(
          msg.chatId,
          msg.senderId!,
          localizedWiringCard(locale, t => renderFeishuNoticeCard(
            t.wiringUpdatedNoticeBody({
              chatId: msg.chatId,
              cwd: next.cwd,
              profile: next.profile ?? "default",
              model: next.model,
              reasoningEffort: next.reasoningEffort,
              sandboxMode: next.sandboxMode,
              requireMention: next.requireMention,
              memoEnabled: Boolean(next.memoEnabled),
            }),
            { title: t.wiringUpdatedNoticeTitle, color: "green" },
          )),
        );
        return { handled: true };
      }
      const existing = wiring.store.get(msg.chatId);
      await this.offerCard(msg.chatId, msg.senderId!, existing?.wired ? "settings" : "offer");
      return { handled: true };
    }

    const binding = wiring.store.get(msg.chatId);
    if (!binding && wiring.allowOwnerChats && this.isOwner(msg.senderId)) {
      return { handled: false, binding: {
        chatId: msg.chatId, wired: false, cwd: wiring.defaultCwd ?? process.cwd(), requireMention: true,
        collaborators: wiring.ownerIds, sandboxMode: "best-effort", updatedAt: "",
      } };
    }
    if (!binding?.wired) {
      if (msg.mentioned === true && this.isOwner(msg.senderId)) {
        await this.offerCard(msg.chatId, msg.senderId!, "offer", msg);
      }
      return { handled: true };
    }
    if (!this.isAuthorized(binding, msg.senderId)) {
      return { handled: true };
    }
    return { handled: false, binding };
  }

  async handleCardAction(action: WireCallbackAction): Promise<{ toast: { type: "info" | "error"; content: string } }> {
    const toast = (type: "info" | "error", content: string) => ({ toast: { type, content } });
    if (!this.isOwner(action.actorId)) return toast("error", "Only owner can manage chat wiring");
    const { wiring, defaultRequireMention, locale } = this.deps;
    const t = getIMMessages(locale);
    const pending = this.pending.get(action.chatId);
    const cardMsgId = action.cardMessageId ?? pending?.cardMessageId;

    if (action.kind === "wire_dismiss") {
      this.pending.delete(action.chatId);
      await this.dismissCard(cardMsgId);
      return toast("info", t.wiringToastClosed);
    }
    if (action.kind === "wire_unwire") {
      const unwired = wiring.store.unwire(action.chatId);
      this.deps.evictChatSessions(action.chatId, { abortBusy: true });
      this.pending.delete(action.chatId);
      if (unwired) wiring.onBindingChange?.(unwired);
      await this.dismissCard(cardMsgId);
      return toast("info", t.wiringToastUnwired);
    }

    const existing = wiring.store.get(action.chatId);
    if (action.publicSetup && existing) return toast("error", "Use /wire to review this group’s existing settings.");
    if (action.publicSetup && !action.form) return toast("error", "Missing setup form.");
    const form = action.form ?? {};
    const originalCwd = existing?.cwd ?? wiring.defaultCwd ?? process.cwd();
    const submittedCwd = typeof form.cwd === "string" ? form.cwd.trim() : "";
    // A displayed ~ may represent a mounted home different from os.homedir().
    const rawCwd = !submittedCwd || submittedCwd === redact(originalCwd) ? originalCwd : submittedCwd;
    const rawProfile = typeof form.profile === "string" ? form.profile.trim() : existing?.profile;
    const profile = rawProfile && rawProfile !== "default" ? rawProfile : undefined;
    const requireMention =
      form.require_mention !== undefined
        ? form.require_mention !== "false" && form.require_mention !== false
        : (existing?.requireMention ?? defaultRequireMention);
    const selectedHumans = parseFormCollaborators(form.collaborators);
    const existingBots = (existing?.collaborators ?? []).filter((id) => !id.startsWith("ou_"));
    const collaborators =
      selectedHumans !== undefined
        ? [...selectedHumans, ...existingBots]
        : (existing?.collaborators ?? []);
    const sandboxMode = normalizeSandboxMode(
      form.sandbox_mode,
      existing?.sandboxMode ?? wiring.defaultSandboxMode ?? "best-effort",
    );
    const memoEnabled =
      form.memo_enabled !== undefined
        ? form.memo_enabled === "true" || form.memo_enabled === true
        : Boolean(existing?.memoEnabled);

    let reasoningEffort: ReasoningEffort | undefined = existing?.reasoningEffort;
    if (form.reasoning_effort !== undefined) {
      if (typeof form.reasoning_effort !== "string") {
        return toast("error", t.wiringInvalidThinkingToast(String(form.reasoning_effort)));
      }
      const normalizedEffort = form.reasoning_effort.trim().toLowerCase();
      if (!normalizedEffort || normalizedEffort === "default") {
        reasoningEffort = undefined;
      } else if (isReasoningEffort(normalizedEffort)) {
        reasoningEffort = normalizedEffort;
      } else {
        return toast("error", t.wiringInvalidThinkingToast(normalizedEffort));
      }
    }
    let model: string | undefined = existing?.model;
    if (typeof form.model === "string") {
      const trimmedModel = form.model.trim();
      model = !trimmedModel || trimmedModel === WIRING_DEFAULT_MODEL_VALUE ? undefined : trimmedModel;
    }

    const saved = wiring.store.set({
      chatId: action.chatId,
      wired: true,
      cwd: expandHome(rawCwd),
      profile,
      requireMention,
      collaborators,
      sandboxMode,
      allowNetwork: existing?.allowNetwork,
      memoEnabled,
      nativeCot: existing?.nativeCot,
      model,
      reasoningEffort,
    });
    this.deps.evictChatSessions(action.chatId);
    this.pending.delete(action.chatId);
    wiring.onBindingChange?.(saved);
    await this.dismissCard(cardMsgId);
    if (
      action.kind === "wire_submit" &&
      pending?.originMessage &&
      (!action.originMessageId || pending.originMessage.messageId === action.originMessageId)
    ) {
      void this.deps.replayMessage(pending.originMessage).catch((e) => this.deps.onError?.(e));
    }
    return toast("info", action.kind === "wire_submit" ? t.wiringToastWired : t.wiringToastSaved);
  }
}
