const { test } = require('node:test');
const assert = require('node:assert/strict');
const { plan, publish, reportEvidence } = require('./feishu-qa.cjs');

const sha = 'a'.repeat(40);
const trusted = 'b'.repeat(40);
async function resolvePlan({ body, fork = false, file = 'README.md', previous, permission = 'write', head = sha, eventSha = head, action = 'synchronize' } = {}) {
  const pr = { number: 7, state: 'open', changed_files: 1, base: { ref: 'main' }, head: { sha: head, repo: { id: fork ? 2 : 1 } } };
  const outputs = {};
  await plan({
    github: {
      rest: { pulls: { get: async () => ({ data: pr }) }, repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission } }) } },
      paginate: { async *iterator() { yield { data: [{ filename: file, previous_filename: previous }] }; } },
    },
    context: { sha: trusted, eventName: body ? 'issue_comment' : 'pull_request_target', payload: {
      repository: { default_branch: 'main', id: 1 }, action, pull_request: { number: 7, head: { sha: eventSha } },
      issue: { number: 7 }, comment: { body, user: { login: 'reviewer' } },
    } },
    core: { setOutput(key, value) { outputs[key] = value; } },
  });
  return outputs;
}
test('path selection includes the smoke dependencies, their tests, build inputs and renames', async () => {
  for (const file of ['src/index.ts', 'src/core/kernel.ts', 'src/modules/protocol-im/adapter.ts', 'src/modules/peer-exchange/index.ts',
    'src/modules/protocol-daemon/index.ts', 'src/modules/sandbox-guard/guard.ts', 'tests/protocols.test.ts',
    'tests/kernel-e2e.test.ts', 'tests/sandbox-guard.test.ts', 'tests/peer-exchange.test.ts', 'tests/protocol-im.test.ts',
    'scripts/feishu-smoke/driver.mjs', 'scripts/ci/feishu-qa.cjs', 'pnpm-lock.yaml', 'tsconfig.json', 'package.json']) {
    assert.equal((await resolvePlan({ file })).run, 'true', file);
  }
  assert.equal((await resolvePlan({ previous: 'src/modules/protocol-im/old.ts' })).run, 'true');
  for (const file of ['README.md', 'src/modules/discovery-router/router.ts', 'src/modules/meter-xray/index.ts',
    'tests/discovery-router.test.ts', 'tests/transport-meter.test.ts']) {
    assert.deepEqual(await resolvePlan({ file, action: 'opened' }), {}, file);
    assert.equal((await resolvePlan({ file })).run, 'false', file);
  }
});
test('never authorizes fork artifacts for the self-hosted smoke runner', async () => {
  const head = 'c'.repeat(40);
  assert.deepEqual(await resolvePlan({ fork: true, body: `/qa ${sha}` }), { trusted, sha, pr: '7', run: 'false', execute: 'false' });
  assert.deepEqual(await resolvePlan({ fork: true, head, file: 'src/core/kernel.ts' }), { trusted, sha: head, pr: '7', run: 'false', execute: 'false' });
  assert.deepEqual(await resolvePlan({ fork: true, head, body: `/qa ${head}` }), { trusted, sha: head, pr: '7', run: 'false', execute: 'false' });
  assert.deepEqual(await resolvePlan({ head, eventSha: sha }), {});
});
test('same-repository authorization requires an exact current SHA', async () => {
  assert.equal((await resolvePlan({ file: 'src/core/kernel.ts' })).run, 'true');
  for (const body of [`/qa ${trusted}`, `/qa ${sha} extra`]) assert.deepEqual(await resolvePlan({ body }), {});
  assert.deepEqual(await resolvePlan({ body: `/qa ${sha}`, permission: 'read' }), {});
  const expected = { run: 'true', execute: 'true', pr: '7', trusted, sha };
  assert.deepEqual(await resolvePlan({ body: `/qa ${sha}` }), expected);
  assert.deepEqual(await resolvePlan({ body: '/qa' }), expected);
});
test('daily run uses the default branch snapshot', async () => {
  const outputs = {};
  await plan({ context: { eventName: 'schedule', sha: trusted }, core: { setOutput(k, v) { outputs[k] = v; } } });
  assert.deepEqual(outputs, { run: 'true', execute: 'true', pr: '', trusted, sha: trusted });
});
test('publishes observations and failed steps once per PR, with independent per-SHA states', async () => {
  const plain = 'Plain message: Exactly one final card from the QA bot echoed the fresh marker.';
  const native = 'Native reply: Quoted the first card without its marker; a distinct card recalled it in the same session.';
  const stop = 'Stop and recover: Observed tool start, cancellation, an aborted card, then a successful ping in the same session.';
  const markdown = `**FAIL**\n\n- ${plain}\n- Reply did not quote the first card\n- Native reply: private\n- QA_DIAG BOT_API_ERROR`;
  const rows = reportEvidence(markdown, 'FAIL');
  assert.deepEqual(rows, [plain, 'Reply did not quote the first card', 'QA_DIAG BOT_API_ERROR']);
  assert.throws(() => reportEvidence(markdown, 'PASS'), /exit status/);
  const statuses = [], updates = [], creates = [];
  let head = sha;
  const api = {
    context: { repo: { owner: 'owner', repo: 'repo' }, runId: 10, serverUrl: 'https://github.com' },
    core: { summary: { addRaw() { return this; }, write() {} } },
    github: { rest: {
      repos: { createCommitStatus: args => statuses.push(args) },
      pulls: { get: () => ({ data: { head: { sha: head }, state: 'open' } }) },
      issues: { updateComment: args => updates.push(args), createComment: args => creates.push(args) },
    }, paginate: { async *iterator() { yield { data: [
      { user: { login: 'someone' }, body: '<!-- onlyloops-feishu-qa -->', id: 1 },
      ...creates.map(c => ({ user: { login: 'github-actions[bot]' }, body: c.body, id: 2 })),
    ] }; } } },
  };
  const send = (commit, outcome, evidence) => publish(api, {
    sha: commit, pr: '7', outcome, evidence: JSON.stringify([...evidence, 'private']),
  });
  await send(sha, 'FAIL', rows);
  assert.ok(creates[0].body.includes(plain));
  assert.match(creates[0].body, /Failed step: Native reply — Reply did not quote the first card/);
  head = 'c'.repeat(40);
  await send(head, 'INFRA_ERROR', reportEvidence('**INFRA_ERROR**\n- Missing QA_USER_PROFILE', 'INFRA_ERROR'));
  assert.match(updates[0].body, /Failed step: .*Missing QA_USER_PROFILE/);
  await send(head, 'PASS', reportEvidence(`**PASS**\n- ${plain}\n- ${native}\n- ${stop}`, 'PASS'));
  for (const observation of [plain, native, stop]) assert.ok(updates[1].body.includes(observation));
  await send(sha, 'FAIL', rows); // A previous head finishing late cannot overwrite the current comment.
  assert.deepEqual(statuses.map(s => [s.sha, s.state]), [[sha, 'failure'], [head, 'error'], [head, 'success'], [sha, 'failure']]);
  assert.equal(creates.length, 1);
  assert.deepEqual(updates.map(c => c.comment_id), [2, 2]);
  for (const comment of [...creates, ...updates]) assert.doesNotMatch(comment.body, /private/);
});
