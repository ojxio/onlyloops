import { trimIncompleteUtf8, expectedUtf8Width } from "../../utf8-boundary.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { DetachedJobRecord } from "../../detached-job-record.js";
export type { DetachedJobRecord } from "../../detached-job-record.js";
export { createDetachedJobsModule } from "./module.js";

export interface DetachedJobView extends DetachedJobRecord {
  statusPath: string;
  cursorPath: string;
  alive: boolean;
  logBytes: number;
  unreadBytes: number;
}

export interface PollDetachedJobOptions {
  /** Byte offset to read from (defaults to the job's stored cursor, or 0 if fromStart is true). */
  offset?: number;
  /** Read from byte 0 instead of the stored incremental cursor. */
  fromStart?: boolean;
  /** Maximum bytes to read in one poll (default: 32768). If smaller than the next multi-byte UTF-8 character on disk, reads that 1 complete character (up to 4 bytes) to guarantee forward progress. */
  maxBytes?: number;
  /** Optional seconds to wait for decodable new output or process exit before returning (default: 0, max: 60). */
  waitSeconds?: number;
  /** Whether to persist nextOffset in the separate job cursor file (default: true). */
  updateCursor?: boolean;
}

export interface PollDetachedJobResult {
  job: DetachedJobView;
  offset: number;
  nextOffset: number;
  logBytes: number;
  hasMore: boolean;
  output: string;
}

export interface KillDetachedJobResult {
  job: DetachedJobView;
  signal: "SIGTERM" | "SIGKILL";
  killed: boolean;
  alreadyExited: boolean;
}

const JOB_ID_RE = /^job_[a-f0-9]{4,32}$/;

export function isValidJobId(jobId: string): boolean {
  return JOB_ID_RE.test(jobId);
}

export function resolveJobsDir(sessionDir: string): string {
  return path.join(path.resolve(sessionDir), "log", "jobs");
}

export function resolveJobCursorPath(sessionDir: string, jobId: string): string {
  if (!isValidJobId(jobId)) {
    throw new Error(`Invalid job ID "${jobId}". Expected format job_<hex>.`);
  }
  return path.join(resolveJobsDir(sessionDir), `${jobId}.cursor`);
}

export function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function statLogBytes(logPath: string | null): number {
  if (!logPath) return 0;
  try {
    return fs.statSync(logPath).size;
  } catch {
    return 0;
  }
}

function writeCursorAtomically(cursorPath: string, lastReadOffset: number): void {
  const tmp = `${cursorPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ lastReadOffset }) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, cursorPath);
}

function readCursorOffset(cursorPath: string): number | undefined {
  if (!fs.existsSync(cursorPath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(cursorPath, "utf8")) as { lastReadOffset?: unknown };
    if (typeof parsed?.lastReadOffset === "number" && Number.isFinite(parsed.lastReadOffset) && parsed.lastReadOffset >= 0) {
      return Math.floor(parsed.lastReadOffset);
    }
  } catch {
    /* ignore corrupt cursor file and fall back to record default */
  }
  return undefined;
}

function reconcileJobView(record: DetachedJobRecord, statusPath: string): DetachedJobView {
  const cursorPath = statusPath.replace(/\.json$/, ".cursor");
  const alive = record.status === "running" ? isPidAlive(record.pid) : false;
  const status: "running" | "exited" = record.status === "running" && !alive ? "exited" : record.status;
  const logBytes = statLogBytes(record.logPath);
  const cursorFromFile = readCursorOffset(cursorPath);
  const lastReadOffset = cursorFromFile !== undefined
    ? cursorFromFile
    : typeof record.lastReadOffset === "number" && record.lastReadOffset >= 0
      ? record.lastReadOffset
      : typeof record.detachedAtOffset === "number" && record.detachedAtOffset >= 0
        ? record.detachedAtOffset
        : 0;
  const unreadBytes = Math.max(0, logBytes - lastReadOffset);
  return {
    ...record,
    status,
    lastReadOffset,
    statusPath,
    cursorPath,
    alive,
    logBytes,
    unreadBytes,
  };
}

export function readDetachedJob(sessionDir: string, jobId: string): DetachedJobView | undefined {
  if (!isValidJobId(jobId)) {
    throw new Error(`Invalid job ID "${jobId}". Expected format job_<hex>.`);
  }
  const statusPath = path.join(resolveJobsDir(sessionDir), `${jobId}.json`);
  if (!fs.existsSync(statusPath)) return undefined;
  const record = JSON.parse(fs.readFileSync(statusPath, "utf8")) as DetachedJobRecord;
  return reconcileJobView(record, statusPath);
}

export function listDetachedJobs(sessionDir: string): DetachedJobView[] {
  const dir = resolveJobsDir(sessionDir);
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir).filter((name) => name.endsWith(".json") && isValidJobId(name.slice(0, -5)));
  const out: DetachedJobView[] = [];
  for (const name of entries) {
    const statusPath = path.join(dir, name);
    try {
      const record = JSON.parse(fs.readFileSync(statusPath, "utf8")) as DetachedJobRecord;
      out.push(reconcileJobView(record, statusPath));
    } catch {
      /* ignore corrupt or half-written files */
    }
  }
  return out.sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || ""));
}

function readExactAt(fd: number, offset: number, count: number): Buffer {
  const buf = Buffer.allocUnsafe(count);
  let total = 0;
  while (total < count) {
    const n = fs.readSync(fd, buf, total, count - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return buf.subarray(0, total);
}

function readLogSlice(
  logPath: string | null,
  offset: number,
  maxBytes: number,
  isRunning: boolean,
): { text: string; bytesRead: number; logBytes: number } {
  if (!logPath || !fs.existsSync(logPath)) return { text: "", bytesRead: 0, logBytes: 0 };
  const fd = fs.openSync(logPath, "r");
  try {
    const logBytes = fs.fstatSync(fd).size;
    const start = Math.min(Math.max(0, Math.floor(offset)), logBytes);
    const remaining = logBytes - start;
    if (remaining <= 0) return { text: "", bytesRead: 0, logBytes };

    const requested = Math.min(Math.max(1, Math.floor(maxBytes)), remaining);
    let buf = readExactAt(fd, start, requested);
    if (buf.length === 0) return { text: "", bytesRead: 0, logBytes };

    const atEof = start + buf.length >= logBytes;
    const holdIncomplete = isRunning || !atEof;
    if (!holdIncomplete) {
      return { text: buf.toString("utf8"), bytesRead: buf.length, logBytes };
    }

    let end = trimIncompleteUtf8(buf, buf.length);
    // If maxBytes was smaller than the first multi-byte UTF-8 character and more bytes exist on disk,
    // read up to that single character's expected width (<= 4 bytes) so callers still make clean progress.
    if (end === 0 && !atEof) {
      const charWidth = Math.min(expectedUtf8Width(buf[0]!), remaining);
      if (charWidth > buf.length) {
        buf = readExactAt(fd, start, charWidth);
        const nowAtEof = start + buf.length >= logBytes;
        end = isRunning || !nowAtEof ? trimIncompleteUtf8(buf, buf.length) : buf.length;
      }
    }
    if (end <= 0) return { text: "", bytesRead: 0, logBytes };
    return { text: buf.subarray(0, end).toString("utf8"), bytesRead: end, logBytes };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

export async function pollDetachedJob(
  sessionDir: string,
  jobId: string,
  options: PollDetachedJobOptions = {},
): Promise<PollDetachedJobResult> {
  let job = readDetachedJob(sessionDir, jobId);
  if (!job) throw new Error(`Detached job "${jobId}" not found in ${resolveJobsDir(sessionDir)}.`);

  const offset = options.fromStart
    ? 0
    : options.offset !== undefined
      ? Math.max(0, Math.floor(options.offset))
      : job.lastReadOffset;
  const maxBytes = Math.max(1, Math.min(4 * 1024 * 1024, Math.floor(options.maxBytes ?? 32_768)));
  const waitMs = Math.max(0, Math.min(60_000, Math.floor((options.waitSeconds ?? 0) * 1000)));

  let slice = readLogSlice(job.logPath, offset, maxBytes, job.status === "running");

  // A dead child can be observed before its exit listener atomically updates
  // the job record. Keep --wait open until the lifecycle writer records a code
  // or signal, otherwise callers can receive a false exited/null result.
  const awaitingExitRecord = !job.alive && job.exitCode === null && !job.signal;
  const exitRecordWaitMs = Math.min(waitMs, 2_000);
  if (waitMs > 0 && ((job.status === "running" && slice.bytesRead === 0) || awaitingExitRecord)) {
    const deadline = Date.now() + (awaitingExitRecord ? exitRecordWaitMs : waitMs);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(100, Math.max(10, deadline - Date.now()))));
      const refreshed = readDetachedJob(sessionDir, jobId);
      if (!refreshed) break;
      job = refreshed;
      slice = readLogSlice(job.logPath, offset, maxBytes, job.status === "running");
      const recordedExit = job.exitCode !== null || Boolean(job.signal);
      if (recordedExit || (job.status === "running" && job.alive && slice.bytesRead > 0)) break;
    }
  }

  const nextOffset = offset + slice.bytesRead;
  const hasMore = slice.logBytes > nextOffset;

  if (options.updateCursor !== false && nextOffset !== job.lastReadOffset) {
    try {
      // Write ONLY the separate cursor file; <jobId>.json is owned exclusively by the kernel lifecycle writer.
      writeCursorAtomically(job.cursorPath, nextOffset);
      job = readDetachedJob(sessionDir, jobId) ?? { ...job, lastReadOffset: nextOffset };
    } catch {
      /* ignore best-effort cursor persistence */
    }
  } else {
    job = { ...job, logBytes: slice.logBytes, unreadBytes: Math.max(0, slice.logBytes - job.lastReadOffset) };
  }

  return {
    job,
    offset,
    nextOffset,
    logBytes: slice.logBytes,
    hasMore,
    output: slice.text,
  };
}

export function killDetachedJob(
  sessionDir: string,
  jobId: string,
  signal: "SIGTERM" | "SIGKILL" = "SIGTERM",
): KillDetachedJobResult {
  const job = readDetachedJob(sessionDir, jobId);
  if (!job) throw new Error(`Detached job "${jobId}" not found in ${resolveJobsDir(sessionDir)}.`);
  if (!job.alive || !job.pid) {
    return { job, signal, killed: false, alreadyExited: true };
  }
  const pgid = job.pgid && job.pgid > 0 ? job.pgid : job.pid;
  let killed = false;
  try {
    process.kill(-pgid, signal);
    killed = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ESRCH") {
      try {
        process.kill(job.pid, signal);
        killed = true;
      } catch (err2) {
        if ((err2 as NodeJS.ErrnoException | undefined)?.code !== "ESRCH") throw err2;
      }
    }
  }
  const refreshed = readDetachedJob(sessionDir, jobId) ?? job;
  return { job: refreshed, signal, killed, alreadyExited: !killed };
}
