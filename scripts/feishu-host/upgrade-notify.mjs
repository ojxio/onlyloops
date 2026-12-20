import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson } from "./release.mjs";
import { upgradeLabels } from "./upgrade-i18n.mjs";
import { deliveryLifetime, outbox, readUpgrade } from "./upgrade-state.mjs";

const turns = new AsyncLocalStorage();
export const withUpgradeContext = (context, run) => turns.run(context, run);
export const upgradeContextModule = {
  name: "upgrade-context",
  beforeBash({ command = "", env }) {
    const tokens = command.trim().split(/\s+/);
    const actionIndex = tokens[1] === "--user" ? 2 : 1;
    if (tokens[0] === "systemctl" && ["restart", "stop"].includes(tokens[actionIndex]) &&
        tokens[actionIndex + 1] === "onlyloops-host.service") {
      return { allow: false, reason: "Do not control onlyloops-host.service from a turn. Use `onlyloops feishu reload` or node scripts/feishu-host/reload-cli.mjs --hot so the turn can finish." };
    }
    const turn = turns.getStore();
    if (!turn) return;
    return { request: { env: {
      ...env, ONLYLOOPS_CHAT_ID: turn.chatId, ONLYLOOPS_REPLY_TO_MESSAGE_ID: turn.messageId ?? "",
    } } };
  },
};

function card(job, locale) {
  const labels = upgradeLabels(locale);
  const title = labels[job.status];
  if (!title) throw new Error("Unknown upgrade outcome");
  const lines = [`${job.fromVersion} → ${job.version} (${labels[job.mode]})`];
  if (job.runningVersion) lines.push(`${labels.running}: ${job.runningVersion}`);
  if (job.status !== "started") lines.push(`${new Date(job.finishedAt).toISOString()} · ${Math.ceil((job.finishedAt - job.createdAt) / 1000)}s`);
  return { schema: "2.0", header: { title: { tag: "plain_text", content: title } },
    body: { elements: [{ tag: "div", text: { tag: "plain_text", content: lines.join("\n") } }] } };
}

async function send(messenger, job, locale) {
  const opts = { uuid: job.requestId };
  const payload = card(job, locale);
  if (job.replyTo) {
    try { return await messenger.replyCard(job.replyTo, payload, { ...opts, replyInThread: true }); }
    catch (error) {
      // Never change destinations on timeout or an ambiguous transport error.
      if (error?.feishuReason !== "message_recalled") throw error;
    }
  }
  return messenger.sendCard(job.chatId, payload, opts);
}

// Only the worker moves completed records into notification storage. A failed
// mkdir or rename leaves the original result available on the next poll.
function archiveResults(home) {
  for (const name of fs.readdirSync(home)) {
    const match = /^upgrade-result-([a-f0-9-]{36})\.json$/.exec(name);
    if (!match) continue;
    fs.mkdirSync(outbox(home), { recursive: true, mode: 0o700 });
    fs.renameSync(path.join(home, name), path.join(outbox(home), `${match[1]}.json`));
  }
}

export function createDelivery(home, messenger, onError, locale) {
  let busy = false;
  return async function deliver() {
    if (busy || !messenger) return;
    busy = true;
    try {
      archiveResults(home);
      if (!fs.existsSync(outbox(home))) return;
      for (const name of fs.readdirSync(outbox(home))) {
        if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
        const file = path.join(outbox(home), name);
        let job;
        try { job = JSON.parse(fs.readFileSync(file, "utf8")); }
        catch (error) { fs.renameSync(file, `${file}.invalid`); onError(error); continue; }
        if (`${job?.requestId}.json` !== name || !/^oc_[\w-]+$/.test(job.chatId) ||
            (job.replyTo && !/^om_[\w-]+$/.test(job.replyTo)) || !Number.isFinite(job.finishedAt)) {
          fs.renameSync(file, `${file}.invalid`);
          onError(new Error("Invalid upgrade delivery record"));
          continue;
        }
        if (job.status === "started" && readUpgrade(home)?.requestId !== job.upgradeId) {
          fs.unlinkSync(file);
          continue;
        }
        if (Date.now() >= job.finishedAt + deliveryLifetime || job.attempts >= 3) {
          onError(new Error(`Upgrade delivery expired or exhausted: ${job.requestId}`));
          fs.unlinkSync(file);
          continue;
        }
        if (job.retryAt > Date.now()) continue;
        job.attempts++;
        job.retryAt = Date.now() + 2000 * job.attempts;
        atomicWriteJson(file, job);
        try { await send(messenger, job, locale); }
        catch (error) { onError(error); continue; }
        fs.unlinkSync(file);
      }
    } catch (error) { onError(error); }
    finally { busy = false; }
  };
}
