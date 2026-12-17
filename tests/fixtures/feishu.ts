import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { vi } from "vitest";

type Group = { chat_id: string; name: string };

export function fakeFeishu(pages: Group[][] = []) {
  const streams = new Map<string, PassThrough>();
  function emit(key: string, event: object) {
    const stream = streams.get(key);
    if (!stream) throw Error(`No subscriber for ${key}`);
    stream.write(JSON.stringify(event) + "\n");
  }
  const bot = {
    sendEphemeralCard: vi.fn(async (_chat: string, _owner: string, _card: unknown) => "om_card"),
    sendCard: vi.fn(async (_chat: string, _card: unknown) => "om_card"),
    listBotChats: vi.fn(async (_limit: number, cursor?: string) => {
      const index = Number(cursor ?? 0);
      const more = index + 1 < pages.length;
      return { items: pages[index] ?? [], has_more: more, page_token: more ? String(index + 1) : undefined };
    }),
  };
  return {
    bot,
    spawn(_command: string, args: string[]) {
      const stdout = new PassThrough();
      const key = args[2];
      if (!key) throw Error("Missing event key");
      streams.set(key, stdout);
      return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout, stderr: new PassThrough(), kill: vi.fn() }) as unknown as ChildProcessWithoutNullStreams;
    },
    message: (event: object) => emit("im.message.receive_v1", event),
    card: (event: object) => emit("card.action.trigger", event),
  };
}
