import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { runCases } from "./driver.mjs";
import { startHost } from "./host.mjs";

test("bridge delivers correlated cards, retains the marker and aborts only the active QA wait", { timeout: 5000 }, async t => {
  const signals = new EventEmitter();
  const records = [];
  const cards = new Map();
  const consumers = new Map();
  const env = { QA_CHAT_ID: "chat", QA_ACTOR_ID: "actor", QA_NONCE: "test-run", QA_BOT_PROFILE: "smoke-bot",
    QA_CANDIDATE_DIR: process.env.QA_CANDIDATE_DIR ?? process.cwd() };
  const stop = await startHost(env, {
    report(record) { records.push(record); signals.emit("record"); },
    spawnConsumer(command, args) {
      assert.equal(command, "lark-cli");
      assert.deepEqual(args.slice(3, 7), ["--as", "bot", "--profile", "smoke-bot"]);
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
        stderr: new PassThrough(), kill() { this.stdout.end(); this.stderr.end(); } });
      consumers.set(args[2], child);
      return child;
    },
    async runner(args, input) {
      assert.equal(args[args.indexOf("--as") + 1], "bot");
      assert.equal(args[args.indexOf("--profile") + 1], "smoke-bot");
      const body = JSON.parse(input);
      if (args[1] === "POST") {
        assert.equal(args[2], "/open-apis/im/v1/messages");
        assert.equal(body.receive_id, "chat");
        const id = `card-${cards.size + 1}`;
        cards.set(id, {
          message_id: id, chat_id: body.receive_id, msg_type: body.msg_type,
          sender: { id: "bot" }, body: { content: body.content },
        });
        return JSON.stringify({ data: { message_id: id } });
      }
      assert.equal(args[1], "PATCH");
      const id = args[2].split("/").at(-1);
      assert.ok(cards.has(id));
      cards.get(id).body.content = body.content;
      return "{}";
    },
  });
  t.after(stop);
  for (const [key, child] of consumers) child.stderr.write(`[event] ready event_key=${key}\n`);
  assert.deepEqual(records, [{ event: "ready" }]);
  let seq = 0;
  function send(content, extra = {}) {
    const message_id = `msg-${++seq}`;
    consumers.get("im.message.receive_v1").stdout.write(JSON.stringify({ chat_id: "chat", sender_id: "actor",
      sender_type: "user", message_type: "text", message_id, content, ...extra }) + "\n");
    return message_id;
  }
  send("QA stale remember wrong");
  send("QA test-run remember wrong", { chat_id: "other" });
  send("QA test-run remember wrong", { sender_id: "other" });
  send("QA test-run remember wrong", { thread_id: "thread" });
  send("/stop");
  const quotes = new Map();
  const passed = [];
  await runCases({
    nonce: "test-run", marker: "marker", bot: "bot", chat: "chat",
    host: {
      async wait(event, name) {
        while (true) {
          assert.ok(!records.some(r => r.event === "error"), "Host reported an error");
          const record = records.find(r => r.event === event && (!name || r.case === name));
          if (record) return record;
          await once(signals, "record");
        }
      },
    },
    async send(text, parent) {
      if (text === "/stop") {
        send(text, { chat_id: "other" });
        send(text, { sender_id: "other" });
        send(text, { thread_id: "thread" });
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(!records.some(r => r.event === "cancelled"));
      }
      const id = send(text, { reply_to: parent });
      if (parent) quotes.set(id, parent);
      return id;
    },
    async listCards() { return [...cards.values()]; },
    async read(id) {
      if (quotes.has(id)) return { parent_id: quotes.get(id) };
      assert.ok(cards.has(id), "Unknown bot message ID");
      return cards.get(id);
    },
    record(name) { passed.push(name); },
  });
  assert.equal(passed.length, 3);
  assert.equal(cards.size, 4);
  for (const record of records.filter(r => r.event === "final")) {
    assert.deepEqual(Object.keys(record).sort(), ["case", "event", "messageId", "sessionId"]);
  }
  assert.doesNotMatch(JSON.stringify(records), /marker|test-run|actor/);
});
