import type { FeishuHistoryPage } from "./feishu-openapi.js";
import { parsePeerMessage } from "./peer-message.js";

export function historyParams(type: "thread" | "chat", id: string, pageToken?: string) {
  return {
    container_id_type: type, container_id: id, page_size: 50, sort_type: "ByCreateTimeDesc",
    card_msg_content_type: "user_card_content", ...(pageToken ? { page_token: pageToken } : {}),
  };
}

export function parseHistoryPage(data: { has_more?: boolean; page_token?: string; items?: unknown[] }): FeishuHistoryPage {
  if (data.has_more && !data.page_token) throw new Error("Feishu history missing page token");
  return {
    items: (data.items ?? []).map(parsePeerMessage).filter(m => m !== undefined),
    next: data.has_more ? data.page_token : undefined,
  };
}
