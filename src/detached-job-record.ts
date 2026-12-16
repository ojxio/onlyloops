import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BashRunRequest } from "./core/types.js";

export interface DetachedJobRecord {
  id: string;
  pid: number | null;
  pgid: number | null;
  command: string;
  description?: string;
  cwd: string;
  backend: string;
  logPath: string | null;
  detachedAtOffset: number;
  lastReadOffset: number;
  startedAt: string;
  detachedAt: string;
  status: "running" | "exited";
  exitCode: number | null;
  signal: string | null;
  timedOut?: boolean;
  aborted?: boolean;
  finishedAt: string | null;
}

function writeJobAtomically(filePath: string, data: DetachedJobRecord): void {
  const tmp = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function recordDetachedJob(
  req: BashRunRequest, id: string, child: ChildProcess, logPath: string | undefined,
  offset: number, startMs: number, backend: string, outcome: () => { timedOut: boolean; aborted: boolean },
  automatic: boolean,
): string | undefined {
  const dir = path.join(req.sessionDir, "log", "jobs");
  const statusPath = path.join(dir, `${id}.json`);
  const record: DetachedJobRecord = {
    id, pid: child.pid ?? null, pgid: child.pid ?? null, command: req.command, description: req.description,
    cwd: req.cwd, backend, logPath: logPath ?? null, detachedAtOffset: offset, lastReadOffset: offset,
    startedAt: new Date(startMs).toISOString(), detachedAt: new Date().toISOString(),
    status: "running", exitCode: null, signal: null, finishedAt: null,
  };
  // Reserve a slot at detachment time so parallel calls cannot exceed the session limit.
  let complete: (() => void) | undefined;
  try {
    if (automatic && req.trackAutoJob) {
      const finished = new Promise<void>(resolve => { complete = resolve; });
      if (!req.trackAutoJob(finished)) return undefined;
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeJobAtomically(statusPath, record);
  } catch {
    complete?.();
    return undefined;
  }
  const finish = (exitCode: number | null, signal: string | null) => {
    const { timedOut, aborted } = outcome();
    try {
      writeJobAtomically(statusPath, {
        ...record, status: "exited", exitCode, signal, timedOut, aborted, finishedAt: new Date().toISOString(),
      });
    } catch { /* The session may have been removed. */ }
    complete?.();
    try { req.onJobExit?.(id, exitCode, signal, timedOut, aborted); } catch { /* Isolate host observers. */ }
  };
  if (child.exitCode !== null || child.signalCode !== null) finish(child.exitCode, child.signalCode);
  else child.once("exit", finish);
  return statusPath;
}
