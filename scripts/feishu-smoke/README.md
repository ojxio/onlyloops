# Feishu PR smoke checks

Contributors use the PR status, its workflow link and the bot's single updated comment. They do not need a Feishu account or access to the QA room. Offline `onlyloops-gate` still runs for every PR.

When enabled, relevant same-repository changes run automatically; see `scripts/ci/feishu-qa.cjs` for the path list. A collaborator with write access can comment `/qa` to cover indirect changes or retry an infrastructure failure. Forks run offline CI only. The smoke workflow never loads fork JavaScript on the self-hosted runner, even after a maintainer comment, because the runner boundary cannot trust an imported fork bundle. Approval does not carry to another commit. One runner serializes access to the room. Superseded runs for the same PR are cancelled, and the daily check exercises the default branch.

The consumer build runs on GitHub. The QA host loads the candidate's compiled library and wires its real Feishu event source, bridge and messenger to a deterministic model fixture. The driver uses a dedicated test account. It waits for the subscriptions and observes the following through real messages:

| Case | Expected observation |
| --- | --- |
| Plain message | A unique marker sent by the QA account appears in exactly one final card authored by the QA bot. |
| Native reply | A main-timeline quote references the first card. Its question omits the marker; another final card recalls it in the same session. |
| Stop and recover | After the wait starts, `/stop` cancels it and produces an aborted card. A subsequent ping succeeds in the same session. |

The driver returns `0` for `PASS`, `1` for `FAIL` and `2` for `INFRA_ERROR`. The report contains fixed case descriptions and diagnostic codes. A missing credential or a broken event subscription cannot produce a passing result.

## Bring up a runner

1. Provision one dedicated repository runner with Node 22+, `lark-cli` and working Linux `bwrap` user namespaces. Use a test-only OS account; the candidate and driver execute as the same OS user. Keep production credentials off that machine. Configure only one runner with the `onlyloops-qa` label. In repository Actions settings, require maintainer approval for fork workflows that can target the runner; the runner label alone is not an access boundary.
2. In one dedicated private group, add a QA bot with message read/send/update access and a QA user. Enable the bot's long-connection events `im.message.receive_v1` and `card.action.trigger` and permission to receive group messages without an @mention. Configure a bot-only CLI home and authorize the separate QA user profile under the same application to read and send group messages. No default user profile is selected implicitly.
3. Set the runner environment below and run a local canary before enabling dispatch. Keep deployment identifiers and credentials out of git.

| Variable | Value on the QA runner |
| --- | --- |
| `QA_CHAT_ID` | Dedicated group ID |
| `QA_ACTOR_ID` | Dedicated QA user's open ID in this application |
| `QA_USER_PROFILE` | Named CLI profile authenticated as the QA user |
| `QA_BOT_APP_ID` | QA application's ID, as returned for card senders |
| `QA_BOT_HOME`, `QA_BOT_PROFILE` | Separate bot-only CLI home and named bot profile |
| `QA_CANDIDATE_DIR` | Directory containing the candidate `dist/` and `package.json` (set by Actions) |
| `QA_REPORT_PATH` | Destination for the Markdown result (set by Actions) |

```sh
pnpm install --frozen-lockfile
pnpm run build
QA_CANDIDATE_DIR="$PWD" node scripts/feishu-smoke/driver.mjs
```

A successful canary sends real messages only to the configured QA room. Then register the runner for the repository and set the Actions repository variable `FEISHU_QA_ENABLED=true`. The automation stays dormant while the fixture is unprovisioned. To exercise the offline harness and dispatch tests without sending messages, build first and run `node --test scripts/feishu-smoke/*.test.mjs scripts/ci/feishu-qa.test.cjs`.
