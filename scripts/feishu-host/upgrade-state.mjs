import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { assertValidVersionId, atomicWriteJson, readReloadSignal } from "./release.mjs";

const pending = home => path.join(home, "pending-notify.json");
export const outbox = home => path.join(home, "upgrade-outbox");
export const resultPath = (home, id) => path.join(home, `upgrade-result-${id}.json`);
export const deliveryLifetime = 30 * 60_000;

export function readUpgrade(home) {
  let data;
  try { data = fs.readFileSync(pending(home), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  let job;
  try { job = JSON.parse(data); }
  catch (error) {
    fs.renameSync(pending(home), `${pending(home)}.invalid-${randomUUID()}`);
    throw new Error("Malformed upgrade record quarantined", { cause: error });
  }
  if (job?.schemaVersion !== 1 || !/^[a-f0-9-]{36}$/.test(job.requestId) ||
      !["hot", "cold", "starting", "rolling_back", "terminal"].includes(job.phase)) {
    fs.renameSync(pending(home), `${pending(home)}.invalid-${randomUUID()}`);
    throw new Error("Invalid upgrade record quarantined");
  }
  assertValidVersionId(job.version);
  assertValidVersionId(job.fromVersion);
  return job;
}

export function assertIdle(home) {
  const signal = readReloadSignal(home);
  if (readUpgrade(home) || (signal && !signal.requestId)) throw new Error("An upgrade is already pending");
}

// Publish a complete record without replacing another CLI's concurrent request.
export function beginUpgrade(home, fields) {
  const job = { ...fields, schemaVersion: 1, requestId: randomUUID(), createdAt: Date.now(), phase: fields.mode };
  const tmp = `${pending(home)}.${job.requestId}`;
  atomicWriteJson(tmp, job);
  try { fs.linkSync(tmp, pending(home)); }
  finally { fs.unlinkSync(tmp); }
  return job;
}

export function abortUpgrade(home, job) {
  if (!job) return;
  try {
    const active = readUpgrade(home);
    if (active?.requestId === job.requestId) fs.unlinkSync(pending(home));
  } catch {
    // ignore cleanup failure if already removed or quarantined
  }
}

// Each phase has one owner. The worker owns hot, the supervisor owns cold and rollback.
export function transition(home, job, changes) {
  const active = readUpgrade(home);
  if (!job || active?.requestId !== job.requestId || active.phase !== job.phase) return;
  const updated = { ...active, ...changes };
  atomicWriteJson(pending(home), updated);
  return updated;
}

export function finishUpgrade(home, job, status, runningVersion) {
  if (!job) return;
  const terminal = transition(home, job, {
    phase: "terminal", status, runningVersion, finishedAt: Date.now(), attempts: 0,
    resultOwner: job.phase === "hot" ? "hot" : "cold",
  });
  if (terminal) releaseUpgrade(home, terminal);
}

// Same-directory rename frees the slot without accessing notification storage.
// A restart after the terminal write can safely finish this step.
export function releaseUpgrade(home, job) {
  fs.renameSync(pending(home), resultPath(home, job.requestId));
}

export function signalFor(home, mode) {
  const job = readUpgrade(home);
  // Retry on the writer's poll loop only. Two writers could otherwise race
  // a new CLI request into the previous request's result file.
  if (job?.phase === "terminal" && job.resultOwner === mode) {
    releaseUpgrade(home, job);
    return;
  }
  if (job) return job.phase === mode ? job : undefined;
  const signal = readReloadSignal(home);
  // A tracked signal without its record is obsolete. Preserve legacy signals.
  if (signal?.mode === mode && !signal.requestId) return signal;
}
