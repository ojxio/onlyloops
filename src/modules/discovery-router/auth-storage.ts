import { normalizeAgentPlanLink, type AgentPlanLink } from "./agent-plan.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveOnlyloopsHome, type UserInstructionsOptions } from "../user-instructions/index.js";
import {
  clearConfigValueCache,
  clearConfigValueCacheForScope,
  isCommandConfigValue,
} from "./resolve-config-value.js";

export interface ApiKeyCredential {
  type: "api_key";
  key?: string;
  env?: Record<string, string>;
}

export interface OAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  [key: string]: unknown;
}

export type AuthCredential = AgentPlanLink | ApiKeyCredential | OAuthCredential | { type: "codex_cli"; file: string; accountId: string };
export type AuthStorageData = Record<string, AuthCredential>;

export interface CredentialSummary {
  providerId: string;
  type: AuthCredential["type"];
  isCommand?: boolean;
  expiresAtMs?: number;
  expired?: boolean;
  hasRefresh?: boolean;
  envKeys?: string[];
}

export interface AuthStorageOptions extends Pick<UserInstructionsOptions, "onlyloopsHome" | "homeDir" | "env"> {
  /** Override exact path to auth.json (default: `<onlyloopsHome>/auth.json`). */
  authPath?: string;
  /** Lock acquisition timeout in ms (default: 5_000). */
  lockTimeoutMs?: number;
  /** Age in ms after which a dead-PID lock is considered stale (default: 15_000). */
  lockStaleMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 15_000;
const LOCK_RETRY_DELAY_MS = 15;

export function resolveAuthStorePath(options: AuthStorageOptions = {}): string {
  if (options.authPath?.trim()) return path.resolve(options.authPath);
  return path.join(resolveOnlyloopsHome(options), "auth.json");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isLockStaleAndDead(filePath: string, staleMs: number): boolean {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (Date.now() - st.mtimeMs <= staleMs) return false;
  try {
    const raw = fs.readFileSync(filePath, "utf-8").trim();
    if (raw) {
      const meta = JSON.parse(raw) as { pid?: unknown };
      if (typeof meta.pid === "number" && Number.isInteger(meta.pid) && meta.pid > 0) {
        try {
          process.kill(meta.pid, 0);
          return false;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "EPERM") return false;
        }
      }
    }
  } catch {
    /* unreadable metadata on already-stale lock: treat as dead */
  }
  return true;
}

export function normalizeAuthCredential(raw: unknown): AuthCredential | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.type === "agent_plan") return normalizeAgentPlanLink(obj);
  if (obj.type === "codex_cli") {
    if (typeof obj.file !== "string" || !path.isAbsolute(obj.file) || path.basename(obj.file) !== "auth.json" ||
        typeof obj.accountId !== "string" || !/^[\w-]+$/.test(obj.accountId)) return;
    return { type: "codex_cli", file: obj.file, accountId: obj.accountId };
  }
  if (obj.type === "oauth" || (typeof obj.access === "string" && typeof obj.refresh === "string")) {
    const access = typeof obj.access === "string" ? obj.access.trim() : "";
    const refresh = typeof obj.refresh === "string" ? obj.refresh.trim() : "";
    const expires = typeof obj.expires === "number" && Number.isFinite(obj.expires) ? obj.expires : 0;
    if (!access && !refresh) return undefined;
    const out: OAuthCredential = { ...obj, type: "oauth", access, refresh, expires };
    return out;
  }
  if (obj.type === "api_key" || typeof obj.key === "string") {
    const key = typeof obj.key === "string" && obj.key.trim() ? obj.key.trim() : undefined;
    let env: Record<string, string> | undefined;
    if (obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)) {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj.env as Record<string, unknown>)) {
        if (typeof v === "string" && v.length > 0) cleaned[k] = v;
      }
      if (Object.keys(cleaned).length > 0) env = cleaned;
    }
    if (!key && !env) return undefined;
    return { type: "api_key", ...(key ? { key } : {}), ...(env ? { env } : {}) };
  }
  return undefined;
}

/**
 * Format a JSON.parse SyntaxError without including source excerpts
 * (V8 embeds input snippets in SyntaxError.message, which can leak credentials).
 */
export function formatSafeJsonParseError(err: unknown): string {
  const msg = err instanceof Error ? err.message : "";
  const match = msg.match(/\bat position\s+(\d+)(?:\s*\(line\s+(\d+)\s+column\s+(\d+)\))?\s*$/i);
  if (match) {
    const [, pos, line, col] = match;
    return line && col
      ? `invalid JSON syntax at position ${pos} (line ${line}, column ${col})`
      : `invalid JSON syntax at position ${pos}`;
  }
  return "invalid JSON syntax";
}

/**
 * Strictly read an auth store file for read-modify-write mutations.
 * Treats only ENOENT as an empty store and fails closed on read/parse/schema errors
 * so recoverable credentials in auth.json are never overwritten.
 */
export function readAuthStoreFileStrict(authPath: string): AuthStorageData {
  let raw: string;
  try {
    raw = fs.readFileSync(authPath, "utf-8").replace(/^\uFEFF/, "");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw new Error(
      `Failed to read auth store "${authPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (err) {
    throw new Error(
      `Failed to parse auth store "${authPath}": ${formatSafeJsonParseError(err)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid auth store "${authPath}": expected a top-level JSON object`);
  }
  const out: AuthStorageData = {};
  for (const [providerId, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const id = providerId.trim();
    if (!id) {
      throw new Error(`Invalid auth store "${authPath}": contains empty provider key`);
    }
    const normalized = normalizeAuthCredential(entry);
    if (!normalized) {
      throw new Error(`Invalid auth store "${authPath}": malformed credential entry for "${id}"`);
    }
    out[id] = normalized;
  }
  return out;
}

export function readAuthStoreFile(authPath: string): AuthStorageData {
  try {
    if (!fs.existsSync(authPath)) return {};
    const raw = fs.readFileSync(authPath, "utf-8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: AuthStorageData = {};
    for (const [providerId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const id = providerId.trim();
      if (!id) continue;
      const normalized = normalizeAuthCredential(entry);
      if (normalized) out[id] = normalized;
    }
    return out;
  } catch {
    return {};
  }
}

function writeAuthStoreFileAtomic(authPath: string, data: AuthStorageData): void {
  const dir = path.dirname(authPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${authPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf-8", mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      /* ignore chmod failure on exotic filesystems */
    }
    fs.renameSync(tmpPath, authPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

/**
 * Pi-aligned credential store backed by `<onlyloopsHome>/auth.json` (0600).
 * Supports serialized cross-process read-modify-write (`modify`), atomic writes,
 * API key credentials (literal / `$ENV` / `!command` + provider `env`), and OAuth credentials.
 */
export class AuthStorage {
  readonly authPath: string;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;

  constructor(options: AuthStorageOptions = {}) {
    this.authPath = resolveAuthStorePath(options);
    this.lockTimeoutMs = Math.max(50, options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
    this.lockStaleMs = Math.max(100, options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS);
  }

  readAll(): AuthStorageData {
    return readAuthStoreFile(this.authPath);
  }

  get(providerId: string): AuthCredential | undefined {
    return this.readAll()[providerId];
  }

  has(providerId: string): boolean {
    return this.get(providerId) !== undefined;
  }

  /**
   * List stored credential metadata without resolving or executing `!command` keys.
   */
  list(nowMs = Date.now()): CredentialSummary[] {
    const all = this.readAll();
    return Object.entries(all)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([providerId, cred]) => {
        if (cred.type === "agent_plan" || cred.type === "codex_cli") return { providerId, type: cred.type };
        if (cred.type === "oauth") {
          return {
            providerId,
            type: "oauth" as const,
            expiresAtMs: cred.expires || undefined,
            expired: cred.expires > 0 ? cred.expires <= nowMs : undefined,
            hasRefresh: Boolean(cred.refresh),
          };
        }
        return {
          providerId,
          type: "api_key" as const,
          isCommand: cred.key ? isCommandConfigValue(cred.key) : false,
          envKeys: cred.env ? Object.keys(cred.env) : undefined,
        };
      });
  }

  async modify(
    providerId: string,
    fn: (current: AuthCredential | undefined) => Promise<AuthCredential | null | undefined>,
  ): Promise<AuthCredential | undefined> {
    const key = providerId.trim();
    if (!key) throw new Error("Provider ID must not be empty");
    return this.withLock(async () => {
      const currentData = readAuthStoreFileStrict(this.authPath);
      const current = currentData[key];
      const next = await fn(current);
      if (next === undefined) return current;
      const fresh = readAuthStoreFileStrict(this.authPath);
      if (next === null) {
        delete fresh[key];
        writeAuthStoreFileAtomic(this.authPath, fresh);
        clearConfigValueCacheForScope(key);
        return undefined;
      }
      const normalized = normalizeAuthCredential(next);
      if (!normalized) throw new Error(`Invalid auth credential for provider "${key}"`);
      fresh[key] = normalized;
      writeAuthStoreFileAtomic(this.authPath, fresh);
      clearConfigValueCacheForScope(key);
      return normalized;
    });
  }

  async set(providerId: string, credential: AuthCredential): Promise<AuthCredential> {
    const saved = await this.modify(providerId, async () => credential);
    if (!saved) throw new Error(`Failed to persist credential for provider "${providerId}"`);
    return saved;
  }

  async remove(providerId: string): Promise<boolean> {
    const key = providerId.trim();
    if (!key) return false;
    return this.withLock(async () => {
      const fresh = readAuthStoreFileStrict(this.authPath);
      if (!(key in fresh)) return false;
      delete fresh[key];
      writeAuthStoreFileAtomic(this.authPath, fresh);
      clearConfigValueCacheForScope(key);
      return true;
    });
  }

  async clear(): Promise<number> {
    return this.withLock(async () => {
      const fresh = readAuthStoreFileStrict(this.authPath);
      const count = Object.keys(fresh).length;
      if (count > 0) writeAuthStoreFileAtomic(this.authPath, {});
      clearConfigValueCache();
      return count;
    });
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const dir = path.dirname(this.authPath);
    const lockPath = `${this.authPath}.lock`;
    const reclaimLockPath = `${lockPath}.reclaim`;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    let lockFd: number | undefined;
    let lockIno: number | undefined;
    let lockDev: number | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const deadline = Date.now() + this.lockTimeoutMs;

    try {
      while (true) {
        try {
          lockFd = fs.openSync(lockPath, "wx", 0o600);
          fs.writeFileSync(lockFd, `${JSON.stringify({ pid: process.pid, createdAt: Date.now() })}\n`, "utf-8");
          const st = fs.fstatSync(lockFd);
          lockIno = st.ino;
          lockDev = st.dev;
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
          if (isLockStaleAndDead(lockPath, this.lockStaleMs)) {
            let reclaimFd: number | undefined;
            try {
              reclaimFd = fs.openSync(reclaimLockPath, "wx", 0o600);
              fs.writeFileSync(reclaimFd, `${JSON.stringify({ pid: process.pid, createdAt: Date.now() })}\n`, "utf-8");
              if (isLockStaleAndDead(lockPath, this.lockStaleMs)) {
                const replacementPath = `${lockPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.new`;
                let replacementFd: number | undefined;
                try {
                  replacementFd = fs.openSync(replacementPath, "wx", 0o600);
                  fs.writeFileSync(replacementFd, `${JSON.stringify({ pid: process.pid, createdAt: Date.now() })}\n`, "utf-8");
                  const st = fs.fstatSync(replacementFd);
                  fs.renameSync(replacementPath, lockPath);
                  lockFd = replacementFd;
                  lockIno = st.ino;
                  lockDev = st.dev;
                  replacementFd = undefined;
                  break;
                } finally {
                  if (replacementFd !== undefined) {
                    try { fs.closeSync(replacementFd); } catch { /* ignore */ }
                    try { fs.unlinkSync(replacementPath); } catch { /* ignore */ }
                  }
                }
              }
            } catch (reclaimErr) {
              if ((reclaimErr as NodeJS.ErrnoException)?.code === "EEXIST" && isLockStaleAndDead(reclaimLockPath, this.lockStaleMs)) {
                try { fs.unlinkSync(reclaimLockPath); } catch { /* ignore */ }
              }
            } finally {
              if (reclaimFd !== undefined) {
                try { fs.closeSync(reclaimFd); } catch { /* ignore */ }
                try { fs.unlinkSync(reclaimLockPath); } catch { /* ignore */ }
              }
            }
            continue;
          }
          if (Date.now() >= deadline) {
            throw new Error(`Timed out acquiring auth store lock: ${lockPath}`);
          }
          await sleep(Math.min(LOCK_RETRY_DELAY_MS, Math.max(1, deadline - Date.now())));
        }
      }

      const heartbeatIntervalMs = Math.max(25, Math.min(2_000, Math.floor(this.lockStaleMs / 3)));
      heartbeat = setInterval(() => {
        if (lockFd === undefined) return;
        try {
          const now = new Date();
          fs.futimesSync(lockFd, now, now);
        } catch {
          /* ignore */
        }
      }, heartbeatIntervalMs);
      heartbeat.unref?.();

      return await fn();
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (lockFd !== undefined) {
        try { fs.closeSync(lockFd); } catch { /* ignore */ }
        try {
          const currentStat = fs.statSync(lockPath);
          if (currentStat.ino === lockIno && currentStat.dev === lockDev) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          /* lock already absent */
        }
      }
    }
  }
}
