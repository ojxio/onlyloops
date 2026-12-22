# Feishu QA runner access

Register one dedicated Linux runner under repository **Settings → Actions → Runners**. Give it the `onlyloops-qa` label. The smoke job selects `[self-hosted, onlyloops-qa]` and the single runner serializes use of the QA room.

Before connecting that runner, open **Settings → Actions → General → Fork pull request workflows**. Keep fork workflows disabled, or enable **Require approval for fork pull request workflows**. Keep fork write tokens and secrets disabled. A fork can change a workflow to request the same runner labels. Review the workflow changes and code at the specific fork revision before approving a GitHub workflow run.

For the Feishu smoke workflow, only same-repository revisions can reach the self-hosted runner. A maintainer with write access can comment `/qa <full-head-sha>` to authorize a same-repository revision. Fork events still publish `pr` and `sha` with `execute=false` so the workflow concurrency group cancels older runs, while their JavaScript remains offline-only and never loads in the self-hosted runner. Enable the `FEISHU_QA_ENABLED` repository variable only after the runner, fork settings and QA fixture are ready. [Fixture setup and local canary](../feishu-smoke/README.md)
