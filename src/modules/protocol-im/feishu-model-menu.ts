import { renderFeishuModelListCard, renderFeishuNoticeCard, type FeishuCard } from "./feishu-cards.js";

export async function runFeishuModelCommand(deps: {
  sessionId: string;
  rawArg: string;
  anchor?: string;
  current?: string;
  listModels?: (sessionId: string) => string[] | Promise<string[]>;
  selectModel: (model: string) => void;
  send: (card: FeishuCard, anchor?: string) => Promise<unknown>;
}): Promise<void> {
  const query = deps.rawArg.trim();
  if (!deps.listModels) {
    if (!query) {
      await deps.send(
        renderFeishuNoticeCard(
          `Current model: \`${deps.current ?? "(auto)"}\`\nUse \`/model <model-id>\` to switch.`,
          { title: "Model", color: "blue" },
        ),
        deps.anchor,
      );
      return;
    }
    deps.selectModel(query);
    return;
  }
  const all = await deps.listModels(deps.sessionId);
  if (!query) {
    await deps.send(
      renderFeishuModelListCard({ current: deps.current, models: all, total: all.length, sessionId: deps.sessionId }),
      deps.anchor,
    );
    return;
  }
  const lower = query.toLowerCase();
  const exact = all.find((m) => m.toLowerCase() === lower);
  if (exact) {
    deps.selectModel(exact);
    await deps.send(
      renderFeishuNoticeCard(`Switched model to \`${exact}\` for this chat.`, { title: "Model updated", color: "green" }),
      deps.anchor,
    );
    return;
  }
  const matches = all.filter((m) => m.toLowerCase().includes(lower));
  if (matches.length === 1) {
    deps.selectModel(matches[0]!);
    await deps.send(
      renderFeishuNoticeCard(`Switched model to \`${matches[0]!}\` for this chat.`, { title: "Model updated", color: "green" }),
      deps.anchor,
    );
    return;
  }
  if (matches.length > 1) {
    await deps.send(
      renderFeishuModelListCard({ current: deps.current, filter: query, models: matches, total: all.length, sessionId: deps.sessionId }),
      deps.anchor,
    );
    return;
  }
  await deps.send(
    renderFeishuNoticeCard(
      `No models matching \`${query}\` (${all.length} available). Send \`/model\` to view all.`,
      { title: "Model not found", color: "orange" },
    ),
    deps.anchor,
  );
}
