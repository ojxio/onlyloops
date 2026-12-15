# Feishu QA runner access

Register one dedicated Linux runner under repository **Settings → Actions → Runners**. Give it the `onlyloops-qa` label. The smoke job selects `[self-hosted, onlyloops-qa]` and the single runner serializes use of the QA room.

Before connecting that runner, open **Settings → Actions → General → Fork pull request workflows**. Keep fork workflows disabled, or enable **Require approval for fork pull request workflows**. Keep fork write tokens and secrets disabled. A fork can change a workflow to request the same runner labels. Review the workflow changes and code at the specific fork revision before approving a GitHub workflow run.

For the Feishu smoke workflow, a maintainer with write access authorizes the reviewed revision by commenting `/qa <full-head-sha>` on the PR. A new commit requires a new approval. Enable the `FEISHU_QA_ENABLED` repository variable only after the runner, fork settings and QA fixture are ready. [Fixture setup and local canary](../feishu-smoke/README.md)
