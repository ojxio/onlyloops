import type { AssembleKernelParams } from "../../runtime.js";

export interface FeishuMemorySearchOptions {
  profile: string;
  chatId?: string;
  sessionsRoot: string;
  configured?: boolean;
}

/**
 * Encode a collision-free Feishu search isolation scope (`feishu:<profile>:<chatId>`).
 * Rejects empty profile or chat IDs so scoped workers fail closed.
 */
export function formatFeishuSearchScopeKey(profile: string, chatId: string): string {
  const normalizedProfile = profile.trim();
  const normalizedChatId = chatId.trim();
  if (!normalizedProfile || !normalizedChatId) {
    throw new Error("Feishu search scope requires non-empty profile and chatId.");
  }
  return `feishu:${encodeURIComponent(normalizedProfile)}:${encodeURIComponent(normalizedChatId)}`;
}

/**
 * Build the `assembleKernel` memory-search parameters for a Feishu chat session.
 * Shared by `onlyloops feishu` and custom `ONLYLOOPS_WORKER_SCRIPT` deployments so
 * per-chat scope locking and prompt gating stay consistent across upgrades.
 */
export function resolveFeishuMemorySearchParams(
  options: FeishuMemorySearchOptions,
): Pick<AssembleKernelParams, "sessionScopeKey" | "memorySearchSessionsRoot" | "memorySearch"> {
  const profile = options.profile.trim();
  const chatId = options.chatId?.trim();
  const sessionsRoot = options.sessionsRoot.trim();
  if (!profile || !chatId || !sessionsRoot) return { memorySearch: false };
  return {
    sessionScopeKey: formatFeishuSearchScopeKey(profile, chatId),
    memorySearchSessionsRoot: sessionsRoot,
    memorySearch: options.configured,
  };
}
