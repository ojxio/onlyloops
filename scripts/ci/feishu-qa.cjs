const watched = [
  /^src\/index\.ts$/,
  /^src\/core\//,
  /^src\/modules\/(?:protocol-im|peer-exchange|sandbox-guard|protocol-daemon)\//,
  /^tests\/(?:protocol-im|peer-exchange|kernel|sandbox-guard|protocol-daemon|protocols|transcript-tree)(?:[-./])/,
  /^scripts\/(?:feishu-smoke\/|ci\/feishu-qa(?:\.|-))/,
  /^\.github\/workflows\/feishu-qa(?:-run)?\.yml$/,
  /^(?:package\.json|pnpm-lock\.yaml|tsconfig\.json|vitest\.config\.ts)$/,
];
function relevant(path) {
  return watched.some(pattern => pattern.test(path));
}
const marker = '<!-- onlyloops-feishu-qa -->';

async function plan({ github, context, core }) {
  const { repo, payload, eventName } = context;
  const trusted = context.sha;
  let sha = trusted;
  let number = '';
  let run = true;
  if (eventName !== 'schedule') {
    const manual = eventName === 'issue_comment';
    number = manual ? payload.issue.number : payload.pull_request.number;
    const args = { ...repo, pull_number: number };
    const { data: pr } = await github.rest.pulls.get(args);
    if (pr.state !== 'open' || pr.base.ref !== payload.repository.default_branch || !pr.head.repo) return;
    sha = pr.head.sha;
    const fork = pr.head.repo.id !== payload.repository.id;
    // Keep fork events in the PR concurrency group so a new head cancels an older
    // run, while execute=false prevents any fork artifact from reaching the runner.
    if (fork) {
      for (const [key, value] of Object.entries({ trusted, sha, pr: number, run: false, execute: false })) {
        core.setOutput(key, String(value));
      }
      return;
    }
    if (manual) {
      const command = /^\/qa(?:\s+([0-9a-f]{40}))?$/.exec(payload.comment.body.trim());
      if (!command || ((fork || command[1]) && command[1] !== sha)) return;
      const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
        ...repo, username: payload.comment.user.login,
      });
      if (!['admin', 'maintain', 'write'].includes(data.permission)) return;
    } else {
      if (payload.pull_request.head.sha !== sha) return;
      run = false;
      if (!fork) {
        for await (const page of github.paginate.iterator(github.rest.pulls.listFiles, { ...args, per_page: 100 })) {
          run = page.data.some(file => relevant(file.filename) || relevant(file.previous_filename));
          if (run) break;
        }
        if (!run && pr.changed_files > 3000) core.warning('GitHub lists only 3000 changed files. Use /qa for a full smoke run.');
      }
      // A new ineligible head still cancels work queued for the previous SHA.
      if (!run && payload.action !== 'synchronize') return;
    }
  }
  for (const [key, value] of Object.entries({ trusted, sha, pr: number, run, execute: true })) core.setOutput(key, String(value));
}

// Reconstruct public prose from the trusted driver's finite report vocabulary.
const observations = [
  'Plain message: Exactly one final card from the QA bot echoed the fresh marker.',
  'Native reply: Quoted the first card without its marker; a distinct card recalled it in the same session.',
  'Stop and recover: Observed tool start, cancellation, an aborted card, then a successful ping in the same session.',
];
const failures = [
  /^(?:Missing (?:QA_(?:USER_PROFILE|BOT_PROFILE|CHAT_ID|ACTOR_ID|BOT_APP_ID|BOT_HOME|CANDIDATE_DIR))|QA user identity or app does not match the configured fixture)$/,
  /^(?:Could not start the candidate host|Event subscriber did not become ready|Candidate host exited|Host reported an infrastructure error|Candidate host reported failure)$/,
  /^QA user CLI failed during (?:auth status|api GET|im \+messages-(?:reply|send))$/,
  /^Timed out waiting for (?:remember|recall|wait|ping|started|cancelled)$/,
  /^(?:Missing final message\/session ID|Final card has the wrong type, room or author|Card did not reach the expected terminal state|Expected fixture answer missing)$/,
  /^(?:Expected exactly one final card echoing the marker|Reply did not quote the first card|Quote lost the session or reused its old card|Cancellation or recovery ran in another session)$/,
  /^(?:Incomplete message list in QA room|QA send returned no message ID|Feishu message readback unavailable|Malformed candidate output or failed assertion)$/,
];
const diagnostic = /^QA_DIAG (?:EVENT_STREAM_CLOSED|BOT_API_ERROR|HOST_START_FAILED)$/;
function publicRows(lines) {
  return [...new Set(lines.filter(line => typeof line === 'string' && (observations.includes(line) ||
    failures.some(pattern => pattern.test(line)) || diagnostic.test(line))))];
}
function reportEvidence(markdown, outcome) {
  const [header, ...lines] = markdown.split(/\r?\n/);
  if (header !== `**${outcome}**`) throw new Error('Driver report disagrees with exit status');
  return publicRows(lines.filter(line => line.startsWith('- ')).map(line => line.slice(2)));
}

async function publish({ github, context, core }, { sha, pr, outcome, evidence, build }) {
  const states = { PASS: 'success', FAIL: 'failure', INFRA_ERROR: 'error' };
  if (!Object.hasOwn(states, outcome)) throw new Error('Unknown smoke outcome');
  const url = `${context.serverUrl}/${context.repo.owner}/${context.repo.repo}/actions/runs/${context.runId}`;
  const args = { ...context.repo, issue_number: Number(pr) };
  await github.rest.repos.createCommitStatus({ ...context.repo, sha, state: states[outcome],
    context: 'qa/feishu-smoke', description: outcome, target_url: url });
  const rows = publicRows(JSON.parse(evidence || '[]'));
  const details = rows.filter(line => observations.includes(line));
  if (outcome !== 'PASS') {
    const failure = rows.find(line => failures.some(pattern => pattern.test(line)));
    const next = observations.find(line => !details.includes(line))?.split(':')[0];
    const stage = build === 'failure' ? 'Candidate build or artifact preparation' :
      !evidence ? 'Runner setup or driver report collection' :
      !details.length && outcome === 'INFRA_ERROR' ? 'Fixture setup or plain message' : next || 'Driver completion';
    details.push(`Failed step: ${stage}${failure ? ` — ${failure}` : ''}.`);
  }
  details.push(...rows.filter(line => diagnostic.test(line)));
  const summary = details.map(line => `\n- ${line}`).join('');
  const body = `${marker}\n**Feishu smoke QA** · **${outcome}**\n\nCommit \`${sha}\` · [Workflow run](${url})\n${summary}`;
  await core.summary.addRaw(body).write();
  if (!pr) return;
  const { data: current } = await github.rest.pulls.get({ ...context.repo, pull_number: Number(pr) });
  if (current.head.sha !== sha || current.state !== 'open') return;
  for await (const page of github.paginate.iterator(github.rest.issues.listComments, { ...args, per_page: 100 })) {
    const comment = page.data.find(c => c.user.login === 'github-actions[bot]' && c.body?.startsWith(marker));
    if (comment) {
      await github.rest.issues.updateComment({ ...context.repo, comment_id: comment.id, body });
      return;
    }
  }
  await github.rest.issues.createComment({ ...args, body });
}

module.exports = { plan, publish, reportEvidence };

if (require.main === module) {
  const fs = require('node:fs');
  const path = process.env.QA_REPORT_PATH;
  const stat = fs.lstatSync(path);
  if (!stat.isFile() || stat.size > 32768) throw new Error('Invalid smoke report');
  const evidence = reportEvidence(fs.readFileSync(path, 'utf8'), process.argv[2]);
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `evidence=${JSON.stringify(evidence)}\n`);
}
