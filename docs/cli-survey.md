# CLI characterization on 50b3ac7 with Node v22.19.0

Generated with `node scripts/cli-survey.mjs` after building. Each row uses a fresh temporary home, a separate workspace, closed stdin and no external executables on PATH. The local fixture answers model requests in memory. The Requests column counts calls to this fixture. Files created lists newly present top-level entries, including directories. It does not detect transient writes. The diagnostic column is truncated.

| Setup | Command | Exit | stdout | Requests | stderr (first line) | Files created |
|---|---|---:|---|---:|---|---|
| empty | `version` | 0 | text | 0 |  |  |
| empty | `--version` | 0 | text | 0 |  |  |
| empty | `version --json` | 1 | empty | 0 | No configured provider is ready. Run "onlyloops login" or "onlyloops init" in a termin |  |
| empty | `help` | 1 | empty | 0 | No configured provider is ready. Run "onlyloops login" or "onlyloops init" in a termin |  |
| empty | `doctor` | 0 | JSON | 0 |  |  |
| empty | `providers --json` | 0 | array | 0 |  |  |
| empty | `providers --typo --json` | 0 | array | 0 |  |  |
| empty | `provdiers --json` | 1 | empty | 0 | No configured provider is ready. Run "onlyloops login" or "onlyloops init" in a termin |  |
| empty | `init --json` | 1 | text | 0 | No configured provider is ready. Run "onlyloops login" or "onlyloops init" in a termin |  |
| empty | `init --detect --json` | 1 | text | 0 | No configured provider is ready. Run "onlyloops login" or "onlyloops init" in a termin |  |
| empty | `login --json` | 1 | text | 0 | Prompt closed |  |
| empty | `login --list --json` | 0 | JSON | 0 |  |  |
| empty | `models list --json` | 0 | JSON | 0 |  |  |
| empty | `models validate --json` | 0 | JSON | 0 |  |  |
| empty | `models init --dry-run --json` | 0 | text | 0 |  | models.json |
| empty | `models init --help` | 0 | text | 0 |  |  |
| empty | `sessions --json` | 0 | array | 0 |  |  |
| empty | `jobs poll --json` | 1 | empty | 0 | Missing session directory. Pass --session-dir <dir> or run inside a OnlyLoops session |  |
| empty | `session list --json` | 1 | empty | 0 | Set ONLYLOOPS_DAEMON_URL and ONLYLOOPS_DAEMON_TOKEN or pass --url and --token |  |
| empty | `jobs list --json` | 1 | empty | 0 | Missing session directory. Pass --session-dir <dir> or run inside a OnlyLoops session |  |
| empty | `trust status --json` | 0 | JSON | 0 |  |  |
| empty | `trust allow --dry-run --json` | 0 | JSON | 0 |  | trust.json |
| empty | `skill list --json` | 0 | JSON | 0 |  |  |
| empty | `feishu profile list --json` | 1 | empty | 0 | Unknown option '--json'. To specify a positional argument starting with a '-', place |  |
| empty | `feishu doctor --profile fixture` | 1 | empty | 0 | Run onlyloops feishu auth in a terminal to install lark-cli, or use npm install -g @l |  |
| empty | `upgrade --check --json` | 1 | empty | 0 | Usage: onlyloops upgrade [--check / --yes] |  |
| empty | `mcp servers --json` | 0 | array | 0 |  |  |
| empty | `run hello --json` | 1 | empty | 0 | No configured provider is ready. Run "onlyloops login" or "onlyloops init" in a termin |  |
| empty | `run --json` | 1 | empty | 0 | No configured provider is ready. Run "onlyloops login" or "onlyloops init" in a termin |  |
| empty | `peer list --json` | 1 | empty | 0 | Set ONLYLOOPS_DAEMON_URL and ONLYLOOPS_DAEMON_TOKEN or pass --url and --token |  |
| empty | `acp` | 1 | empty | 0 | No configured provider is ready. Run "onlyloops login" or "onlyloops init" in a termin |  |
| local | `init --json` | 0 | text | 0 |  |  |
| local | `provdiers --json` | 0 | text | 0 |  | sessions |
| local | `run hello --json` | 0 | session_start,turn_start,module_event,turn_end | 1 |  | sessions |
| local | `run hello --json --max-turns 1` | 0 | session_start,turn_start,module_event,turn_end | 1 |  | sessions |
| local | `run --json` | 1 | empty | 0 | Supply a prompt with -p or onlyloops run. |  |
| local | `run hello --model --json` | 0 | session_start,turn_start,module_event,turn_end | 1 |  | sessions |
