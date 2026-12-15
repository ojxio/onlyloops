import fs from "node:fs";
import path from "node:path";

/** A live session must use its own tree so subsequent appends retain the new head. */
export interface SessionTitles {
  getName(): string | undefined;
  setName(title: string): unknown;
}

function parseTitle(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || /[\r\n\0]/.test(value) || value.trim().length > 256) {
    throw new Error("title must be a non-empty single line of at most 256 characters");
  }
  return value.trim();
}

/** Opening a SessionTree creates files. Only open existing ACP sessions. */
function storedSessionDir(root: string, id: string): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(id) || id === "." || id === "..") throw new Error("Invalid sessionId");
  const dir = path.join(root, id);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const meta = path.join(dir, "meta.json");
  if (!fs.lstatSync(meta, { throwIfNoEntry: false })?.isFile()) return;
  if (JSON.parse(fs.readFileSync(meta, "utf8")).sessionId !== id) return;
  for (const file of ["session.jsonl", ".state", ".state/head.json"]) {
    if (fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isSymbolicLink()) return;
  }
  return dir;
}

export function setSessionTitle(
  root: string, id: string, input: unknown, live: { titles?: SessionTitles } | undefined,
  factory: { openStoredTitles?(dir: string, id: string): SessionTitles },
): { title: string } | { code: number; message: string } {
  const title = parseTitle(input);
  const dir = storedSessionDir(root, id);
  if (!dir) return { code: -32002, message: "Session not found" };
  try {
    const titles = live ? live.titles : factory.openStoredTitles?.(dir, id);
    if (!titles) throw new Error("Session has no title store");
    if (titles.getName() !== title) titles.setName(title);
    const stored = titles.getName();
    if (!stored) throw new Error("Missing stored title");
    return { title: stored };
  } catch {
    return { code: -32603, message: "Could not persist session title" };
  }
}
