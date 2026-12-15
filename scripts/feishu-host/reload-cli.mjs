#!/usr/bin/env node
import { assertIdle, beginUpgrade, resultPath } from "./upgrade-state.mjs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { atomicWriteJson, commitCurrent, defaultHostHome, requestReload, resolveCurrentRelease, stageRelease } from "./release.mjs";

export function runReloadCli(argv = process.argv.slice(2)) {
  let repoDir = process.cwd();
  let hostHome = defaultHostHome();
  let mode = "hot";
  let skipBuild = false;
  let versionId;
  let chat, reply, announceStart = false;
  let initOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1]) repoDir = path.resolve(argv[++i]);
    else if (arg === "--host-home" && argv[i + 1]) hostHome = path.resolve(argv[++i]);
    else if (arg === "--version" && argv[i + 1]) versionId = argv[++i];
    else if (arg === "--chat" && argv[i + 1]) chat = argv[++i];
    else if (arg === "--reply-to" && argv[i + 1]) reply = argv[++i];
    else if (arg === "--announce-start") announceStart = true;
    else if (arg === "--cold") mode = "cold";
    else if (arg === "--hot") mode = "hot";
    else if (arg === "--skip-build") skipBuild = true;
    else if (arg === "--init") initOnly = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node scripts/feishu-host/reload-cli.mjs [options]

Options:
  --chat <id>        Send the result to this Feishu chat
  --reply-to <id>    Reply in the original thread
  --announce-start   Also queue a start notice
  --repo <dir>       Repository root to build (default: cwd)
  --host-home <dir>  Release state directory (default: $ONLYLOOPS_HOST_HOME or ~/.onlyloops/host)
  --version <id>     Explicit release ID (default: <timestamp>-<sha>-<rand>)
  --hot              Request turn-boundary in-process ESM reload (default)
  --cold             Request graceful drain + supervisor process swap with rollback
  --skip-build       Skip running "npm run build" (stage existing dist/)
  --init             Commit as current release without writing reload.json (bootstrap)
`);
      return { help: true };
    } else throw new Error(`Unknown or incomplete option: ${arg}`);
  }

  const chatId = chat || process.env.ONLYLOOPS_CHAT_ID || process.env.ONLYLOOPS_NOTIFY_CHAT_ID;
  const replyTo = reply || (chatId && chatId === process.env.ONLYLOOPS_CHAT_ID
    ? process.env.ONLYLOOPS_REPLY_TO_MESSAGE_ID : undefined);
  if (chatId && !/^oc_[\w-]+$/.test(chatId)) throw new Error("Invalid notification chat");
  if (replyTo && (!chatId || !/^om_[\w-]+$/.test(replyTo))) throw new Error("Invalid reply target or missing chat");
  assertIdle(hostHome);
  const staged = stageRelease({ repoDir, hostHome, versionId, skipBuild });
  assertIdle(hostHome);
  const current = resolveCurrentRelease(hostHome);
  const hasCurrent = Boolean(current);
  if (initOnly || !hasCurrent) {
    commitCurrent(hostHome, staged.id);
  }
  const job = !initOnly && current && chatId ? beginUpgrade(hostHome, {
    mode, version: staged.id, fromVersion: current.id, chatId, replyTo,
  }) : undefined;
  if (job && announceStart) {
    const requestId = randomUUID();
    atomicWriteJson(resultPath(hostHome, requestId), {
      ...job, requestId, upgradeId: job.requestId, status: "started", finishedAt: job.createdAt, attempts: 0,
    });
  }
  const signal = initOnly
    ? undefined
    : requestReload(hostHome, { version: staged.id, entry: staged.entry, mode, requestId: job?.requestId });

  return { staged, signal, initialized: initOnly || !hasCurrent };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const result = runReloadCli();
  if (!result.help) {
    console.log(JSON.stringify(result, null, 2));
  }
}
