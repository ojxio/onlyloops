import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SessionTree } from "../tree-session/index.js";

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export interface ForkPersistedMeta {
  sessionId?: string;
  cwd?: string;
  createdAt?: string;
  forkedFrom?: string;
  appendSystemPrompt?: string;
  sessionConfig?: {
    model?: string | null;
    reasoningEffort?: string | null;
  };
}

export interface ForkSessionStorageOptions {
  sessionsRoot: string;
  sourceSessionId: string;
  requestedSessionId?: string;
  requestedCwd?: string;
  entryId?: string;
  appendSystemPrompt?: string | null;
}

export interface ForkSessionStorageResult {
  sessionId: string;
  sessionDir: string;
  cwd: string;
  forkedFrom: string;
  appendSystemPrompt?: string;
  sessionConfig?: ForkPersistedMeta["sessionConfig"];
}

export class SessionForkError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
    this.name = "SessionForkError";
  }
}

export function assertSafeSessionId(raw: unknown, field = "sessionId"): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new SessionForkError(-32602, `${field} must be a non-empty string`);
  }
  const id = raw.trim();
  if (!SAFE_SESSION_ID_RE.test(id) || id.includes("..")) {
    throw new SessionForkError(-32602, `Invalid ${field}: ${id}`);
  }
  return id;
}

function resolveInsideRoot(root: string, sessionId: string): string {
  const absRoot = path.resolve(root);
  const candidate = path.resolve(absRoot, sessionId);
  if (candidate !== path.join(absRoot, sessionId) || !candidate.startsWith(absRoot + path.sep)) {
    throw new SessionForkError(-32602, `Invalid session path for ${sessionId}`);
  }
  return candidate;
}

function readMetaIfPresent(metaPath: string): ForkPersistedMeta | undefined {
  if (!fs.existsSync(metaPath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as ForkPersistedMeta)
      : undefined;
  } catch (err) {
    throw new SessionForkError(
      -32603,
      `Failed to read source session metadata: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, filePath);
}

/**
 * Forks a persisted OnlyLoops session into a new independent session directory.
 * Preserves `transcript.json` (and `SessionTree` history when present) and copies
 * session config metadata without mutating the source session.
 */
export function forkSessionStorage(opts: ForkSessionStorageOptions): ForkSessionStorageResult {
  const sourceSessionId = assertSafeSessionId(opts.sourceSessionId, "sessionId");
  const sourceDir = resolveInsideRoot(opts.sessionsRoot, sourceSessionId);
  const sourceMetaPath = path.join(sourceDir, "meta.json");
  const sourceTranscriptPath = path.join(sourceDir, "transcript.json");
  const sourceTreePath = path.join(sourceDir, "session.jsonl");

  if (!fs.existsSync(sourceDir) || (!fs.existsSync(sourceMetaPath) && !fs.existsSync(sourceTranscriptPath) && !fs.existsSync(sourceTreePath))) {
    throw new SessionForkError(-32004, `Session not found: ${sourceSessionId}`);
  }

  const sourceMeta = readMetaIfPresent(sourceMetaPath);
  const resolvedCwd = opts.requestedCwd?.trim() || sourceMeta?.cwd?.trim();
  if (!resolvedCwd || !path.isAbsolute(resolvedCwd) || !fs.existsSync(resolvedCwd)) {
    throw new SessionForkError(-32602, `cwd must be an existing absolute directory: ${resolvedCwd ?? "(missing)"}`);
  }

  fs.mkdirSync(path.resolve(opts.sessionsRoot), { recursive: true });

  let targetSessionId = "";
  let targetDir = "";
  let acquiredTargetDir = false;

  if (opts.requestedSessionId !== undefined) {
    targetSessionId = assertSafeSessionId(opts.requestedSessionId, "_meta.sessionId");
    targetDir = resolveInsideRoot(opts.sessionsRoot, targetSessionId);
    try {
      fs.mkdirSync(targetDir);
      acquiredTargetDir = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        throw new SessionForkError(-32602, `Target session already exists: ${targetSessionId}`);
      }
      throw err;
    }
  } else {
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const candidateId = `fl_${crypto.randomBytes(6).toString("hex")}`;
      const candidateDir = resolveInsideRoot(opts.sessionsRoot, candidateId);
      try {
        fs.mkdirSync(candidateDir);
        targetSessionId = candidateId;
        targetDir = candidateDir;
        acquiredTargetDir = true;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST") continue;
        throw err;
      }
    }
    if (!acquiredTargetDir) {
      throw new SessionForkError(-32603, "Failed to allocate unique forked session ID");
    }
  }

  try {
    const hasTree = fs.existsSync(sourceTreePath);
    if (opts.entryId) {
      if (!hasTree) {
        throw new SessionForkError(-32602, `Session ${sourceSessionId} has no tree history for entryId=${opts.entryId}`);
      }
      const tree = new SessionTree(sourceDir, sourceSessionId);
      if (!tree.getEntry(opts.entryId)) {
        throw new SessionForkError(-32602, `Unknown entryId "${opts.entryId}" in session ${sourceSessionId}`);
      }
      const forkedTree = tree.fork(targetDir, opts.entryId);
      writeJsonAtomic(path.join(targetDir, "transcript.json"), forkedTree.rebuildTranscript());
    } else {
      if (fs.existsSync(sourceTranscriptPath)) {
        fs.copyFileSync(sourceTranscriptPath, path.join(targetDir, "transcript.json"));
      }
      const sourceLastGood = path.join(sourceDir, ".state", "transcript.last_good.json");
      if (fs.existsSync(sourceLastGood)) {
        fs.mkdirSync(path.join(targetDir, ".state"), { recursive: true });
        fs.copyFileSync(sourceLastGood, path.join(targetDir, ".state", "transcript.last_good.json"));
      }
      if (hasTree) {
        const tree = new SessionTree(sourceDir, sourceSessionId);
        tree.fork(targetDir);
      }
    }

    const sessionConfig = sourceMeta?.sessionConfig ? { ...sourceMeta.sessionConfig } : undefined;
    const resolvedAppendSystemPrompt =
      opts.appendSystemPrompt === null
        ? ""
        : typeof opts.appendSystemPrompt === "string"
          ? opts.appendSystemPrompt.trim()
          : typeof sourceMeta?.appendSystemPrompt === "string"
            ? sourceMeta.appendSystemPrompt.trim()
            : undefined;
    const nextMeta: ForkPersistedMeta = {
      sessionId: targetSessionId,
      cwd: resolvedCwd,
      createdAt: new Date().toISOString(),
      forkedFrom: sourceSessionId,
      ...(resolvedAppendSystemPrompt !== undefined ? { appendSystemPrompt: resolvedAppendSystemPrompt } : {}),
      ...(sessionConfig ? { sessionConfig } : {}),
    };
    writeJsonAtomic(path.join(targetDir, "meta.json"), nextMeta);

    return {
      sessionId: targetSessionId,
      sessionDir: targetDir,
      cwd: resolvedCwd,
      forkedFrom: sourceSessionId,
      ...(resolvedAppendSystemPrompt !== undefined ? { appendSystemPrompt: resolvedAppendSystemPrompt } : {}),
      sessionConfig,
    };
  } catch (err) {
    if (acquiredTargetDir) {
      try {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup error */
      }
    }
    throw err;
  }
}
