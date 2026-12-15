import assert from 'node:assert/strict';
import test from 'node:test';
import { runCases } from './driver.mjs';

function scenario(overrides = {}, footer = status => `${status} · 1s`) {
  const nonce = 'run', marker = 'unique', bot = 'fixture-bot', chat = 'fixture-room';
  const replies = new Map();
  const evidence = [];
  const sessionId = 'shared';
  function card(id, text, status = 'done') {
    const body = { elements: [text, footer(status)].map(content => ({ tag: 'markdown', content })) };
    return { chat_id: chat, message_id: id, sender: { id: bot }, msg_type: 'interactive', body: { content: JSON.stringify({ body }) } };
  }
  async function send(text, parent) {
    if (text === `QA ${nonce} remember ${marker}`) replies.set('remember', card('remember', marker));
    if (text === `QA ${nonce} recall`) {
      replies.set('question', { parent_id: parent });
      replies.set('recall', card('recall', marker));
      return 'question';
    }
    if (text === '/stop') replies.set('wait', card('wait', 'Stopped', 'aborted'));
    if (text === `QA ${nonce} ping`) replies.set('ping', card('ping', `pong ${nonce}`));
  }
  const host = { wait: async (_, name) => ({ sessionId, messageId: name }) };
  const fixture = { nonce, marker, bot, chat, host, send, read: async id => replies.get(id),
    listCards: async () => [...replies.values()], record: name => evidence.push(name) };
  return { run: () => runCases({ ...fixture, ...overrides }), evidence };
}

test('requires native quote readback, final bot cards, cancellation and recovery', async () => {
  const { run, evidence } = scenario();
  await run();
  assert.deepEqual(evidence, ['Plain message', 'Native reply', 'Stop and recover']);
});

test('an absent final card in the server list fails the case', async () => {
  const { run } = scenario({ listCards: async () => [] });
  await assert.rejects(run(), /exactly one final card/);
});

test('a second final card from a different session fails the case', async () => {
  const { run } = scenario({ host: { wait: async (_, name) => ({ messageId: name, sessionId: name }) } });
  await assert.rejects(run(), /lost the session/);
});

test('recognizes styled terminal footers for completion and cancellation', async () => {
  await scenario({}, status => `<font color='grey'>${status} · 1s</font>`).run();
});

test('a terminal-looking answer cannot mask an unfinished footer', async () => {
  const { run } = scenario({ read: async () => ({
    msg_type: 'interactive', chat_id: 'fixture-room', sender: { id: 'fixture-bot' },
    body: { content: JSON.stringify({ body: { elements: [
      { tag: 'markdown', content: 'done · unique' }, { tag: 'markdown', content: 'running · 1s' },
    ] } }) },
  }) });
  await assert.rejects(run(), /expected terminal state/);
});
