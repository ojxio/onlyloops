import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

interface Head {
  headId: string | null;
  committedBytes?: number;
}

/** Publish a unique claim before looking for competing writers on this host.
 * Contenders may both back off. A stale claim's path is never reused, so two
 * recoverers cannot accidentally unlink a new writer's lock. */
export function withTreeWriter<T>(headPath: string, write: () => T): T {
  const dir = path.dirname(headPath);
  const claim = `tree-writer.${process.pid}.${crypto.randomUUID()}`;
  const file = path.join(dir, claim);
  fs.writeFileSync(file, "", { flag: "wx" });
  try {
    for (const other of fs.readdirSync(dir)) {
      if (other === claim || !other.startsWith("tree-writer.")) continue;
      const pid = Number(other.split(".")[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid tree writer claim");
      try { process.kill(pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        fs.rmSync(path.join(dir, other), { force: true });
        continue;
      }
      throw new Error("Session tree write in progress");
    }
    return write();
  } finally {
    fs.unlinkSync(file);
  }
}

/** Sample length first so a concurrent legacy migration cannot expose its first append. */
export function readHead(headPath: string, filePath: string) {
  const size = fs.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;
  let state: Head = { headId: null };
  try { state = JSON.parse(fs.readFileSync(headPath, "utf8")); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const bytes = state.committedBytes ?? size;
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid session tree length");
  return { headId: state.headId, bytes, legacy: state.committedBytes === undefined, size };
}

/** The head and length become visible together. Only the writer touches staging. */
export function publishHead(headPath: string, sessionId: string, headId: string | null, committedBytes: number) {
  const tmp = `${headPath}.staging`;
  fs.rmSync(tmp, { force: true });
  try {
    fs.writeFileSync(tmp, JSON.stringify({ sessionId, headId, committedBytes }, null, 2) + "\n", { flag: "wx" });
    fs.renameSync(tmp, headPath);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}
