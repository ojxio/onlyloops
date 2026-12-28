// Schema 2.0 element IDs survive layout changes without depending on translated labels.
export const progressElement = "onlyloops_progress";
export const finalElement = "onlyloops_final";

type Node = Record<string, unknown>;
const node = (value: unknown): Node => value && typeof value === "object" ? value as Node : {};
const string = (value: unknown) => typeof value === "string" ? value : "";

function label(value: unknown): string {
  const { tag, content } = node(value);
  if (tag && tag !== "plain_text" && tag !== "lark_md" && tag !== "markdown") return "";
  return string(value) || string(content);
}

function stopButton(button: Node) {
  if (button.tag !== "button") return false;
  return node(button.value).kind === "stop" || (Array.isArray(button.behaviors) && button.behaviors.some(item => {
    const behavior = node(item);
    return behavior.type === "callback" && node(behavior.value).kind === "stop";
  }));
}

/** Only traverse documented layout slots. Never descend into interactive components for text. */
export function readCard(card: Node) {
  const lines: string[] = [];
  let progress = false, final = false;
  function visit(elements: unknown, depth: number) {
    if (!Array.isArray(elements) || depth > 16) return;
    for (const item of elements) {
      // OpenAPI can flatten the card into rows of rich-text nodes.
      if (Array.isArray(item)) { visit(item, depth + 1); continue; }
      const el = node(item);
      switch (el.tag) {
        case "markdown":
          if (el.element_id === finalElement) { final = true; break; }
          if (el.element_id === progressElement) { progress = true; break; }
          lines.push(string(el.content));
          break;
        case "plain_text": case "lark_md": lines.push(string(el.content)); break;
        case "text": case "a": lines.push(string(el.text)); break;
        case "div": lines.push(label(el.text)); break;
        case "column_set": visit(el.columns, depth + 1); break;
        case "column": case "collapsible_panel": visit(el.elements, depth + 1); break;
        case "button": progress ||= stopButton(el); break;
        case "action":
          progress ||= Array.isArray(el.actions) && el.actions.some(action => stopButton(node(action)));
          break;
      }
    }
  }
  const body = node(card.body);
  const localized = node(card.i18n_elements);
  lines.push(label(node(card.header).title) || label(card.title));
  visit(body.elements ?? card.elements ?? localized.zh_cn ?? localized.en_us, 0);
  return { text: lines.filter(Boolean).join("\n"), progress: progress && !final, final };
}

/** Exact trimmed final-reply sentinel indicating Feishu outbound delivery should be skipped. */
export const FEISHU_NO_REPLY_TOKEN = "NO_REPLY";

/** Return true only when the final assistant text equals `FEISHU_NO_REPLY_TOKEN` after trimming. */
export function isFeishuNoReply(text: string): boolean {
  return text.trim() === FEISHU_NO_REPLY_TOKEN;
}
