import fs from "node:fs";
import path from "node:path";
import type { FeishuCardMention } from "./feishu-cards.js";

export interface FeishuMentionParticipant {
  id: string;
  name?: string;
  aliases?: string[];
  kind?: "person" | "bot" | "agent";
}

interface PersistedMentionState {
  version: 1;
  chats: Record<string, FeishuMentionParticipant[]>;
}

const MAX_CHATS = 256;
const MAX_PARTICIPANTS_PER_CHAT = 256;
const MAX_ALIASES_PER_PARTICIPANT = 16;

function normalizeAliases(aliases: unknown, primaryName?: string): string[] {
  if (!Array.isArray(aliases)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of aliases) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === primaryName || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_ALIASES_PER_PARTICIPANT) break;
  }
  return out;
}

function isOpenId(id: string): boolean {
  return /^ou_[A-Za-z0-9_-]+$/.test(id);
}

/**
 * Bounded, optionally persisted per-chat participant & mention directory.
 *
 * Compatible with the `{ version: 1, chats: { [chatId]: [...] } }` JSON format
 * so existing `participants.json` state migrates seamlessly.
 */
export class FeishuMentionDirectory {
  private readonly chats = new Map<string, Map<string, FeishuMentionParticipant>>();

  constructor(private readonly statePath?: string) {
    this.load();
  }

  private load(): void {
    if (!this.statePath) return;
    try {
      if (!fs.existsSync(this.statePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf-8")) as Partial<PersistedMentionState>;
      if (parsed?.version !== 1 || !parsed.chats || typeof parsed.chats !== "object" || Array.isArray(parsed.chats)) {
        throw new Error("Unsupported mention directory format");
      }
      for (const [chatId, entries] of Object.entries(parsed.chats)) {
        if (!chatId || !Array.isArray(entries)) continue;
        for (const entry of entries) {
          if (!entry || typeof entry !== "object" || typeof entry.id !== "string") continue;
          this.mergeEntry(chatId, entry);
        }
      }
    } catch {
      throw new Error("Cannot read the Feishu mention directory. Choose a new file or a valid version 1 directory.");
    }
  }

  private save(): void {
    if (!this.statePath) return;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const chats: Record<string, FeishuMentionParticipant[]> = Object.create(null);
      for (const [chatId, map] of this.chats.entries()) {
        chats[chatId] = [...map.values()];
      }
      const payload: PersistedMentionState = { version: 1, chats };
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(tmp, this.statePath);
    } catch {
      /* best effort */
    }
  }

  private mergeEntry(chatId: string, participant: FeishuMentionParticipant): boolean {
    const id = participant.id.trim();
    if (!chatId || !id || !isOpenId(id)) return false;

    let map = this.chats.get(chatId);
    if (!map) {
      map = new Map();
      this.chats.set(chatId, map);
      while (this.chats.size > MAX_CHATS) {
        const oldest = this.chats.keys().next().value;
        if (oldest !== undefined) this.chats.delete(oldest);
        else break;
      }
    }

    const existing = map.get(id);
    const incomingName = typeof participant.name === "string" ? participant.name.trim() : undefined;
    const usableIncomingName = incomingName && incomingName !== id ? incomingName : undefined;
    const nextName = usableIncomingName ?? existing?.name;
    const nextKind = participant.kind ?? existing?.kind;

    const mergedAliases = normalizeAliases(
      [...(existing?.aliases ?? []), ...(Array.isArray(participant.aliases) ? participant.aliases : [])],
      nextName,
    );

    const next: FeishuMentionParticipant = {
      id,
      ...(nextName ? { name: nextName } : {}),
      ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
      ...(nextKind ? { kind: nextKind } : {}),
    };

    const unchanged =
      existing !== undefined &&
      existing.name === next.name &&
      existing.kind === next.kind &&
      JSON.stringify(existing.aliases ?? []) === JSON.stringify(next.aliases ?? []);

    if (unchanged) return false;

    map.delete(id);
    map.set(id, next);
    while (map.size > MAX_PARTICIPANTS_PER_CHAT) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
      else break;
    }
    return true;
  }

  observe(chatId: string, participant: FeishuMentionParticipant): boolean {
    const changed = this.mergeEntry(chatId, participant);
    if (changed) this.save();
    return changed;
  }

  observeMentions(chatId: string, mentions?: ReadonlyArray<{ id?: string; name?: string }>): boolean {
    if (!chatId || !mentions?.length) return false;
    let changed = false;
    for (const m of mentions) {
      if (!m?.id) continue;
      if (this.mergeEntry(chatId, { id: m.id, name: m.name })) {
        changed = true;
      }
    }
    if (changed) this.save();
    return changed;
  }

  listParticipants(chatId: string): FeishuMentionParticipant[] {
    return [...(this.chats.get(chatId)?.values() ?? [])];
  }

  resolveMentions(chatId: string): FeishuCardMention[] {
    // Retain every candidate so a longer ambiguous name can block a shorter alias.
    return this.listParticipants(chatId).flatMap(p =>
      [p.name, ...(p.aliases ?? [])].flatMap(name => name ? [{ name, id: p.id }] : []),
    );
  }

  async forCard(chatId: string, options: {
    resolveMentions?(id: string): FeishuCardMention[] | Promise<FeishuCardMention[]>;
    onError?(error: unknown): void;
  }): Promise<FeishuCardMention[]> {
    const learned = this.resolveMentions(chatId);
    if (!options.resolveMentions) return learned;
    try {
      const explicit = await options.resolveMentions(chatId);
      const names = new Set(explicit.map(m => m.name));
      return [...explicit, ...learned.filter(m => !names.has(m.name))];
    } catch (error) {
      options.onError?.(error);
      return learned;
    }
  }
}
