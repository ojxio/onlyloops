import { finalElement } from "./feishu-card-content.js";
import { redact } from "./redact.js";
import { parseStructuredAnswer, type IMCallbackAction, type IMDiffSummary, type IMPendingApproval, type IMTurnSnapshot } from "./primitives.js";
import type { ReasoningEffort } from "../../core/types.js";
import { isReasoningEffort, type ChatBinding, type ChatSandboxMode } from "./feishu-wiring.js";
import {
  WIRING_MODEL_SELECT_MAX,
  buildModelListItems,
  buildThinkingCardElements,
  buildWiringModelThinkingFields,
  uniqueModelOptions,
  type ThinkingCardOptions,
} from "./feishu-model-cards.js";
export { WIRING_MODEL_SELECT_MAX, type ThinkingCardOptions };
import { getIMMessages, resolveIMLocale, type IMMessages, type IMLocale } from "./i18n.js";

export const FEISHU_CARD_MAX_BYTES = 28_000;
type CardText = { content: string; i18n_content?: { zh_cn: string; en_us: string } };
type Plain = CardText & { tag: "plain_text" };
type MarkdownEl = CardText & { element_id?: string; tag: "markdown"; text_size?: "notation" | "normal"; margin?: string };
type ButtonEl = {
  tag: "button";
  name?: string;
  form_action_type?: "submit" | "reset";
  type: "default" | "primary" | "danger";
  size?: "small" | "medium";
  width?: "fill" | "default";
  text: Plain;
  behaviors: [{ type: "callback"; value: IMCallbackAction | { onlyloops_action: IMCallbackAction["kind"]; draftId: string } }];
};
type FormFieldEl =
  | MarkdownEl
  | ButtonEl
  | {
      tag: "input";
      name: string;
      width?: "fill" | "default";
      default_value?: string;
      placeholder?: Plain;
    }
  | {
      tag: "select_static";
      name: string;
      width?: "fill" | "default";
      initial_option?: string;
      placeholder?: Plain;
      options: Array<{ text: Plain; value: string }>;
    }
  | {
      tag: "multi_select_person";
      name: string;
      width?: "fill" | "default";
      selected_values?: string[];
      placeholder?: Plain;
    };
type ColumnEl = {
  tag: "column";
  width: "weighted" | "auto";
  weight?: number;
  vertical_align?: "top" | "center" | "bottom";
  padding?: string;
  elements: Element[];
};
type Element =
  | { tag: "div"; text: Plain }
  | MarkdownEl
  | ButtonEl
  | {
      tag: "form";
      name: string;
      elements: FormFieldEl[];
    }
  | {
      tag: "collapsible_panel";
      expanded: false;
      header: {
        title: MarkdownEl | Plain;
        vertical_align?: "center";
        icon?: { tag: "standard_icon"; token: string; size: string };
        icon_position?: "right";
        icon_expanded_angle?: number;
      };
      border?: { color: string; corner_radius: string };
      vertical_spacing?: string;
      padding?: string;
      elements: Element[];
    }
  | {
      tag: "column_set";
      flex_mode?: "none" | "stretch" | "flow" | "bisect" | "trisect";
      background_style?: string;
      horizontal_spacing?: string;
      columns: ColumnEl[];
    };

export interface FeishuCard {
  schema: "2.0";
  config: {
    update_multi: true;
    width_mode?: "fill" | "default";
    wide_screen_mode?: boolean;
    summary?: CardText;
    locales?: string[];
  };
  header?: { template: string; title: Plain; subtitle?: Plain };
  body: {
    vertical_spacing?: string;
    padding?: string;
    elements: Element[];
  };
}

export interface ProviderOptInCandidate { id: string; name: string; source: string; risk?: string }
export interface ModelListCardOptions {
  current?: string;
  filter?: string;
  models: string[];
  total: number;
  sessionId: string;
}

function clip(text: string, limit: number): string {
  const s = redact(text);
  return s.length <= limit ? s : s.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}
const oneLine = (s: string, limit: number) => clip(s.replace(/\s+/g, " ").trim(), limit);

const CARD_MARKUP_RE = /<\/?(?:card|font|at)(?:\s+[^<>]*)?\s*>/gi;
const RAW_FEISHU_ID_RE = /\((?:ou|cli)_[0-9a-fA-F]{12,}\)|\b(?:ou|cli)_[0-9a-fA-F]{12,}\b/g;
const MENTION_PLACEHOLDER_RE = /@_user_\d+\s*/g;
const CONTEXT_HEADER_PREFIXES = ["[Thread context]\n", "[Quoted message]\n", "（引用上下文）\n"];

/**
 * Sanitize user/internal prompt text before rendering in any visible Feishu card title,
 * card header, or summary. Strips injected quote/thread headers, raw Feishu IDs,
 * unresolved `@_user_N` placeholders, and flattened `<card>`/`<font>`/`<at>` tags.
 */
export function sanitizeDisplayTitle(raw: string, max = 80, fallback = "Task"): string {
  let body = raw.replace(CARD_MARKUP_RE, " ").trim();
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const prefix of CONTEXT_HEADER_PREFIXES) {
      if (body.startsWith(prefix)) {
        const sep = body.indexOf("\n\n");
        body = sep >= 0 ? body.slice(sep + 2).trimStart() : "";
        stripped = true;
      }
    }
    if (body.startsWith("[群协作者 ")) {
      const end = body.indexOf("]");
      if (end >= 0) {
        body = body.slice(end + 1).trimStart();
        stripped = true;
      }
    }
  }
  body = body
    .replace(MENTION_PLACEHOLDER_RE, "")
    .replace(RAW_FEISHU_ID_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  return body ? clip(body, max) : fallback;
}
const plain = (content: string): Plain => ({ tag: "plain_text", content: clip(content, 160) });
const md = (content: string, textSize?: "notation" | "normal"): MarkdownEl =>
  ({ tag: "markdown", content: redact(content), ...(textSize && { text_size: textSize }) });
const button = (
  label: string,
  value: IMCallbackAction | { onlyloops_action: IMCallbackAction["kind"]; draftId: string },
  type: "primary" | "danger" | "default" = "default",
  opts?: { size?: "small" | "medium"; width?: "fill" | "default" },
): ButtonEl => ({
  tag: "button",
  text: plain(label),
  type,
  ...(opts?.size ? { size: opts.size } : {}),
  ...(opts?.width ? { width: opts.width } : {}),
  behaviors: [{ type: "callback", value }],
});
const panel = (title: string, content: string, textSize: "notation" | "normal" = "notation"): Element => ({
  tag: "collapsible_panel",
  expanded: false,
  header: {
    title: md(title),
    vertical_align: "center",
    icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
    icon_position: "right",
    icon_expanded_angle: -180,
  },
  border: { color: "grey-300", corner_radius: "8px" },
  vertical_spacing: "8px",
  padding: "4px 10px 8px 10px",
  elements: [md(content, textSize)],
});
const tintedBox = (backgroundStyle: string, content: string, textSize: "notation" | "normal" = "notation"): Element => ({
  tag: "column_set",
  flex_mode: "none",
  background_style: backgroundStyle,
  columns: [{ tag: "column", width: "weighted", weight: 1, padding: "8px 12px 8px 12px", elements: [md(content, textSize)] }],
});
const bytes = (object: unknown) => Buffer.byteLength(JSON.stringify(object), "utf8");
const modelCode = (model: string) => `\`${oneLine(model, 180).replace(/`/g, "ˋ")}\``;

// Reserve space in priority order, then restore reading order. Keep callback values atomic.
class CardBuilder {
  private readonly card: FeishuCard;
  private readonly sections: { priority: number; elements: Element[]; index: number }[] = [];
  constructor(opts: { title?: string; color?: string; summary?: string; widthMode?: "fill" | "default"; useHeader?: boolean }) {
    const summaryText = opts.summary || opts.title;
    this.card = {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: opts.widthMode ?? "default",
        ...(summaryText ? { summary: { content: plain(summaryText).content } } : {}),
      },
      body: {
        vertical_spacing: "8px",
        padding: "12px 12px 16px 12px",
        elements: [],
      },
    };
    if (opts.useHeader && opts.title) {
      this.card.header = { title: plain(opts.title), template: opts.color ?? "blue" };
    } else if (opts.title) {
      const lead = opts.color ? `<font color='${opts.color}'>●</font> **${oneLine(opts.title, 120)}**` : `**${oneLine(opts.title, 120)}**`;
      this.add(0, md(lead));
    }
  }
  add(priority: number, ...elements: Element[]) { this.sections.push({ priority, elements, index: this.sections.length }); }
  build() {
    let remaining = FEISHU_CARD_MAX_BYTES - bytes(this.card);
    const accepted = [];
    for (const section of this.sections.sort((a, b) => a.priority - b.priority)) {
      const cost = () => bytes(section.elements) - 1;
      let size = cost();
      if (size > remaining && section.elements.length === 1 && section.elements[0]?.tag === "markdown") {
        const el = section.elements[0];
        const text = el.content;
        let lo = 0, hi = text.length;
        while (lo < hi) {
          const mid = Math.ceil((hi + lo) / 2);
          el.content = clip(text, mid);
          if (cost() <= remaining) lo = mid; else hi = mid - 1;
        }
        el.content = clip(text, lo || 1);
        size = cost();
      }
      if (size <= remaining) { remaining -= size; accepted.push(section); }
    }
    // Keep accepted in priority order so an oversized final payload sheds the last section first.
    do {
      this.card.body.elements = [...accepted].sort((a, b) => a.index - b.index).flatMap(s => s.elements);
      if (bytes(this.card) <= FEISHU_CARD_MAX_BYTES) return this.card;
    } while (accepted.pop());
    delete this.card.header;
    delete this.card.config.summary;
    return this.card;
  }
}

const colors = { running: "blue", waiting_approval: "orange", done: "green", aborted: "grey", failed: "red" } as const;
function formatTokensShort(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
function formatContextWatermark(ctx?: { tokens: number; window?: number }): string | undefined {
  if (!ctx || ctx.tokens <= 0) return undefined;
  const used = formatTokensShort(ctx.tokens);
  if (!ctx.window || ctx.window <= 0) return `ctx ${used}`;
  const pct = ((100 * ctx.tokens) / ctx.window).toFixed(1);
  return `ctx ${used} / ${formatTokensShort(ctx.window)} (${pct}%)`;
}
function formatDuration(elapsedMs: number): string {
  const secs = Math.max(0, Math.floor(elapsedMs / 1000));
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ${secs % 60}s`;
  return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`;
}
function addApproval(b: CardBuilder, a: IMPendingApproval) {
  b.add(0, md(`${clip(a.reason, 500)}\n\n\`\`\`sh\n${clip(a.command, 1000)}\n\`\`\``));
  const ids = { sessionId: a.sessionId, requestId: a.requestId };
  b.add(0, {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "8px",
    columns: [
      { tag: "column", width: "auto", elements: [button("Approve & Run", { kind: "approve", ...ids }, "primary", { size: "small" })] },
      { tag: "column", width: "auto", elements: [button("Deny", { kind: "deny", ...ids }, "danger", { size: "small" })] },
    ],
  });
}
function escapeDiffLine(line: string): string {
  // Diff snippets are arbitrary tool output. Escape Markdown delimiters before
  // adding Feishu's markup so backticks and fence-like text stay plain text.
  return line
    .replace(/[\\`*_~\[\]()#|]/g, "\\$&")
    .replace(/^(\s*)(\d+)\.(\s)/, "$1$2\\.$3")
    .replace(/^(\s*)([-+])(\s)/, "$1\\$2$3")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function colorDiffLine(line: string): string {
  const escaped = escapeDiffLine(line);
  let color: "green" | "red" | "blue" | "grey" | undefined;
  if (line.startsWith("+") && !line.startsWith("+++")) color = "green";
  else if (line.startsWith("-") && !line.startsWith("---")) color = "red";
  else if (line.startsWith("@@")) color = "blue";
  else if (line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("---") || line.startsWith("+++") || line.startsWith("\\")) color = "grey";
  return color ? `<font color='${color}'>${escaped}</font>` : escaped;
}

function highlightDiff(snippet: string, limit = 2500): string {
  return clip(snippet, limit).split("\n").map(colorDiffLine).join("\n");
}

function addDiffs(b: CardBuilder, diffs: IMDiffSummary[]) {
  const totals = diffs.reduce((result, diff) => ({
    insertions: result.insertions + diff.insertions,
    deletions: result.deletions + diff.deletions,
  }), { insertions: 0, deletions: 0 });
  const title = `**Diffs**  <font color='grey'>${diffs.length} snapshots · +${totals.insertions} −${totals.deletions}</font>`;
  // Keep the aggregate panel bounded so it cannot consume the answer budget.
  // CardBuilder may drop this low-priority section, but a bounded payload also
  // keeps it useful when several snapshots are retained.
  const snippetLimit = Math.max(80, Math.floor(1800 / diffs.length));
  const content = diffs.map((diff, index) => [
    `**Snapshot ${index + 1}/${diffs.length}**${diff.command ? ` · ${escapeDiffLine(oneLine(diff.command, 180))}` : ""}`,
    escapeDiffLine(clip(diff.files.slice(0, 20).join(", "), 500)),
    highlightDiff(diff.snippet, snippetLimit),
  ].join("\n\n")).join("\n\n");
  b.add(4, panel(title, content));
}

export function renderFeishuNoticeCard(text: string, opts?: { title?: string; color?: string }): FeishuCard {
  const b = new CardBuilder({ title: opts?.title, color: opts?.color, widthMode: "default" });
  b.add(0, md(text));
  return b.build();
}

export function renderFeishuModelListCard(opts: ModelListCardOptions): FeishuCard {
  const b = new CardBuilder({ title: "Models", color: "blue", widthMode: "default" });
  for (const item of buildModelListItems<Element>(opts, { md, button, panel, modelCode, oneLine })) b.add(item.priority, item.el);
  return b.build();
}

export function renderFeishuApprovalCard(approval: IMPendingApproval): FeishuCard {
  const b = new CardBuilder({ title: "Command approval", color: "orange", widthMode: "default" });
  addApproval(b, approval);
  return b.build();
}

export interface FeishuCardMention {
  id: string;
  name?: string;
}

const SAFE_MENTION_ID = /^[A-Za-z0-9_-]+$/;
const escapeMentionRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function replaceMentionsOutsideCode(text: string, replacer: (segment: string) => string): string {
  // Split out fenced code blocks (```...```) and inline code spans (`...`) so code is never rewritten.
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return parts.map((part, idx) => (idx % 2 === 1 ? part : replacer(part))).join("");
}

/**
 * Resolves `@Name` references (and normalizes explicit `<at id="...">` / `<at user_id="...">` tags)
 * into Feishu Schema 2.0 card markdown `<at id=ou_...></at>` tags so a single interactive card
 * natively populates Feishu `mentions` and wakes mentioned bots/users.
 */
export function resolveFeishuCardMentions(
  markdown: string,
  mentions: FeishuCardMention[] = [],
): { text: string; resolved: boolean } {
  const owners = new Map<string, string | null>();
  for (const m of mentions) {
    const name = m.name?.trim();
    if (!name || !m.id || m.id === "all" || !SAFE_MENTION_ID.test(m.id)) continue;
    const previous = owners.get(name);
    owners.set(name, previous === undefined || previous === m.id ? m.id : null);
  }
  const names = [...owners.keys()].sort((a, b) => b.length - a.length);
  // Choose the longest literal first. A boundary lookahead in the alternation
  // would allow the regex to backtrack to a different, shorter participant.
  const pattern = names.length ? new RegExp(`(^|[^\\w.])@(${names.map(escapeMentionRegExp).join("|")})`, "gu") : undefined;
  const boundary = /[\s,.;:!?，。；：！？)）\]】\u4e00-\u9fff]/u;

  let resolved = false;
  const text = replaceMentionsOutsideCode(markdown, segment => {
    const out = segment.replace(
      /<at\s+(?:id|user_id)=["']?([A-Za-z0-9_-]+)["']?[^>]*>[\s\S]*?<\/at>/g,
      (_match, id: string) => {
        if (id === "all" || !SAFE_MENTION_ID.test(id)) return _match;
        resolved = true;
        return `<at id=${id}></at>`;
      },
    );
    if (!pattern) return out;
    return out.replace(pattern, (match, prefix: string, name: string, offset: number) => {
      const next = out[offset + match.length];
      const id = owners.get(name);
      if (!id || (next && !boundary.test(next))) return match;
      resolved = true;
      return `${prefix}<at id=${id}></at>`;
    });
  });

  return { text, resolved };
}

export function renderFeishuFinalCard(
  s: IMTurnSnapshot,
  rawAnswer: string,
  opts?: { mentions?: FeishuCardMention[] },
): FeishuCard {
  const effectiveAnswer = opts?.mentions?.length ? resolveFeishuCardMentions(rawAnswer, opts.mentions).text : rawAnswer;
  const answer = parseStructuredAnswer(redact(effectiveAnswer));
  const title = answer.title ? sanitizeDisplayTitle(answer.title, 120) : sanitizeDisplayTitle(s.title, 120);
  const color = colors[s.status];
  const b = new CardBuilder({ title, color, summary: answer.reminder ? sanitizeDisplayTitle(answer.reminder, 120) : title, widthMode: "fill" });
  const styles = { NOTE: "blue-50", TIP: "green-50", IMPORTANT: "purple-50", WARNING: "orange-50", CAUTION: "red-50" } as const;

  for (const block of answer.blocks) {
    if (block.kind === "markdown") {
      b.add(2, md(clip(block.text, FEISHU_CARD_MAX_BYTES)));
    } else if (block.kind === "details") {
      b.add(3, panel(`**${oneLine(block.title, 100)}**`, clip(block.text, 2500), "notation"));
    } else {
      b.add(2, tintedBox(styles[block.level], `**${block.level}**\n${clip(block.text, 1800)}`, "normal"));
    }
  }
  if (answer.options.length > 0) {
    b.add(0, {
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: answer.options.map((label, i) => ({
        tag: "column",
        width: "auto",
        elements: [button(label, { kind: "reply_option", sessionId: s.sessionId, label }, i === 0 ? "primary" : "default", { size: "small" })],
      })),
    });
  }
  const includeTerminalDetails = s.status !== "failed" && s.status !== "aborted";
  if (includeTerminalDetails && s.diffs.length) addDiffs(b, s.diffs.slice(-6));
  if (includeTerminalDetails && s.artifacts.length) {
    b.add(1, panel(`**Artifacts**  <font color='grey'>${s.artifacts.slice(-8).length}</font>`, s.artifacts.slice(-8).map(a => `${clip(a.label, 100)} · \`${clip(a.path, 400)}\``).join("\n"), "notation"));
  }
  const footer = [
    s.status,
    s.model && clip(s.model, 120),
    formatDuration(s.elapsedMs),
    `${s.toolCount} tools`,
    s.usage && `${(s.usage.inputTokens + s.usage.outputTokens).toLocaleString("en-US")} tokens`,
    formatContextWatermark(s.context),
    s.contextEdits > 0 ? `${s.contextEdits} prunes` : "",
  ].filter(Boolean).join(" · ");
  b.add(-1, { ...md(`<font color='grey'>${footer}</font>`, "notation"), element_id: finalElement });
  return b.build();
}

export function renderFeishuProviderOptInCard(candidates: ProviderOptInCandidate[], sessionId?: string): FeishuCard {
  const b = new CardBuilder({ title: "Enable local providers", color: "orange", widthMode: "default" });
  b.add(0, md("Review account access, usage costs and provider Terms of Service before enabling a provider.", "notation"));
  for (const c of candidates) {
    b.add(1, md(`**${clip(c.name, 100)}** · ${clip(c.source, 100)}\n${clip(c.risk ?? "", 300)}`, "notation"), button(`Enable ${c.name}`, { kind: "import_provider", sessionId, providerId: c.id }, "primary", { size: "small" }));
  }
  return b.build();
}

export interface PersonalSendCardState {
  draftId: string;
  mentions?: { id: string; name?: string }[];
  targetId: string;
  targetLabel?: string;
  text: string;
  replyTo?: string;
  replyInThread?: boolean;
  status: "pending" | "sent" | "allowlisted_sent" | "cancelled" | "superseded" | "failed";
  error?: string;
  messageId?: string;
}
export function renderFeishuPersonalSendCard(draft: PersonalSendCardState): FeishuCard {
  const builder = new CardBuilder({ title: "Send as me", color: draft.status === "pending" ? "orange" : "grey", widthMode: "default" });
  const lines = [draft.status, `To: ${draft.targetLabel ?? draft.targetId} (${draft.targetId})`];
  if (draft.mentions?.length) lines.push(`Mentions: ${draft.mentions.map(m => m.name ? `${m.name} (${m.id})` : m.id).join(", ")}`);
  if (draft.replyTo) lines.push(`Reply to: ${draft.replyTo}`);
  if (draft.replyInThread !== undefined) lines.push(`Reply in thread: ${draft.replyInThread}`);
  if (draft.messageId) lines.push(`Message ID: ${draft.messageId}`);
  if (draft.error) lines.push(clip(draft.error, 160));
  if (draft.status === "pending") {
    for (const [kind, label] of [["personal_send_once", "Send once"], ["personal_send_allowlist", "Always allow this recipient"], ["personal_send_cancel", "Cancel"]] as const) {
      builder.add(0, button(label, { onlyloops_action: kind, draftId: draft.draftId }, kind === "personal_send_once" ? "primary" : "default", { size: "small" }));
    }
  }
  const card = builder.build();
  card.body.elements.unshift({ tag: "div", text: { tag: "plain_text", content: redact([...lines, "", draft.text].join("\n")) } });
  if (bytes(card) > FEISHU_CARD_MAX_BYTES) throw new Error("Personal message exceeds the confirmation card budget");
  return card;
}

export interface FeishuWiringCardOptions {
  initialSetup?: boolean;
  /** @deprecated Use initialSetup with ephemeral delivery. Retains the restricted public form. */
  publicSetup?: boolean;
  chatId: string;
  mode: "offer" | "settings";
  binding: Pick<ChatBinding, "cwd" | "profile" | "requireMention" | "collaborators" | "sandboxMode" | "memoEnabled" | "model" | "reasoningEffort">;
  profiles: string[];
  /** Optional available model IDs to populate a dropdown when within Feishu option and size limits. */
  models?: string[];
  /** Optional deployment default model shown as hint when no per-chat override is set. */
  defaultModel?: string;
  /** Optional deployment default thinking effort shown alongside the "default" option. */
  defaultReasoningEffort?: ReasoningEffort;
  workspacePresets?: string[];
  originMessageId?: string;
  hasPendingMessage?: boolean;
  locale?: IMLocale | string;
}

export function renderFeishuThinkingCard(opts: ThinkingCardOptions): FeishuCard {
  return localizedWiringCard(opts.locale, msg => {
    const b = new CardBuilder({ title: msg.thinkingTitle, color: "blue", widthMode: "default" });
    for (const el of buildThinkingCardElements<Element>(opts, msg, { md, button })) b.add(0, el);
    return b.build();
  });
}

// Both renders use the same form layout. Only translate text leaves, never callback data,
// option values, or input defaults. Keep content for clients without native localization.
export function localizedWiringCard(locale: string | undefined, render: (msg: IMMessages) => FeishuCard): FeishuCard {
  const en = render(getIMMessages("en"));
  const zh = render(getIMMessages("zh-CN"));
  const fallback = resolveIMLocale(locale) === "zh-CN" ? zh : en;
  const card = structuredClone(fallback);
  card.config.locales = ["en_us", "zh_cn"];
  function translate(target: unknown, english: unknown, chinese: unknown) {
    const node = record(target), e = record(english), z = record(chinese);
    if (!node || !e || !z || node.tag !== e.tag || node.tag !== z.tag) return;
    if (typeof e.content === "string" && typeof z.content === "string" && e.content !== z.content) {
      node.i18n_content = { en_us: e.content, zh_cn: z.content };
    }
    for (const key of ["summary", "title", "text", "placeholder", "elements", "columns", "options"]) {
      const children = node[key], a = e[key], b = z[key];
      if (Array.isArray(children) && Array.isArray(a) && Array.isArray(b)) {
        if (children.length === a.length && children.length === b.length) {
          children.forEach((child, i) => translate(child, a[i], b[i]));
        }
      } else if (children) translate(children, a, b);
    }
  }
  translate(card.config, en.config, zh.config);
  translate(card.header, en.header, zh.header);
  translate(card.body, en.body, zh.body);
  return bytes(card) <= FEISHU_CARD_MAX_BYTES ? card : fallback;
}

export function renderFeishuWiringCard(opts: FeishuWiringCardOptions): FeishuCard {
  const modelChoices = uniqueModelOptions(opts.models, opts.binding.model);
  const maxDropdownModels = WIRING_MODEL_SELECT_MAX - 1;
  const canTryDropdown = modelChoices.length > 0 && modelChoices.length <= maxDropdownModels;
  if (canTryDropdown) {
    const dropdownCard = localizedWiringCard(opts.locale, msg => wiringForm(opts, msg, modelChoices, true));
    if (bytes(dropdownCard) <= FEISHU_CARD_MAX_BYTES) return dropdownCard;
  }
  return localizedWiringCard(opts.locale, msg => wiringForm(opts, msg, modelChoices, false));
}

function wiringForm(
  opts: FeishuWiringCardOptions,
  msg: IMMessages,
  modelChoices: string[],
  useModelDropdown: boolean,
): FeishuCard {
  const isOffer = opts.mode === "offer";
  const initialSetup = opts.initialSetup || opts.publicSetup;
  const setupTitle = opts.publicSetup ? msg.wiringPublicTitle : msg.wiringSetupTitle;
  const b = new CardBuilder({
    title: initialSetup ? setupTitle : isOffer ? msg.wiringOfferTitle : msg.wiringSettingsTitle,
    color: isOffer ? "orange" : "blue",
    widthMode: "default",
  });

  const introLines = [
    ...(initialSetup ? [] : [msg.wiringChatId(opts.chatId)]),
    isOffer
      ? opts.hasPendingMessage
        ? msg.wiringOfferIntroPending
        : msg.wiringOfferIntro
      : msg.wiringSettingsIntro,
  ];
  if (!initialSetup && opts.workspacePresets?.length) {
    introLines.push(msg.wiringWorkspacePresets(opts.workspacePresets.slice(0, 6).map((p) => `\`${clip(p, 120)}\``).join(" · ")));
  }
  b.add(0, md(introLines.join("\n"), "notation"));

  const profileChoices = [...new Set(["default", ...opts.profiles, ...(opts.binding.profile ? [opts.binding.profile] : [])])];
  const currentProfile = opts.binding.profile || "default";
  const humanCollaborators = opts.binding.collaborators.filter((id) => id.startsWith("ou_"));
  const botCollaborators = opts.binding.collaborators.filter((id) => !id.startsWith("ou_"));
  const sandboxMode: ChatSandboxMode = opts.binding.sandboxMode;

  const workspace: FormFieldEl[] = [
    md(msg.wiringWorkdirLabel, "notation"),
    {
      tag: "input",
      name: "cwd",
      width: "fill",
      default_value: redact(opts.binding.cwd),
      placeholder: plain(msg.wiringWorkdirPlaceholder),
    },
    md(msg.wiringProfileLabel, "notation"),
    {
      tag: "select_static",
      name: "profile",
      width: "fill",
      initial_option: currentProfile,
      placeholder: plain(msg.wiringProfilePlaceholder),
      options: profileChoices.slice(0, 30).map((name) => ({ text: plain(name), value: name })),
    },
  ];
  const formElements: FormFieldEl[] = [
    ...(initialSetup ? [] : workspace),
    ...buildWiringModelThinkingFields<FormFieldEl>(
      {
        model: opts.binding.model,
        reasoningEffort: opts.binding.reasoningEffort,
        defaultModel: opts.defaultModel,
        defaultReasoningEffort: opts.defaultReasoningEffort,
      },
      msg,
      modelChoices,
      useModelDropdown,
      { md, plain, clip },
    ),
    md(msg.wiringTriggerModeLabel, "notation"),
    {
      tag: "select_static",
      name: "require_mention",
      width: "fill",
      initial_option: opts.binding.requireMention ? "true" : "false",
      options: [
        { text: plain(msg.wiringTriggerMentionOnly), value: "true" },
        { text: plain(msg.wiringTriggerAll), value: "false" },
      ],
    },
    md(
      botCollaborators.length > 0
        ? `${msg.wiringCollaboratorsLabel}\n<font color='grey'>${msg.wiringCollaboratorsBotNote(botCollaborators.join(", "))}</font>`
        : msg.wiringCollaboratorsLabel,
      "notation",
    ),
    {
      tag: "multi_select_person",
      name: "collaborators",
      width: "fill",
      selected_values: humanCollaborators,
      placeholder: plain(msg.wiringCollaboratorsPlaceholder),
    },
    md(msg.wiringSandboxLabel, "notation"),
    {
      tag: "select_static",
      name: "sandbox_mode",
      width: "fill",
      initial_option: sandboxMode,
      options: [
        { text: plain(msg.wiringSandboxBestEffort), value: "best-effort" },
        { text: plain(msg.wiringSandboxOff), value: "off" },
        { text: plain(msg.wiringSandboxStrict), value: "strict" },
      ],
    },
    md(msg.wiringMemoLabel, "notation"),
    {
      tag: "select_static",
      name: "memo_enabled",
      width: "fill",
      initial_option: opts.binding.memoEnabled ? "true" : "false",
      options: [
        { text: plain(msg.wiringOptionEnabled), value: "true" },
        { text: plain(msg.wiringOptionDisabled), value: "false" },
      ],
    },
    {
      tag: "button",
      name: isOffer ? "wire_submit" : "wire_save",
      form_action_type: "submit",
      type: "primary",
      size: "small",
      text: plain(isOffer ? msg.wiringSubmitBtn : msg.wiringSaveBtn),
      behaviors: [
        {
          type: "callback",
          value: {
            kind: isOffer ? "wire_submit" : "wire_save",
            // Keep the original callback flag for existing listeners and their stricter setup checks.
            ...(initialSetup && { publicSetup: true }),
            chatId: opts.chatId,
            ...(opts.originMessageId ? { originMessageId: opts.originMessageId } : {}),
          },
        },
      ],
    },
  ];

  b.add(0, { tag: "form", name: "onlyloops_chat_wiring", elements: formElements });

  const actionColumns: ColumnEl[] = [];
  if (!isOffer) {
    actionColumns.push({
      tag: "column",
      width: "auto",
      elements: [button(msg.wiringUnwireBtn, { kind: "wire_unwire", chatId: opts.chatId }, "danger", { size: "small" })],
    });
  }
  actionColumns.push({
    tag: "column",
    width: "auto",
    elements: [
      button(
        isOffer ? msg.wiringNotNowBtn : msg.wiringCloseBtn,
        { kind: "wire_dismiss", chatId: opts.chatId, ...(opts.originMessageId ? { originMessageId: opts.originMessageId } : {}) },
        "default",
        { size: "small" },
      ),
    ],
  });
  b.add(0, { tag: "column_set", flex_mode: "flow", horizontal_spacing: "8px", columns: actionColumns });
  return b.build();
}

const record = (x: unknown): Record<string, unknown> | undefined => x !== null && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : undefined;
const string = (x: unknown) => typeof x === "string" && x.trim() ? x : undefined;
export function parseFeishuCardCallback(payload: unknown): IMCallbackAction | null {
  const root = record(payload);
  if (record(root?.header)?.event_type && record(root?.header)?.event_type !== "card.action.trigger") return null;
  const event = record(root?.event) ?? root;
  const action = record(event?.action);
  const v = record(action?.value);
  if (!v) return null;
  const sessionId = string(v.sessionId);
  const actorId = string(record(event?.operator)?.open_id) ?? string(event?.operator_id);
  const kind = v.onlyloops_action ?? v.kind;
  if (kind === "personal_send_once" || kind === "personal_send_allowlist" || kind === "personal_send_cancel") {
    const draftId = string(v.draftId);
    return draftId ? { kind, draftId, actorId } : null;
  }
  if (v.kind === "wire_submit" || v.kind === "wire_save" || v.kind === "wire_unwire" || v.kind === "wire_dismiss") {
    const chatId = string(v.chatId);
    const actual = string(record(event?.context)?.open_chat_id) ?? string(event?.chat_id);
    if (!chatId || (actual && actual !== chatId) || (v.publicSetup && !actual)) return null;
    const originMessageId = string(v.originMessageId);
    const cardMessageId =
      string(record(event?.context)?.open_message_id) ??
      string(event?.open_message_id) ??
      string(event?.message_id);
    const form = record(action?.form_value) ?? record(event?.form_value);
    return {
      kind: v.kind,
      ...(v.publicSetup === true && { publicSetup: true }),
      chatId,
      ...(originMessageId ? { originMessageId } : {}),
      ...(cardMessageId ? { cardMessageId } : {}),
      ...(form ? { form } : {}),
      actorId,
    };
  }
  if (v.kind === "import_provider") {
    const providerId = string(v.providerId);
    return providerId && (sessionId || v.sessionId === undefined) ? { kind: v.kind, providerId, sessionId, actorId } : null;
  }
  if (!sessionId) return null;
  switch (v.kind) {
    case "stop": return { kind: v.kind, sessionId, actorId };
    case "deny": case "approve": return string(v.requestId) ? { kind: v.kind, requestId: String(v.requestId), sessionId, actorId } : null;
    case "reply_option": return string(v.label) && (v.value === undefined || typeof v.value === "string") ? { kind: v.kind, label: String(v.label), value: v.value, sessionId, actorId } : null;
    case "pick_model": return string(v.model) ? { kind: v.kind, model: String(v.model), sessionId, actorId } : null;
    case "pick_thinking": return v.effort === "default" || isReasoningEffort(v.effort) ? { kind: v.kind, effort: v.effort, sessionId, actorId } : null;
    default: return null;
  }
}
