import fs from "node:fs";
import path from "node:path";
import type { ReasoningEffort } from "../../core/types.js";

export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "off", "minimal", "low", "medium", "high", "xhigh",
] as const;

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);
}
import { resolveOnlyloopsHome } from "../user-instructions/index.js";

export const WIRING_DEFAULT_MODEL_VALUE = "__onlyloops_default_model__";

export type ChatSandboxMode = "off" | "best-effort" | "strict";

export interface ChatBinding {
  chatId: string;
  wired: boolean;
  cwd: string;
  /** Named profile under `<profilesDir>/<profile>.md` or `<profilesDir>/<profile>/AGENTS.md` (optional). */
  profile?: string;
  /** True = require @bot for unanchored group messages (anchored threads still admit without @). False = receive all group messages. */
  requireMention: boolean;
  /** Authorized human open_ids / bot IDs allowed to interact in this group alongside owners. Empty = open to group members. */
  collaborators: string[];
  sandboxMode: ChatSandboxMode;
  allowNetwork?: boolean;
  /** Enable per-chat persistent memo file at `<memosDir>/<chatId>.md`. */
  memoEnabled?: boolean;
  nativeCot?: boolean;
  /** Optional per-chat default model override. */
  model?: string;
  /** Optional per-chat default reasoning/thinking effort override. */
  reasoningEffort?: ReasoningEffort;
  updatedAt: string;
}

export interface ChatBindingStoreOptions {
  /** Path to JSON file persisting per-chat bindings (defaults to `<onlyloopsHome>/chats.json`). */
  filePath?: string;
  onlyloopsHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

function isSafePathSegment(value: string): boolean {
  return Boolean(value && value !== "." && value !== ".." && !value.includes("..") && /^[a-zA-Z0-9._-]+$/.test(value));
}

export function resolveChatMemoPath(
  chatId: string,
  options: { memosDir?: string; onlyloopsHome?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): string | undefined {
  const safeId = chatId.trim();
  if (!isSafePathSegment(safeId)) return undefined;
  const memosDir = options.memosDir?.trim()
    ? path.resolve(options.memosDir)
    : path.join(resolveOnlyloopsHome(options), "memos");
  const resolved = path.resolve(path.join(memosDir, `${safeId}.md`));
  const rel = path.relative(memosDir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return resolved;
}

export function listAvailableProfiles(
  options: { profilesDir?: string; onlyloopsHome?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const profilesDir = options.profilesDir?.trim()
    ? path.resolve(options.profilesDir)
    : path.join(resolveOnlyloopsHome(options), "profiles");
  const names = new Set<string>(["default"]);
  try {
    if (fs.existsSync(profilesDir) && fs.statSync(profilesDir).isDirectory()) {
      for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".md")) {
          const base = entry.name.slice(0, -3);
          if (isSafePathSegment(base)) names.add(base);
        } else if (entry.isDirectory() && isSafePathSegment(entry.name)) {
          const agentsPath = path.join(profilesDir, entry.name, "AGENTS.md");
          try {
            if (fs.statSync(agentsPath).isFile()) names.add(entry.name);
          } catch {
            /* skip */
          }
        }
      }
    }
  } catch {
    /* best effort */
  }
  return [...names].sort((a, b) => (a === "default" ? -1 : b === "default" ? 1 : a.localeCompare(b)));
}

export function normalizeSandboxMode(raw: unknown, fallback: ChatSandboxMode = "best-effort"): ChatSandboxMode {
  if (raw === "off" || raw === "best-effort" || raw === "strict") return raw;
  return fallback;
}

export interface ParsedWiringCommandArgs {
  unwire?: boolean;
  cwd?: string;
  profile?: string;
  requireMention?: boolean;
  sandboxMode?: ChatSandboxMode;
  memoEnabled?: boolean;
  /** String sets an override; null explicitly resets to the deployment default. */
  model?: string | null;
  /** Valid effort sets an override; null explicitly resets to the deployment default. */
  reasoningEffort?: ReasoningEffort | null;
  errors?: string[];
}

export function parseWiringCommandArgs(rawArgs: string): ParsedWiringCommandArgs {
  const trimmed = rawArgs.trim();
  if (!trimmed) return {};
  if (trimmed === "unwire" || trimmed === "off" || trimmed === "disconnect") return { unwire: true };
  const out: ParsedWiringCommandArgs = {};
  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && !trimmed[i]!.trim()) i++;
    const start = i;
    while (i < trimmed.length && trimmed[i] !== "=" && trimmed[i]!.trim()) i++;
    if (trimmed[i] !== "=") continue;
    const key = trimmed.slice(start, i++).toLowerCase();
    const quote = trimmed[i];
    const quoted = quote === '"' || quote === "'";
    if (quoted) i++;
    const valueStart = i;
    while (i < trimmed.length && (quoted ? trimmed[i] !== quote : trimmed[i]!.trim())) i++;
    if (quoted && i === trimmed.length) break;
    const val = trimmed.slice(valueStart, i).trim();
    if (quoted) i++;
    if (!val) continue;
    if (key === "cwd" || key === "workdir" || key === "dir") out.cwd = val;
    else if (key === "profile") out.profile = val;
    else if (key === "mention" || key === "require_mention") out.requireMention = val !== "false" && val !== "0" && val !== "no";
    else if (key === "sandbox" || key === "sandbox_mode") out.sandboxMode = normalizeSandboxMode(val);
    else if (key === "memo" || key === "memo_enabled") out.memoEnabled = val !== "false" && val !== "0" && val !== "no";
    else if (key === "model") out.model = val.toLowerCase() === "default" ? null : val;
    else if (key === "thinking" || key === "effort" || key === "reasoning" || key === "reasoning_effort") {
      const normalized = val.toLowerCase();
      if (normalized === "default") out.reasoningEffort = null;
      else if (isReasoningEffort(normalized)) out.reasoningEffort = normalized;
      else {
        (out.errors ??= []).push(
          `Invalid ${key}="${val}": expected default | ${REASONING_EFFORTS.join(" | ")}`,
        );
      }
    }
  }
  return out;
}

export class ChatBindingStore {
  private readonly filePath: string;
  private readonly bindings = new Map<string, ChatBinding>();

  constructor(options: ChatBindingStoreOptions = {}) {
    this.filePath = options.filePath?.trim()
      ? path.resolve(options.filePath)
      : path.join(resolveOnlyloopsHome(options), "chats.json");
    this.load();
  }

  get path(): string {
    return this.filePath;
  }

  private load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf-8")) as { chats?: Record<string, ChatBinding> };
      const chats = parsed?.chats ?? {};
      for (const [chatId, binding] of Object.entries(chats)) {
        if (!binding || typeof binding !== "object" || typeof binding.cwd !== "string") continue;
        this.bindings.set(chatId, {
          chatId,
          wired: binding.wired !== false,
          cwd: binding.cwd,
          ...(typeof binding.profile === "string" && binding.profile ? { profile: binding.profile } : {}),
          requireMention: binding.requireMention !== false,
          collaborators: Array.isArray(binding.collaborators)
            ? binding.collaborators.filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
            : [],
          sandboxMode: normalizeSandboxMode(binding.sandboxMode),
          ...(typeof binding.allowNetwork === "boolean" ? { allowNetwork: binding.allowNetwork } : {}),
          ...(typeof binding.memoEnabled === "boolean" ? { memoEnabled: binding.memoEnabled } : {}),
          ...(typeof binding.nativeCot === "boolean" ? { nativeCot: binding.nativeCot } : {}),
          ...(typeof binding.model === "string" && binding.model ? { model: binding.model } : {}),
          ...(isReasoningEffort(binding.reasoningEffort) ? { reasoningEffort: binding.reasoningEffort } : {}),
          updatedAt: typeof binding.updatedAt === "string" ? binding.updatedAt : new Date().toISOString(),
        });
      }
    } catch {
      /* start clean on corrupt or missing store */
    }
  }

  private save(next: ChatBinding) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const chats: Record<string, ChatBinding> = {};
    for (const [chatId, binding] of this.bindings.entries()) {
      chats[chatId] = binding;
    }
    chats[next.chatId] = next;
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, chats }, null, 2) + "\n", "utf-8");
    fs.renameSync(tmp, this.filePath);
    this.bindings.set(next.chatId, next);
  }

  get(chatId: string): ChatBinding | undefined {
    return this.bindings.get(chatId);
  }

  isWired(chatId: string): boolean {
    return Boolean(this.bindings.get(chatId)?.wired);
  }

  list(): ChatBinding[] {
    return [...this.bindings.values()];
  }

  set(binding: Omit<ChatBinding, "updatedAt"> & { updatedAt?: string }): ChatBinding {
    if (binding.reasoningEffort !== undefined && !isReasoningEffort(binding.reasoningEffort)) {
      throw new Error(
        `Invalid reasoningEffort "${String(binding.reasoningEffort)}": expected ${REASONING_EFFORTS.join(" | ")}`,
      );
    }
    const { model: rawModel, reasoningEffort: rawEffort, ...rest } = binding;
    const model = typeof rawModel === "string" && rawModel.trim() ? rawModel.trim() : undefined;
    const next: ChatBinding = {
      ...rest,
      collaborators: [...new Set(binding.collaborators.map((id) => id.trim()).filter(Boolean))],
      ...(model ? { model } : {}),
      ...(rawEffort ? { reasoningEffort: rawEffort } : {}),
      updatedAt: binding.updatedAt ?? new Date().toISOString(),
    };
    this.save(next);
    return next;
  }

  unwire(chatId: string): ChatBinding | undefined {
    const existing = this.bindings.get(chatId);
    if (!existing) return undefined;
    const next: ChatBinding = { ...existing, wired: false, updatedAt: new Date().toISOString() };
    this.save(next);
    return next;
  }
}
