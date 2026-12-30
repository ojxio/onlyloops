export type IMLocale = "en" | "zh-CN";

export const IM_LOCALES: readonly IMLocale[] = ["en", "zh-CN"] as const;

export interface WiringUpdatedParams {
  chatId: string;
  cwd: string;
  profile: string;
  sandboxMode: string;
  requireMention: boolean;
  memoEnabled: boolean;
}

const EN_MESSAGES = {
  imageMessageTitle: "Image message",
  cotUnavailable: "Native CoT messages are disabled or unavailable on this host.",
  cotStatus: (enabled: boolean) =>
    `Native CoT messages are **${enabled ? "on" : "off"}** for this chat. Use \`/cot on\` or \`/cot off\` to change subsequent turns.`,
  modelDisplayDisabled: "Model display in reply cards is disabled on this host.",
  modelDisplayStatus: (enabled: boolean) =>
    `Model display in reply cards is **${enabled ? "on" : "off"}** for this chat. Use \`/model-display on\` or \`/model-display off\` to change subsequent turns.`,
  wiringPublicTitle: "Group setup (owner confirmation required)",
  wiringSetupTitle: "Group setup (only visible to you)",
  wiringModelLabel: "Model",
  wiringModelPlaceholder: "Default model",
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
    `Group \`${p.chatId}\` wired: \`cwd=${p.cwd}\` · \`profile=${p.profile}\` · \`sandbox=${p.sandboxMode}\` · \`requireMention=${p.requireMention}\` · \`memo=${p.memoEnabled}\``,
  wiringToastClosed: "Closed",
  wiringToastUnwired: "Group unwired",
  wiringToastWired: "Group wired",
  wiringToastSaved: "Settings saved",
  optionAlreadySelected: "Option already selected",
  optionDisabledTip: "Already selected",
  optionExpired: "Options expired; please reply directly",
  optionUnavailable: "Option unavailable; please reply directly",
  personalSendCardTitle: "Send as me (only visible to you)",
  personalSendAccountLabel: "Account",
  personalSendToLabel: "To",
  personalSendMentionsLabel: "Mentions",
  personalSendReplyToLabel: "Reply to",
  personalSendRootLabel: "Root",
  personalSendInThreadLabel: "Reply in thread",
  personalSendNativeIdLabel: "Native message ID",
  personalSendOpenIdLabel: "Message ID",
  personalSendUntrackedHint: "Sent; reply tracking unavailable until OpenAPI ID pairing is ready.",
  personalSendRedactedNotice: "Notice: text preview was redacted before sending.",
  personalSendUnknownWarning: "Status unknown: the message may already have been sent. Do NOT retry or fall back to the bot; verify the target chat first.",
  personalSendConfirmBtn: "Send once",
  personalSendCancelBtn: "Cancel",
  personalSendStatusLabel: (status: string) => `Status: ${status}`,
  personalTaskCardTitle: "Scheduled personal send (only visible to you)",
  personalTaskEditTitle: "Confirm schedule revision (old version paused)",
  personalTaskResumeTitle: "Confirm schedule resume (only visible to you)",
  personalTaskReconcileTitle: "Verify unknown delivery (only visible to you)",
  personalTaskIdLabel: "Task",
  personalTaskScheduleLabel: "Schedule",
  personalTaskExpiresLabel: "Expires",
  personalTaskDiffLabel: "Changes",
  personalTaskConfirmBtn: "Confirm authorization",
  personalTaskReconcileSentBtn: "Received (mark sent)",
  personalTaskReconcileSkipBtn: "Not received (skip period)",
  personalSendToastDecision: "Decision received",
  personalSendToastExpired: "Draft expired or unauthorized",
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
  modelDisplayDisabled: "当前服务已禁用回复卡模型显示。",
  modelDisplayStatus: (enabled: boolean) =>
    `当前聊天的回复卡模型显示已**${enabled ? "开启" : "关闭"}**。发送 \`/model-display on\` 或 \`/model-display off\` 切换，下一轮生效。`,
  wiringPublicTitle: "群配置（需所有者确认）",
  wiringSetupTitle: "群配置（仅你可见）",
  wiringModelLabel: "模型",
  wiringModelPlaceholder: "默认模型",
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
    `群 \`${p.chatId}\` 已接线：\`cwd=${p.cwd}\` · \`profile=${p.profile}\` · \`sandbox=${p.sandboxMode}\` · \`requireMention=${p.requireMention}\` · \`memo=${p.memoEnabled}\``,
  wiringToastClosed: "已关闭",
  wiringToastUnwired: "已断开此群接线",
  wiringToastWired: "已接入此群",
  wiringToastSaved: "设置已保存",
  optionAlreadySelected: "该选项已提交，请勿重复点击",
  optionDisabledTip: "已选择",
  optionExpired: "选项已过期，请直接回复",
  optionUnavailable: "无法确认选项所属卡片，请直接回复",
  personalSendCardTitle: "以本人身份发送（仅你可见）",
  personalSendAccountLabel: "发送账号",
  personalSendToLabel: "收件对象",
  personalSendMentionsLabel: "提及成员",
  personalSendReplyToLabel: "回复消息",
  personalSendRootLabel: "根消息",
  personalSendInThreadLabel: "话题内回复",
  personalSendNativeIdLabel: "原生消息 ID",
  personalSendOpenIdLabel: "开放平台消息 ID",
  personalSendUntrackedHint: "已发出，暂不能跟踪后续回复（等待 ID 配对）。",
  personalSendRedactedNotice: "提示：正文已按脱敏规则调整，请核对上方预览。",
  personalSendUnknownWarning: "待核实，可能已发送：请勿自动重发或改用机器人发送，请先到目标会话核查。",
  personalSendConfirmBtn: "确认发送一次",
  personalSendCancelBtn: "取消",
  personalSendStatusLabel: (status: string) => `状态：${status}`,
  personalTaskCardTitle: "定时本人发送授权（仅你可见）",
  personalTaskEditTitle: "确认修改定时任务（旧版已暂停）",
  personalTaskResumeTitle: "确认恢复定时任务（仅你可见）",
  personalTaskReconcileTitle: "核实发送结果（仅你可见）",
  personalTaskIdLabel: "任务",
  personalTaskScheduleLabel: "执行计划",
  personalTaskExpiresLabel: "到期时间",
  personalTaskDiffLabel: "变更内容",
  personalTaskConfirmBtn: "确认授权",
  personalTaskReconcileSentBtn: "已收到（结案）",
  personalTaskReconcileSkipBtn: "未收到，跳过本期",
  personalSendToastDecision: "已接收操作",
  personalSendToastExpired: "草稿已失效或无权操作",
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
