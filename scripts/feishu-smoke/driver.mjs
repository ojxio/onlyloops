import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const exec = promisify(execFile);
class InfraError extends Error {}
class CaseFailure extends Error {}

function required(name) {
  if (!process.env[name]) throw new InfraError(`Missing ${name}`);
  return process.env[name];
}

async function cli(profile, args) {
  try {
    const { stdout } = await exec('lark-cli', [...args, '--profile', profile], { timeout: 15_000, maxBuffer: 1024 * 1024 });
    const result = JSON.parse(stdout);
    if (result.ok === false) throw new Error();
    return result.data ?? result;
  } catch {
    // Raw CLI errors can contain chat content and authorization links.
    throw new InfraError(`QA user CLI failed during ${args.slice(0, 2).join(' ')}`);
  }
}

function startHost(profile, nonce, actor, chat) {
  const botHome = required('QA_BOT_HOME');
  const candidate = resolve(required('QA_CANDIDATE_DIR'));
  const child = spawn(process.execPath, [fileURLToPath(new URL('host.mjs', import.meta.url))], {
    cwd: candidate, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: botHome, QA_BOT_PROFILE: profile, QA_ACTOR_ID: actor,
      QA_CHAT_ID: chat, QA_CANDIDATE_DIR: candidate, QA_NONCE: nonce },
  });
  const pending = [];
  let failure;
  const diagnostics = [];
  // Only publish diagnostic codes emitted by the trusted harness; never echo candidate stderr.
  createInterface({ input: child.stderr }).on('line', line => {
    if (/^QA_DIAG (EVENT_STREAM_CLOSED|BOT_API_ERROR|HOST_START_FAILED)$/.test(line)) {
      diagnostics.push(line);
      if (diagnostics.length > 4) diagnostics.shift();
    }
  });
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const event = JSON.parse(line);
      if (event.event === 'error') failure = event.kind === 'FAIL' ? new CaseFailure('Candidate host reported failure') : new InfraError('Host reported an infrastructure error');
      else if (pending.length < 150) pending.push(event);
    } catch { /* Ignore non-protocol output. */ }
  });
  child.on('error', () => { failure = new InfraError('Could not start the candidate host'); });
  child.on('exit', () => { failure ??= new InfraError('Candidate host exited'); });
  function signal(sig) {
    if (!child.pid) return;
    try { process.kill(-child.pid, sig); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  const abort = () => { signal('SIGKILL'); process.exit(2); };
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  return {
    diagnostics,
    async wait(event, scenario) {
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        if (failure) throw failure;
        const i = pending.findIndex(v => v.event === event && (!scenario || v.case === scenario));
        if (i >= 0) return pending.splice(i, 1)[0];
        await sleep(100);
      }
      if (event === 'ready') throw new InfraError('Event subscriber did not become ready');
      throw new CaseFailure(`Timed out waiting for ${scenario ?? event}`);
    },
    async close() {
      signal('SIGTERM');
      await sleep(350);
      signal('SIGKILL');
      process.off('SIGINT', abort);
      process.off('SIGTERM', abort);
    },
  };
}

function markdownBlocks(message) {
  return (JSON.parse(message.body.content).body?.elements ?? []).filter(e => e.tag === 'markdown').map(e => e.content);
}

function hasTerminalStatus(blocks, status) {
  // Only the footer reports delivery state. Older cards used plain text.
  const footer = blocks.at(-1)?.trim() ?? '';
  const plain = footer.replace(/^<font\s+color=['"]grey['"]>([\s\S]*)<\/font>$/i, '$1');
  return plain.startsWith(`${status} ·`);
}

export async function runCases({ nonce, marker, host, send, read, listCards, bot, chat, record }) {
  const text = command => `QA ${nonce} ${command}`;
  async function final(name, expectedStatus, answer) {
    const evt = await host.wait('final', name);
    assert.ok(evt.messageId && evt.sessionId, 'Missing final message/session ID');
    const message = await read(evt.messageId);
    assert.ok(message.msg_type === 'interactive' && message.chat_id === chat && message.sender?.id === bot, 'Final card has the wrong type, room or author');
    const prose = markdownBlocks(message);
    assert.ok(hasTerminalStatus(prose, expectedStatus), 'Card did not reach the expected terminal state');
    if (answer) assert.ok(prose.some(s => s.includes(answer)), 'Expected fixture answer missing');
    return evt;
  }
  await send(text(`remember ${marker}`));
  const first = await final('remember', 'done', marker);
  const matching = (await listCards()).filter(m => m.msg_type === 'interactive' && m.sender?.id === bot && markdownBlocks(m).some(s => s.includes(marker)) && hasTerminalStatus(markdownBlocks(m), 'done'));
  assert.ok(matching.length === 1 && matching[0].message_id === first.messageId, 'Expected exactly one final card echoing the marker');
  record('Plain message', 'Exactly one final card from the QA bot echoed the fresh marker.');
  const quoteId = await send(text('recall'), first.messageId);
  const quote = await read(quoteId);
  assert.ok(quote.parent_id === first.messageId, 'Reply did not quote the first card');
  const recalled = await final('recall', 'done', marker);
  assert.ok(recalled.sessionId === first.sessionId && recalled.messageId !== first.messageId, 'Quote lost the session or reused its old card');
  record('Native reply', 'Quoted the first card without its marker; a distinct card recalled it in the same session.');
  await send(text('wait'));
  const started = await host.wait('started');
  await send('/stop');
  const cancelled = await host.wait('cancelled');
  const stopped = await final('wait', 'aborted');
  await send(text('ping'));
  const ping = await final('ping', 'done', `pong ${nonce}`);
  assert.ok([started, cancelled, stopped, ping].every(e => e.sessionId === first.sessionId), 'Cancellation or recovery ran in another session');
  record('Stop and recover', 'Observed tool start, cancellation, an aborted card, then a successful ping in the same session.');
}

async function main() {
  let host;
  const rows = [];
  let verdict = 'PASS';
  try {
    const profile = required('QA_USER_PROFILE');
    const botProfile = required('QA_BOT_PROFILE');
    const chat = required('QA_CHAT_ID');
    const actor = required('QA_ACTOR_ID');
    const bot = required('QA_BOT_APP_ID');
    const identity = await cli(profile, ['auth', 'status', '--json']);
    if (identity.identities?.user?.openId !== actor || identity.appId !== bot) throw new InfraError('QA user identity or app does not match the configured fixture');
    const nonce = randomUUID();
    host = startHost(botProfile, nonce, actor, chat);
    await host.wait('ready');
    const startTime = String(Math.floor(Date.now() / 1000) - 5);
    async function listCards() {
      const params = { container_id_type: 'chat', container_id: chat, start_time: startTime,
        sort_type: 'ByCreateTimeDesc', page_size: 50, card_msg_content_type: 'user_card_content' };
      const data = await cli(profile, ['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(params), '--as', 'user']);
      if (!Array.isArray(data.items) || data.has_more) throw new InfraError('Incomplete message list in QA room');
      return data.items;
    }
    async function send(text, parent) {
      const command = parent ? ['+messages-reply', '--message-id', parent] : ['+messages-send', '--chat-id', chat];
      const result = await cli(profile, ['im', ...command, '--as', 'user', '--text', text, '--idempotency-key', randomUUID()]);
      if (!result.message_id) throw new InfraError('QA send returned no message ID');
      return result.message_id;
    }
    async function read(id) {
      const data = await cli(profile, ['api', 'GET', `/open-apis/im/v1/messages/${encodeURIComponent(id)}`, '--params', '{"card_msg_content_type":"user_card_content"}', '--as', 'user']);
      if (!data.items?.[0]) throw new InfraError('Feishu message readback unavailable');
      return data.items[0];
    }
    await runCases({ nonce, marker: randomUUID(), host, send, read, listCards, bot, chat, record: (name, evidence) => rows.push(`- ${name}: ${evidence}`) });
  } catch (error) {
    verdict = error instanceof InfraError ? 'INFRA_ERROR' : 'FAIL';
    rows.push(`- ${error instanceof InfraError || error instanceof CaseFailure || error instanceof assert.AssertionError ? error.message : 'Malformed candidate output or failed assertion'}`);
    if (host?.diagnostics.length) rows.push(...host.diagnostics.map(code => `- ${code}`));
  } finally { if (host) await host.close(); }
  const report = `**${verdict}**\n\n${rows.join('\n')}\n`;
  if (process.env.QA_REPORT_PATH) await writeFile(process.env.QA_REPORT_PATH, report);
  process.stdout.write(report);
  process.exitCode = { PASS: 0, FAIL: 1, INFRA_ERROR: 2 }[verdict];
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
