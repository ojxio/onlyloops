import { LarkCliMessenger } from "./modules/protocol-im/lark-cli.js";
import { renderFeishuWiringCard } from "./modules/protocol-im/feishu-cards.js";
import { CliError } from "./ui/result.js";

type Group = { chat_id: string; name: string };
type Messenger = Pick<LarkCliMessenger, "listBotChats" | "sendEphemeralCard">;
const chatId = /^oc_[\w-]+$/;

// Bound both response size and API work. A filtered page can be empty with another page available.
export async function groupPage(bot: Messenger, query = "", limit = 10, cursor?: string) {
  const page = await bot.listBotChats(limit, cursor);
  if (!Array.isArray(page?.items)) throw new Error("Invalid chat list response");
  const items: Group[] = [];
  for (const item of page.items.slice(0, limit)) {
    if (!chatId.test(item?.chat_id) || typeof item.name !== "string" || item.chat_mode === "p2p") continue;
    if (item.name.toLowerCase().includes(query.trim().toLowerCase())) items.push({ chat_id: item.chat_id, name: item.name });
  }
  const next = page.has_more ? page.page_token : null;
  if (page.has_more && (typeof next !== "string" || !next || next === cursor)) throw new Error("Invalid chat cursor");
  return { items, total: !cursor && !next ? items.length : null, next_cursor: next as string | null, truncated: !!next };
}

export async function resolveGroups(bot: Messenger, targets: string[], search: string) {
  const ids = new Set<string>();
  let page: Awaited<ReturnType<typeof groupPage>> | undefined;
  for (const target of targets) {
    if (chatId.test(target)) ids.add(target);
    else {
      page ??= await groupPage(bot, "", 100);
      const matches = page.items.filter(g => g.name === target);
      if (matches.length !== 1 || page.truncated) {
        throw new CliError("feishu_chat_not_found", 3, [{ message: "Cannot identify one group. Search and select its chat ID." }], [search]);
      }
      ids.add(matches[0]!.chat_id);
    }
  }
  return [...ids];
}

export async function chooseGroups(bot: Messenger, prompt: (question: string) => Promise<string>) {
  const selected = new Set<string>();
  let query = await prompt("Group name (Enter for recent groups): ");
  let page = await groupPage(bot, query);
  while (true) {
    page.items.forEach((item, i) => console.error(`${i + 1}. ${item.name.replace(/[\p{Cc}\p{Cf}]/gu, " ")}`));
    const answer = await prompt(`${selected.size}/5 selected. Numbers separated by commas, n next, s search, y send, Enter cancel: `);
    if (!answer) return [];
    if (answer === "y" && selected.size) return [...selected];
    if (answer === "s") {
      query = await prompt("Group name: ");
      page = await groupPage(bot, query);
    } else if (answer === "n" && page.next_cursor) {
      page = await groupPage(bot, query, 10, page.next_cursor);
    }
    else {
      const choices = answer.split(/[, ]+/).map(n => page.items[Number(n) - 1]);
      if (choices.some(item => !item)) { console.error("Choose a listed number or another search."); continue; }
      const updated = new Set([...selected, ...choices.map(item => item!.chat_id)]);
      if (updated.size > 5) { console.error("Select at most five groups."); continue; }
      for (const id of updated) selected.add(id);
    }
  }
}

export async function sendSetupCards(bot: Messenger, ids: string[], owner: string | undefined, json: boolean) {
  if (!ids.length) return;
  if (!owner) throw new Error("Private setup cards require an owner open_id");
  for (const id of ids) {
    const card = renderFeishuWiringCard({ chatId: id, mode: "offer", initialSetup: true, profiles: [],
      binding: { cwd: "", collaborators: [], requireMention: true, sandboxMode: "best-effort" } });
    const message_id = await bot.sendEphemeralCard(id, owner, card);
    if (json) console.log(JSON.stringify({ event: "setup_card_sent", chat_id: id, message_id }));
  }
  if (!json) console.log(`Sent ${ids.length} private setup card(s). An owner must confirm in Feishu.`);
}
