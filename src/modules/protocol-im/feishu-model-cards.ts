import type { ReasoningEffort } from "../../core/types.js";
import type { IMCallbackAction } from "./primitives.js";
import { REASONING_EFFORTS, WIRING_DEFAULT_MODEL_VALUE } from "./feishu-wiring.js";
import type { IMMessages, IMLocale } from "./i18n.js";

export const WIRING_MODEL_SELECT_MAX = 100;

export interface ThinkingCardOptions {
  current?: ReasoningEffort;
  defaultEffort?: ReasoningEffort;
  sessionId: string;
  locale?: IMLocale | string;
}

export function thinkingOptionLabel(effort: ReasoningEffort, msg: IMMessages): string {
  switch (effort) {
    case "off": return msg.wiringThinkingOff;
    case "minimal": return msg.wiringThinkingMinimal;
    case "low": return msg.wiringThinkingLow;
    case "medium": return msg.wiringThinkingMedium;
    case "high": return msg.wiringThinkingHigh;
    case "xhigh": return msg.wiringThinkingXhigh;
  }
}

export function uniqueModelOptions(models: string[] | undefined, current: string | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  add(current);
  for (const model of models ?? []) add(model);
  return out;
}

export function buildWiringModelThinkingFields<TField>(
  opts: {
    model?: string;
    reasoningEffort?: ReasoningEffort;
    defaultModel?: string;
    defaultReasoningEffort?: ReasoningEffort;
  },
  msg: IMMessages,
  modelChoices: string[],
  useModelDropdown: boolean,
  helpers: {
    md(content: string, textSize?: "notation" | "normal"): TField;
    plain(content: string): { tag: "plain_text"; content: string };
    clip(text: string, limit: number): string;
  },
): TField[] {
  const maxDropdownModels = WIRING_MODEL_SELECT_MAX - 1;
  const modelLabel =
    !useModelDropdown && modelChoices.length > maxDropdownModels
      ? `${msg.wiringModelLabel}\n<font color='grey'>${msg.wiringModelDropdownHint(modelChoices.length, maxDropdownModels)}</font>`
      : !useModelDropdown && opts.defaultModel && !opts.model
        ? `${msg.wiringModelLabel}\n<font color='grey'>${msg.wiringModelCurrentHint(opts.defaultModel)}</font>`
        : msg.wiringModelLabel;
  const modelField = (
    useModelDropdown
      ? {
          tag: "select_static",
          name: "model",
          width: "fill",
          initial_option: opts.model?.trim() || WIRING_DEFAULT_MODEL_VALUE,
          placeholder: helpers.plain(msg.wiringModelPlaceholder),
          options: [
            { text: helpers.plain(msg.wiringModelDefaultOption(opts.defaultModel)), value: WIRING_DEFAULT_MODEL_VALUE },
            ...modelChoices.map((id) => ({ text: helpers.plain(helpers.clip(id, 100)), value: id })),
          ],
        }
      : {
          tag: "input",
          name: "model",
          width: "fill",
          default_value: opts.model ?? "",
          placeholder: helpers.plain(msg.wiringModelPlaceholder),
        }
  ) as TField;
  const thinkingField = {
    tag: "select_static",
    name: "reasoning_effort",
    width: "fill",
    initial_option: opts.reasoningEffort ?? "default",
    placeholder: helpers.plain(msg.wiringThinkingPlaceholder),
    options: [
      { text: helpers.plain(msg.wiringThinkingDefaultOption(opts.defaultReasoningEffort)), value: "default" },
      ...REASONING_EFFORTS.map((effort) => ({ text: helpers.plain(thinkingOptionLabel(effort, msg)), value: effort })),
    ],
  } as TField;
  return [
    helpers.md(modelLabel, "notation"),
    modelField,
    helpers.md(msg.wiringThinkingLabel, "notation"),
    thinkingField,
  ];
}

export function buildThinkingCardElements<TEl>(
  opts: ThinkingCardOptions,
  msg: IMMessages,
  helpers: {
    md(content: string, textSize?: "notation" | "normal"): TEl;
    button(
      label: string,
      value: IMCallbackAction,
      type: "default" | "primary",
      extra: { size: "small"; width: "fill" },
    ): TEl;
  },
): TEl[] {
  const valid = ["default", ...REASONING_EFFORTS].join(" | ");
  const effective = opts.current ?? (opts.defaultEffort ? `default (${opts.defaultEffort})` : "default");
  const choices: Array<{ value: ReasoningEffort | "default"; label: string }> = [
    { value: "default", label: msg.thinkingDefaultBtn(opts.defaultEffort) },
    ...REASONING_EFFORTS.map((effort) => ({ value: effort, label: thinkingOptionLabel(effort, msg) })),
  ];
  return [
    helpers.md(msg.thinkingCurrent(effective, valid), "notation"),
    ...choices.map((choice) => {
      const isActive = choice.value === "default" ? opts.current === undefined : opts.current === choice.value;
      return helpers.button(
        choice.label,
        { kind: "pick_thinking", sessionId: opts.sessionId, effort: choice.value },
        isActive ? "primary" : "default",
        { size: "small", width: "fill" },
      );
    }),
  ];
}

export function buildModelListItems<TEl>(
  opts: { current?: string; filter?: string; models: string[]; total: number; sessionId: string },
  helpers: {
    md(content: string, textSize?: "notation" | "normal"): TEl;
    button(label: string, value: IMCallbackAction, type: "default" | "primary", extra: { size: "small"; width: "fill" }): TEl;
    panel(title: string, content: string, textSize?: "notation" | "normal"): TEl;
    modelCode(model: string): string;
    oneLine(text: string, limit: number): string;
  },
): Array<{ priority: number; el: TEl }> {
  const current = opts.current ? helpers.modelCode(opts.current) : "(default)";
  const count = opts.models.length;
  const summary = opts.filter
    ? `Filter "${helpers.oneLine(opts.filter, 120)}" matched ${count} / ${opts.total} models`
    : `${opts.total} available models`;
  const items: Array<{ priority: number; el: TEl }> = [
    { priority: 0, el: helpers.md(`Current: ${current}\n<font color='grey'>${summary}</font>`, "notation") },
  ];
  if (count === 0) return items;
  if (count <= 8) {
    for (const model of opts.models) {
      items.push({
        priority: 0,
        el: helpers.button(helpers.oneLine(model, 64), { kind: "pick_model", sessionId: opts.sessionId, model }, "default", { size: "small", width: "fill" }),
      });
    }
    return items;
  }
  const groups = new Map<string, string[]>();
  for (const model of opts.models) {
    const slash = model.indexOf("/");
    const label = slash > 0 ? `${model.slice(0, slash)}/*` : "other";
    const list = groups.get(label) ?? [];
    list.push(model);
    groups.set(label, list);
  }
  const rows: string[] = [];
  for (const [label, groupItems] of groups) {
    rows.push(`**${label}**`);
    for (const item of groupItems) rows.push(`- ${helpers.modelCode(item)}`);
  }
  const body = rows.join("\n");
  items.push({
    priority: 1,
    el: count > 10
      ? helpers.panel(`**Available models**  <font color='grey'>${count} total · use /model &lt;filter&gt; to narrow</font>`, body, "notation")
      : helpers.md(body, "notation"),
  });
  return items;
}
