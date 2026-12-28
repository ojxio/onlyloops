import fs from "node:fs";
import path from "node:path";
import { addBounded, setBounded } from "./feishu-anchors.js";
import { FEISHU_CARD_MAX_BYTES, type FeishuCard } from "./feishu-cards.js";
import type { FeishuMessenger } from "./feishu-openapi.js";
import { getIMMessages } from "./i18n.js";
import type { IMCallbackAction } from "./primitives.js";

const MAX_OPTION_CARDS = 256;
const MAX_CLAIMED_OPTION_CARDS = 2048;
const MAX_WALK_DEPTH = 16;
const PLAIN_TEXT_MAX_CHARS = 160;
const SELECTED_PREFIX = "✓ ";
const STORE_VERSION = 1;

type ReplyOptionAction = Extract<IMCallbackAction, { kind: "reply_option" }>;
type CardNode = Record<string, unknown>;
type OptionButtonEntry = { button: CardNode; label: string; value?: string };

export interface OptionCardMeta {
  sessionId: string;
  chatId?: string;
  chatType?: "p2p" | "group";
  threadId?: string;
  anchor?: string;
}

interface StoredOptionCard extends OptionCardMeta {
  card: FeishuCard;
}

/** Derive the sibling persistence file path for option card state from the bridge anchor `statePath`. */
export function resolveOptionCardsPath(statePath?: string): string | undefined {
  return statePath ? `${statePath}.options.json` : undefined;
}

const cardRecord = (x: unknown): CardNode | undefined =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? x as CardNode : undefined;

function clipPlain(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function readReplyOption(button: CardNode): { label: string; value?: string } | undefined {
  if (button.tag !== "button" || !Array.isArray(button.behaviors)) return undefined;
  for (const raw of button.behaviors) {
    const behavior = cardRecord(raw);
    const val = behavior?.type === "callback" ? cardRecord(behavior.value) : undefined;
    if (val?.kind === "reply_option" && typeof val.label === "string") {
      return { label: val.label, ...(typeof val.value === "string" ? { value: val.value } : {}) };
    }
  }
  return undefined;
}

function collectOptionButtons(elements: unknown, out: OptionButtonEntry[], depth = 0): void {
  if (!Array.isArray(elements) || depth > MAX_WALK_DEPTH) return;
  for (const raw of elements) {
    const el = cardRecord(raw);
    if (!el) continue;
    if (el.tag === "button") {
      const opt = readReplyOption(el);
      if (opt) out.push({ button: el, ...opt });
    } else if (el.tag === "column_set" && Array.isArray(el.columns)) {
      for (const rawCol of el.columns) {
        const col = cardRecord(rawCol);
        if (col) collectOptionButtons(col.elements, out, depth + 1);
      }
    } else if (el.tag === "collapsible_panel" || el.tag === "form") {
      collectOptionButtons(el.elements, out, depth + 1);
    }
  }
}

export function hasReplyOptionButtons(card: FeishuCard): boolean {
  const found: OptionButtonEntry[] = [];
  collectOptionButtons(card.body.elements, found);
  return found.length > 0;
}

/**
 * Clone a rendered card and disable all `reply_option` buttons while preserving
 * the card body, panels, diffs, artifacts, and non-option elements.
 */
export function lockFeishuOptionCard(
  card: FeishuCard,
  selected: { label: string; value?: string },
  disabledTip?: string,
): FeishuCard {
  const next = structuredClone(card);
  const buttons: OptionButtonEntry[] = [];
  collectOptionButtons(next.body.elements, buttons);
  if (buttons.length === 0) return next;

  let selectedIdx = buttons.findIndex(b => b.label === selected.label && b.value === selected.value);
  if (selectedIdx < 0) {
    const target = selected.value ?? selected.label;
    selectedIdx = buttons.findIndex(b => (b.value ?? b.label) === target);
  }

  const tip = disabledTip ? clipPlain(disabledTip, PLAIN_TEXT_MAX_CHARS) : undefined;
  buttons.forEach((entry, idx) => {
    const btn = entry.button;
    const isSelected = idx === selectedIdx;
    btn.disabled = true;
    delete btn.behaviors;
    btn.type = isSelected ? "primary" : "default";
    const text = cardRecord(btn.text);
    if (isSelected && text && typeof text.content === "string") {
      const content = text.content.startsWith(SELECTED_PREFIX)
        ? text.content
        : `${SELECTED_PREFIX}${text.content}`;
      btn.text = { ...text, content: clipPlain(content, PLAIN_TEXT_MAX_CHARS) };
    }
    if (tip) btn.disabled_tips = { tag: "plain_text", content: tip };
  });

  if (Buffer.byteLength(JSON.stringify(next), "utf8") > FEISHU_CARD_MAX_BYTES) {
    for (const entry of buttons) delete entry.button.disabled_tips;
  }
  return next;
}

export type ReplyOptionClaimResult =
  | { claimed: false; reason: "duplicate" | "mismatch" | "missing_id" | "expired" }
  | { claimed: true; cardMessageId: string; lockedCard: FeishuCard };

/**
 * Tracks recently sent answer cards containing `reply_option` buttons and
 * atomically claims each card by `open_message_id` before any async dispatch.
 * When `statePath` is provided, unclaimed cards and claimed IDs persist atomically
 * across hot reloads and restarts while still failing closed on missing state.
 */
export class FeishuOptionCardLock {
  private readonly cards = new Map<string, StoredOptionCard>();
  private readonly claimed = new Set<string>();

  constructor(
    private readonly statePath?: string,
    private readonly onError?: (error: unknown) => void,
  ) {
    this.load();
  }

  private load(): void {
    if (!this.statePath) return;
    try {
      if (!fs.existsSync(this.statePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf-8")) as {
        version?: unknown;
        cards?: unknown;
        claimed?: unknown;
      };
      if (parsed.version !== STORE_VERSION) return;
      if (Array.isArray(parsed.claimed)) {
        for (const id of parsed.claimed) {
          if (typeof id === "string" && id) addBounded(this.claimed, id, MAX_CLAIMED_OPTION_CARDS);
        }
      }
      if (Array.isArray(parsed.cards)) {
        for (const raw of parsed.cards) {
          if (!Array.isArray(raw) || raw.length !== 2) continue;
          const [id, entry] = raw as [unknown, unknown];
          const rec = cardRecord(entry);
          const card = cardRecord(rec?.card);
          const body = cardRecord(card?.body);
          if (
            typeof id !== "string" || !id || this.claimed.has(id) ||
            !rec || typeof rec.sessionId !== "string" || !rec.sessionId ||
            !card || !body || !Array.isArray(body.elements)
          ) continue;
          const stored: StoredOptionCard = {
            sessionId: rec.sessionId,
            card: rec.card as FeishuCard,
            ...(typeof rec.chatId === "string" && rec.chatId ? { chatId: rec.chatId } : {}),
            ...(rec.chatType === "p2p" || rec.chatType === "group" ? { chatType: rec.chatType } : {}),
            ...(typeof rec.threadId === "string" && rec.threadId ? { threadId: rec.threadId } : {}),
            ...(typeof rec.anchor === "string" && rec.anchor ? { anchor: rec.anchor } : {}),
          };
          setBounded(this.cards, id, stored, MAX_OPTION_CARDS);
        }
      }
    } catch (error) {
      this.onError?.(error);
    }
  }

  private save(): void {
    if (!this.statePath) return;
    let tmp: string | undefined;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const payload = JSON.stringify({
        version: STORE_VERSION,
        cards: [...this.cards.entries()],
        claimed: [...this.claimed.values()],
      });
      tmp = `${this.statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, payload, { encoding: "utf-8", mode: 0o600 });
      fs.renameSync(tmp, this.statePath);
    } catch (error) {
      if (tmp) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      }
      this.onError?.(error);
    }
  }

  record(
    messageId: string | undefined,
    sessionId: string,
    card: FeishuCard,
    meta?: Omit<OptionCardMeta, "sessionId">,
  ): void {
    if (!messageId || this.claimed.has(messageId) || !hasReplyOptionButtons(card)) return;
    const entry: StoredOptionCard = {
      sessionId,
      card,
      ...(meta?.chatId ? { chatId: meta.chatId } : {}),
      ...(meta?.chatType ? { chatType: meta.chatType } : {}),
      ...(meta?.threadId ? { threadId: meta.threadId } : {}),
      ...(meta?.anchor ? { anchor: meta.anchor } : {}),
    };
    setBounded(this.cards, messageId, entry, MAX_OPTION_CARDS);
    this.save();
  }

  peek(messageId: string | undefined): OptionCardMeta | undefined {
    if (!messageId || this.claimed.has(messageId)) return undefined;
    const entry = this.cards.get(messageId);
    if (!entry) return undefined;
    return {
      sessionId: entry.sessionId,
      ...(entry.chatId ? { chatId: entry.chatId } : {}),
      ...(entry.chatType ? { chatType: entry.chatType } : {}),
      ...(entry.threadId ? { threadId: entry.threadId } : {}),
      ...(entry.anchor ? { anchor: entry.anchor } : {}),
    };
  }

  isClaimed(messageId: string | undefined): boolean {
    return Boolean(messageId && this.claimed.has(messageId));
  }

  claim(action: ReplyOptionAction, locale?: string): ReplyOptionClaimResult {
    const cardMessageId = action.cardMessageId;
    if (!cardMessageId) return { claimed: false, reason: "missing_id" };
    if (this.claimed.has(cardMessageId)) return { claimed: false, reason: "duplicate" };
    const entry = this.cards.get(cardMessageId);
    // Fail closed when card state is absent (e.g. stateless bridge, restart without statePath, or cache eviction)
    // so an already-clicked card whose PATCH failed cannot execute again.
    if (!entry) return { claimed: false, reason: "expired" };
    if (entry.sessionId !== action.sessionId) return { claimed: false, reason: "mismatch" };
    addBounded(this.claimed, cardMessageId, MAX_CLAIMED_OPTION_CARDS);
    this.cards.delete(cardMessageId);
    this.save();
    const lockedCard = lockFeishuOptionCard(
      entry.card,
      { label: action.label, value: action.value },
      getIMMessages(locale).optionDisabledTip,
    );
    return { claimed: true, cardMessageId, lockedCard };
  }

  async handle(
    action: ReplyOptionAction,
    deps: {
      messenger: Pick<FeishuMessenger, "patchCard">;
      locale?: string;
      track<T>(task: Promise<T>): Promise<T>;
      enqueue(): Promise<unknown>;
      onError?(error: unknown): void;
    },
  ): Promise<{ toast: { type: "info" | "error"; content: string } }> {
    const claim = this.claim(action, deps.locale);
    if (!claim.claimed) {
      const t = getIMMessages(deps.locale);
      const content = claim.reason === "mismatch"
        ? "Invalid action"
        : claim.reason === "missing_id"
          ? t.optionUnavailable
          : claim.reason === "expired"
            ? t.optionExpired
            : t.optionAlreadySelected;
      return { toast: { type: "error", content } };
    }
    // Start patching the original card and enqueueing the selected turn before awaiting
    // so a slow/failing card patch never delays task execution or allows duplicate claims.
    const patchPromise = deps.track(this.patch(deps.messenger, claim.cardMessageId, claim.lockedCard, deps.onError));
    void deps.track(deps.enqueue()).catch(e => deps.onError?.(e));
    await patchPromise;
    return { toast: { type: "info", content: "Action received" } };
  }

  private patch(
    messenger: Pick<FeishuMessenger, "patchCard">,
    messageId: string,
    card: FeishuCard,
    onError?: (error: unknown) => void,
  ): Promise<void> {
    try {
      return Promise.resolve(messenger.patchCard(messageId, card)).catch(error => onError?.(error));
    } catch (error) {
      onError?.(error);
      return Promise.resolve();
    }
  }
}
