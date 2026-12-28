import fs from "node:fs";
import path from "node:path";
import type { OnlyLoopsModule } from "../../core/types.js";
import { loadUserInstructions, resolveOnlyloopsHome } from "../user-instructions/index.js";

export interface FeishuChatProfileOptions {
  chatId?: string;
  /** Explicit named profile (e.g. "simulator", "oncall") resolved before `<chatId>.md` and `default.md`. */
  profile?: string;
  /** Optional persistent memo file path for this chat (referenced by path only so prompt caches stay stable). */
  memoPath?: string;
  /** Directory holding per-chat profile markdown files (defaults to `<onlyloopsHome>/profiles`). */
  profilesDir?: string;
  onlyloopsHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  maxChars?: number;
  /** Include concise Feishu card formatting guidance (default: true). */
  cardFormatHint?: boolean;
}

const FEISHU_CARD_FORMAT_HINT = [
  "Feishu card output format:",
  "- Final answer only: start line 1 with `**short title**` (<= 16 chars, matching the user's language).",
  "- Only when the user must choose among concrete alternatives, put decision options on their own line as `选项：A | B` (or `Options: A | B`, up to 4 short labels). Pure reports, answers, and confirmations need no options.",
  "- Only fold details in `<details><summary>Summary</summary>...</details>` when they are long enough to affect readability. Keep short lists expanded.",
  "- Final answer only: optional last line `提醒：<note>` (or `Reminder: <note>`, <= 30 chars) for mobile preview.",
  "- If no reply is needed (e.g., quiet check-in or nothing new to report), reply with exact text `NO_REPLY` to send no card.",
].join("\n");

/**
 * Resolve a per-chat profile file from `<profilesDir>/<chatId>.md`,
 * `<profilesDir>/<chatId>/AGENTS.md`, or `<profilesDir>/default.md`.
 */
export function resolveFeishuChatProfilePath(
  chatId: string | undefined,
  options: Pick<FeishuChatProfileOptions, "profile" | "profilesDir" | "onlyloopsHome" | "homeDir" | "env"> = {},
): string | undefined {
  const profilesDir = options.profilesDir?.trim()
    ? path.resolve(options.profilesDir)
    : path.join(resolveOnlyloopsHome(options), "profiles");
  const safeSegment = (v?: string) => {
    const raw = v?.trim() ?? "";
    return raw && raw !== "." && raw !== ".." && !raw.includes("..") && /^[a-zA-Z0-9._-]+$/.test(raw) ? raw : "";
  };
  const safeProfile = safeSegment(options.profile);
  const safeChatId = safeSegment(chatId);
  const candidates = [
    ...(safeProfile ? [path.join(profilesDir, `${safeProfile}.md`), path.join(profilesDir, safeProfile, "AGENTS.md")] : []),
    ...(safeChatId ? [path.join(profilesDir, `${safeChatId}.md`), path.join(profilesDir, safeChatId, "AGENTS.md")] : []),
    path.join(profilesDir, "default.md"),
  ];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    const rel = path.relative(profilesDir, resolved);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    try {
      if (fs.statSync(resolved).isFile()) return resolved;
    } catch {
      /* try next */
    }
  }
  return undefined;
}

/**
 * Per-chat Feishu profile & card formatting module.
 * Reuses `loadUserInstructions` (PR #19) once at session creation so prompt caches stay stable.
 */
export function createFeishuChatProfileModule(options: FeishuChatProfileOptions = {}): OnlyLoopsModule {
  const parts: string[] = [];
  const profilePath = resolveFeishuChatProfilePath(options.chatId, options);
  if (profilePath) {
    const loaded = loadUserInstructions({ filePath: profilePath, maxChars: options.maxChars });
    if (loaded) {
      parts.push(`<chat_profile chat_id="${options.chatId ?? "default"}" path="${loaded.path}">\n${loaded.content}\n</chat_profile>`);
    }
  }
  if (options.memoPath?.trim()) {
    parts.push(
      `Chat memo: read ${options.memoPath.trim()} on a fresh start to verify standing rules, decisions, and authorizations for this group; keep it concise and up to date.`,
    );
  }
  if (options.cardFormatHint !== false) {
    parts.push(FEISHU_CARD_FORMAT_HINT);
  }
  const fragment = parts.length > 0 ? parts.join("\n\n") : undefined;
  return {
    name: "feishu-chat-profile",
    promptFragment() {
      return fragment;
    },
  };
}
