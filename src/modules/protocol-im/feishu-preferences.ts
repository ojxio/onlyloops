import type { ReasoningEffort } from "../../core/types.js";
import type { Conversation } from "./feishu-conversation.js";
import { renderFeishuModelListCard, renderFeishuNoticeCard, renderFeishuThinkingCard, type FeishuCard } from "./feishu-cards.js";
import { REASONING_EFFORTS, isReasoningEffort } from "./feishu-wiring.js";
import type { FeishuWiringController, FeishuWiringOptions } from "./feishu-wiring-controller.js";
import { getIMMessages, type IMLocale } from "./i18n.js";

export interface FeishuPreferencesDeps {
  wiring?: FeishuWiringOptions;
  wiringCtrl?: FeishuWiringController<never>;
  defaultModel?: string;
  defaultReasoningEffort?: ReasoningEffort;
  locale?: IMLocale | string;
  listModels?(sessionId: string): string[] | Promise<string[]>;
  isCurrentSession(s: Conversation): boolean;
  send(s: Conversation, card: FeishuCard, anchor?: string): Promise<unknown>;
}

export class FeishuChatPreferences {
  private readonly chatModels = new Map<string, string>();
  private readonly chatReasoningEfforts = new Map<string, ReasoningEffort>();

  constructor(private readonly deps: FeishuPreferencesDeps) {}

  clearChat(chatId: string) {
    this.chatModels.delete(chatId);
    this.chatReasoningEfforts.delete(chatId);
  }

  initialReasoningEffort(chatId: string, bindingEffort?: ReasoningEffort): ReasoningEffort | undefined {
    return bindingEffort ?? this.chatReasoningEfforts.get(chatId) ?? this.deps.defaultReasoningEffort;
  }

  selectModel(s: Conversation, model: string) {
    if (!s.host.setRequestedModel) throw new Error("Session host does not support model selection");
    if (!this.deps.isCurrentSession(s)) throw new Error("Session is no longer current");
    const wiring = s.chatType === "p2p" ? undefined : this.deps.wiring;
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

  selectedModel(s: Conversation): string | undefined {
    if (s.chatType !== "p2p" && this.deps.wiringCtrl) {
      const binding = this.deps.wiringCtrl.getBinding(s.chatId);
      if (binding) return binding.model ?? this.deps.defaultModel ?? s.model;
    }
    return this.chatModels.get(s.chatId) ?? this.deps.defaultModel ?? s.model;
  }

  applyModel(s: Conversation, model: string) {
    if (!s.host.setRequestedModel) throw new Error("Session host does not support model selection");
    s.host.setRequestedModel(model);
    s.model = model;
  }

  selectReasoningEffort(s: Conversation, effort: ReasoningEffort | undefined) {
    if (!s.host.setReasoningEffort) throw new Error("Session host does not support thinking effort selection");
    if (!this.deps.isCurrentSession(s)) throw new Error("Session is no longer current");
    const wiring = s.chatType === "p2p" ? undefined : this.deps.wiring;
    if (wiring) {
      const binding = wiring.store.get(s.chatId);
      if (!binding?.wired) throw new Error("Chat is not wired");
      const saved = wiring.store.set({ ...binding, reasoningEffort: effort, updatedAt: new Date().toISOString() });
      wiring.onBindingChange?.(saved);
    } else {
      if (!s.busy) this.applyReasoningEffort(s, effort ?? this.deps.defaultReasoningEffort);
      if (effort === undefined) this.chatReasoningEfforts.delete(s.chatId);
      else this.chatReasoningEfforts.set(s.chatId, effort);
    }
  }

  explicitReasoningEffort(s: Conversation): ReasoningEffort | undefined {
    if (s.chatType !== "p2p" && this.deps.wiringCtrl) {
      const binding = this.deps.wiringCtrl.getBinding(s.chatId);
      if (binding) return binding.reasoningEffort;
    }
    return this.chatReasoningEfforts.get(s.chatId);
  }

  selectedReasoningEffort(s: Conversation): ReasoningEffort | undefined {
    return this.explicitReasoningEffort(s) ?? this.deps.defaultReasoningEffort;
  }

  applyReasoningEffort(s: Conversation, effort: ReasoningEffort | undefined) {
    if (!s.host.setReasoningEffort) throw new Error("Session host does not support thinking effort selection");
    s.host.setReasoningEffort(effort);
    s.reasoningEffort = effort;
  }

  async handleModelCommand(s: Conversation, rawArg: string, anchor?: string) {
    const query = rawArg.trim();
    const current = this.selectedModel(s) ?? this.deps.defaultModel;
    if (!this.deps.listModels) {
      if (!query) {
        await this.deps.send(s, renderFeishuNoticeCard(`Current model: \`${current ?? "(auto)"}\`\nUse \`/model <model-id>\` to switch.`, { title: "Model", color: "blue" }), anchor);
        return;
      }
      this.selectModel(s, query);
      return;
    }
    const all = await this.deps.listModels(s.id);
    if (!query) {
      await this.deps.send(s, renderFeishuModelListCard({ current, models: all, total: all.length, sessionId: s.id }), anchor);
      return;
    }
    const lower = query.toLowerCase();
    const exact = all.find(m => m.toLowerCase() === lower);
    if (exact) {
      this.selectModel(s, exact);
      await this.deps.send(s, renderFeishuNoticeCard(`Switched model to \`${exact}\` for this chat.`, { title: "Model updated", color: "green" }), anchor);
      return;
    }
    const matches = all.filter(m => m.toLowerCase().includes(lower));
    if (matches.length === 1) {
      this.selectModel(s, matches[0]!);
      await this.deps.send(s, renderFeishuNoticeCard(`Switched model to \`${matches[0]!}\` for this chat.`, { title: "Model updated", color: "green" }), anchor);
      return;
    }
    if (matches.length > 1) {
      await this.deps.send(s, renderFeishuModelListCard({ current, filter: query, models: matches, total: all.length, sessionId: s.id }), anchor);
      return;
    }
    await this.deps.send(s, renderFeishuNoticeCard(`No models matching \`${query}\` (${all.length} available). Send \`/model\` to view all.`, { title: "Model not found", color: "orange" }), anchor);
  }

  async handleThinkingCommand(s: Conversation, rawArg: string, anchor?: string) {
    const query = rawArg.trim().toLowerCase();
    const msg = getIMMessages(this.deps.locale);
    const valid = ["default", ...REASONING_EFFORTS].join(" | ");
    if (!query) {
      await this.deps.send(
        s,
        renderFeishuThinkingCard({
          current: this.explicitReasoningEffort(s),
          defaultEffort: this.deps.defaultReasoningEffort,
          sessionId: s.id,
          locale: this.deps.locale,
        }),
        anchor,
      );
      return;
    }
    if (query === "default") {
      this.selectReasoningEffort(s, undefined);
      const label = this.deps.defaultReasoningEffort ? `default (${this.deps.defaultReasoningEffort})` : "default";
      await this.deps.send(s, renderFeishuNoticeCard(msg.thinkingUpdated(label), { title: msg.thinkingUpdatedTitle, color: "green" }), anchor);
      return;
    }
    if (!isReasoningEffort(query)) {
      await this.deps.send(s, renderFeishuNoticeCard(msg.thinkingInvalid(query, valid), { title: msg.thinkingTitle, color: "orange" }), anchor);
      return;
    }
    this.selectReasoningEffort(s, query);
    await this.deps.send(s, renderFeishuNoticeCard(msg.thinkingUpdated(query), { title: msg.thinkingUpdatedTitle, color: "green" }), anchor);
  }
}
