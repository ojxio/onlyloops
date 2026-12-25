export type IMLocale = "en" | "zh-CN";

export const IM_LOCALES: readonly IMLocale[] = ["en", "zh-CN"] as const;

export interface WiringUpdatedParams {
  chatId: string;
  cwd: string;
  profile: string;
  sandboxMode: string;
  requireMention: boolean;
  memoEnabled: boolean;
  model?: string;
  reasoningEffort?: string;
}

const EN_MESSAGES = {
  imageMessageTitle: "Image message",
  cotUnavailable: "Native CoT messages are disabled or unavailable on this host.",
  cotStatus: (enabled: boolean) =>
    `Native CoT messages are **${enabled ? "on" : "off"}** for this chat. Use \`/cot on\` or \`/cot off\` to change subsequent turns.`,
  wiringPublicTitle: "Group setup (owner confirmation required)",
  wiringSetupTitle: "Group setup (only visible to you)",
  wiringModelLabel: "**Model**",
  wiringModelPlaceholder: "Default model",
  wiringModelDefaultOption: (defaultModel?: string) =>
    defaultModel ? `Default (${defaultModel})` : "Default",
  wiringModelCurrentHint: (defaultModel: string) =>
    `Leave empty for default (\`${defaultModel}\`).`,
  wiringModelDropdownHint: (total: number, max: number) =>
    `${total} available models (exceeds dropdown limit ${max}); leave empty for default or use \`/model <filter>\` to pick.`,
  wiringThinkingLabel: "**Thinking effort**",
  wiringThinkingPlaceholder: "Select thinking effort",
  wiringThinkingDefaultOption: (defaultEffort?: string) =>
    defaultEffort ? `default (${defaultEffort})` : "default (provider default)",
  wiringThinkingOff: "off",
  wiringThinkingMinimal: "minimal",
  wiringThinkingLow: "low",
  wiringThinkingMedium: "medium",
  wiringThinkingHigh: "high",
  wiringThinkingXhigh: "xhigh",
  wiringInvalidArgsTitle: "Invalid wiring arguments (only visible to you)",
  wiringInvalidThinkingToast: (value: string) =>
    `Invalid thinking effort "${value}" (expected default | off | minimal | low | medium | high | xhigh)`,
  thinkingTitle: "Thinking effort",
  thinkingCurrent: (current: string, valid: string) =>
    `Current thinking effort: \`${current}\`
Select a level below or use \`/thinking <${valid}>\`.`,
  thinkingUpdated: (value: string) => `Switched thinking effort to \`${value}\` for this chat.`,
  thinkingUpdatedTitle: "Thinking updated",
  thinkingInvalid: (value: string, valid: string) =>
    `Invalid thinking effort \`${value}\`. Expected: \`${valid}\`.`,
  thinkingDefaultBtn: (defaultEffort?: string) =>
    defaultEffort ? `default (${defaultEffort})` : "default",
  wiringOfferTitle: "Group not wired yet (only visible to you)",
  wiringSettingsTitle: "Group wiring settings (only visible to you)",
  wiringChatId: (chatId: string) => `Chat ID: \`${chatId}\``,
  wiringOfferIntroPending:
    "Wiring persists these settings to chats.json and immediately replays the triggering message.",
  wiringOfferIntro: "Wiring persists these settings to chats.json.",
  wiringSettingsIntro:
    "Saving applies immediately (idle sessions will rebuild with the updated settings).",
  wiringWorkspacePresets: (presets: string) => `Workspace presets: ${presets}`,
  wiringWorkdirLabel: "**Working directory (workdir)**",
  wiringWorkdirPlaceholder: "Absolute path to this group's workspace directory",
  wiringProfileLabel: "**Role profile (mission / scope / guardrails)**",
  wiringProfilePlaceholder: "Select profile",
  wiringTriggerModeLabel: "**Trigger mode**",
  wiringTriggerMentionOnly: "@mention only (mention-free inside anchored threads)",
  wiringTriggerAll: "All group messages (no @mention required)",
  wiringCollaboratorsLabel: "**Collaborators (leave empty = all group members)**",
  wiringCollaboratorsBotNote: (bots: string) => `Authorized bots preserved: ${bots}`,
  wiringCollaboratorsPlaceholder: "Select collaborators allowed in this group (empty = open)",
  wiringSandboxLabel: "**Sandbox mode**",
  wiringSandboxBestEffort: "best-effort (recommended, auto-enable available sandbox)",
  wiringSandboxOff: "off (disable sandbox, common for dev groups)",
  wiringSandboxStrict: "strict (require OS sandbox isolation)",
  wiringMemoLabel: "**Persistent group memo (~/.onlyloops/memos/<chatId>.md)**",
  wiringOptionEnabled: "Enabled",
  wiringOptionDisabled: "Disabled",
  wiringSubmitBtn: "Wire group",
  wiringSaveBtn: "Save settings",
  wiringUnwireBtn: "Unwire group",
  wiringNotNowBtn: "Not now",
  wiringCloseBtn: "Close",
  wiringUnwiredNoticeTitle: "Group unwired (only visible to you)",
  wiringUnwiredNoticeBody: (chatId: string) => `Disconnected wiring for group \`${chatId}\`.`,
  wiringUpdatedNoticeTitle: "Group wiring updated (only visible to you)",
  wiringUpdatedNoticeBody: (p: WiringUpdatedParams) =>
    `Group \`${p.chatId}\` wired: \`cwd=${p.cwd}\` · \`profile=${p.profile}\` · \`model=${p.model ?? "default"}\` · \`thinking=${p.reasoningEffort ?? "default"}\` · \`sandbox=${p.sandboxMode}\` · \`requireMention=${p.requireMention}\` · \`memo=${p.memoEnabled}\``,
  wiringToastClosed: "Closed",
  wiringToastUnwired: "Group unwired",
  wiringToastWired: "Group wired",
  wiringToastSaved: "Settings saved",
} as const;

export type IMMessages = {
  [K in keyof typeof EN_MESSAGES]: (typeof EN_MESSAGES)[K] extends (...args: infer A) => string
    ? (...args: A) => string
    : string;
};

const ZH_CN_MESSAGES: IMMessages = {
  imageMessageTitle: "图片消息",
  cotUnavailable: "当前服务已禁用或不支持原生 CoT 消息。",
  cotStatus: (enabled: boolean) =>
    `当前聊天的原生 CoT 消息已**${enabled ? "开启" : "关闭"}**。发送 \`/cot on\` 或 \`/cot off\` 切换，下一轮生效。`,
  wiringPublicTitle: "群配置（需所有者确认）",
  wiringSetupTitle: "群配置（仅你可见）",
  wiringModelLabel: "**模型 (model)**",
  wiringModelPlaceholder: "默认模型",
  wiringModelDefaultOption: (defaultModel?: string) =>
    defaultModel ? `默认 (${defaultModel})` : "默认",
  wiringModelCurrentHint: (defaultModel: string) =>
    `留空使用默认模型（\`${defaultModel}\`）。`,
  wiringModelDropdownHint: (total: number, max: number) =>
    `共 ${total} 个可用模型（超出下拉上限 ${max}）；留空使用默认，或发送 \`/model <关键词>\` 搜索点选。`,
  wiringThinkingLabel: "**思考强度 (reasoningEffort)**",
  wiringThinkingPlaceholder: "选择思考强度",
  wiringThinkingDefaultOption: (defaultEffort?: string) =>
    defaultEffort ? `default（默认：${defaultEffort}）` : "default（模型默认）",
  wiringThinkingOff: "off（关闭）",
  wiringThinkingMinimal: "minimal（极低）",
  wiringThinkingLow: "low（低）",
  wiringThinkingMedium: "medium（中）",
  wiringThinkingHigh: "high（高）",
  wiringThinkingXhigh: "xhigh（超高）",
  wiringInvalidArgsTitle: "接线参数无效（仅你可见）",
  wiringInvalidThinkingToast: (value: string) =>
    `无效的思考强度 "${value}"（可选：default | off | minimal | low | medium | high | xhigh）`,
  thinkingTitle: "思考强度",
  thinkingCurrent: (current: string, valid: string) =>
    `当前思考强度：\`${current}\`
请点击下方按钮切换，或发送 \`/thinking <${valid}>\`。`,
  thinkingUpdated: (value: string) => `已将本群/会话的思考强度切换为 \`${value}\`。`,
  thinkingUpdatedTitle: "思考强度已更新",
  thinkingInvalid: (value: string, valid: string) =>
    `无效的思考强度 \`${value}\`，可选值：\`${valid}\`。`,
  thinkingDefaultBtn: (defaultEffort?: string) =>
    defaultEffort ? `default（${defaultEffort}）` : "default（默认）",
  wiringOfferTitle: "此群尚未接入（仅你可见）",
  wiringSettingsTitle: "群接线设置（仅你可见）",
  wiringChatId: (chatId: string) => `群 ID：\`${chatId}\``,
  wiringOfferIntroPending: "接入后将按下方配置持久化到 chats.json，并立即续跑刚才那条消息。",
  wiringOfferIntro: "接入后将按下方配置持久化到 chats.json。",
  wiringSettingsIntro: "修改并保存后会立即生效（空闲会话将自动按新配置重建）。",
  wiringWorkspacePresets: (presets: string) => `常用目录参考：${presets}`,
  wiringWorkdirLabel: "**工作目录 (workdir)**",
  wiringWorkdirPlaceholder: "输入此群专属工作目录绝对路径",
  wiringProfileLabel: "**角色 Profile（使命 / 职责 / 红线）**",
  wiringProfilePlaceholder: "选择 Profile",
  wiringTriggerModeLabel: "**触发模式**",
  wiringTriggerMentionOnly: "仅 @bot 响应（归属话题内免 @）",
  wiringTriggerAll: "免 @ 全收",
  wiringCollaboratorsLabel: "**群协作者（留空 = 群成员均可触发）**",
  wiringCollaboratorsBotNote: (bots: string) => `已保留授权 Bot：${bots}`,
  wiringCollaboratorsPlaceholder: "选择允许在本群触发的协作者（留空不限制）",
  wiringSandboxLabel: "**沙箱级别**",
  wiringSandboxBestEffort: "best-effort（推荐，自动启用可用沙箱）",
  wiringSandboxOff: "off（关闭沙箱，开发群常用）",
  wiringSandboxStrict: "strict（严格隔离）",
  wiringMemoLabel: "**群持久 Memo（~/.onlyloops/memos/<chatId>.md）**",
  wiringOptionEnabled: "开启",
  wiringOptionDisabled: "关闭",
  wiringSubmitBtn: "接入",
  wiringSaveBtn: "保存设置",
  wiringUnwireBtn: "断开此群接线",
  wiringNotNowBtn: "暂不接入",
  wiringCloseBtn: "关闭",
  wiringUnwiredNoticeTitle: "已断开接线（仅你可见）",
  wiringUnwiredNoticeBody: (chatId: string) => `已断开群 \`${chatId}\` 的接线。`,
  wiringUpdatedNoticeTitle: "群接线已更新（仅你可见）",
  wiringUpdatedNoticeBody: (p: WiringUpdatedParams) =>
    `群 \`${p.chatId}\` 已接线：\`cwd=${p.cwd}\` · \`profile=${p.profile}\` · \`model=${p.model ?? "default"}\` · \`thinking=${p.reasoningEffort ?? "default"}\` · \`sandbox=${p.sandboxMode}\` · \`requireMention=${p.requireMention}\` · \`memo=${p.memoEnabled}\``,
  wiringToastClosed: "已关闭",
  wiringToastUnwired: "已断开此群接线",
  wiringToastWired: "已接入此群",
  wiringToastSaved: "设置已保存",
};

const CATALOGS: Record<IMLocale, IMMessages> = {
  en: EN_MESSAGES,
  "zh-CN": ZH_CN_MESSAGES,
};

export function normalizeIMLocale(raw?: string): IMLocale | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().split(".")[0]?.replace(/_/g, "-").toLowerCase();
  if (!cleaned) return undefined;
  if (cleaned === "zh" || cleaned.startsWith("zh-")) return "zh-CN";
  if (cleaned === "en" || cleaned.startsWith("en-")) return "en";
  return undefined;
}

export function resolveIMLocale(explicit?: string, env: NodeJS.ProcessEnv = process.env): IMLocale {
  return (
    normalizeIMLocale(explicit) ??
    normalizeIMLocale(env.ONLYLOOPS_LOCALE) ??
    normalizeIMLocale(env.LC_ALL) ??
    normalizeIMLocale(env.LC_MESSAGES) ??
    normalizeIMLocale(env.LANG) ??
    "en"
  );
}

export function getIMMessages(locale?: string, env: NodeJS.ProcessEnv = process.env): IMMessages {
  return CATALOGS[resolveIMLocale(locale, env)];
}
