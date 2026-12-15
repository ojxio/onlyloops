import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderConfig } from "../core/types.js";
import { AuthStorage } from "../modules/discovery-router/auth-storage.js";
import { canonicalizeProviderId } from "../modules/discovery-router/builtin-providers.js";
import { exchangeGitHubCopilotToken } from "../modules/discovery-router/login.js";

export interface StoredOAuthToken {
  accessToken: string;
  refreshToken?: string;
  expiresAtMs?: number;
  baseUrl?: string;
  updatedAt: string;
}

export interface ProviderOAuthManagerOptions {
  /** Optional onlyloops-owned OAuth token cache file (0600). */
  tokenStorePath?: string;
  /** Optional Pi-aligned ~/.onlyloops/auth.json path for persisting refreshed native onlyloops OAuth credentials. */
  authStorePath?: string;
  /** Proactive refresh margin before expiry in ms (default: 60_000). */
  refreshSkewMs?: number;
  /** Maximum time to wait for the token store lock before failing without calling refresh or writing (default: 2_000). */
  lockTimeoutMs?: number;
  /** Age in ms after which an orphaned lock file is considered stale (default: 10_000). */
  lockStaleMs?: number;
  /** Injectable fetch for deterministic tests. */
  fetchFn?: typeof fetch;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const DEFAULT_LOCK_STALE_MS = 10_000;
const LOCK_RETRY_DELAY_MS = 10;

export function resolveDefaultOAuthTokenStorePath(options?: {
  onlyloopsHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const explicit = options?.onlyloopsHome?.trim();
  if (explicit) return path.join(path.resolve(explicit), "oauth-tokens.json");
  const envHome = (options?.env ?? process.env).ONLYLOOPS_HOME?.trim();
  if (envHome) return path.join(path.resolve(envHome), "oauth-tokens.json");
  return path.join(options?.homeDir ?? os.homedir(), ".onlyloops", "oauth-tokens.json");
}

function isLockFileStaleAndDead(filePath: string, staleMs: number): boolean {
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
          return false; // holder process is still alive
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "EPERM") return false; // alive under another user
        }
      }
    }
  } catch {
    /* unreadable/corrupt metadata on an already-stale lock: treat as dead */
  }
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readTokenStoreFile(storePath: string): Record<string, StoredOAuthToken> {
  if (!fs.existsSync(storePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, "utf-8")) as {
      tokens?: Record<string, StoredOAuthToken>;
    };
    const out: Record<string, StoredOAuthToken> = {};
    for (const [id, entry] of Object.entries(parsed?.tokens ?? {})) {
      if (entry && typeof entry.accessToken === "string" && entry.accessToken) {
        out[id] = entry;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Single-flight OAuth 2.0 refresh manager for model providers.
 * Refreshes expired tokens proactively (within skew window) or reactively once on HTTP 401.
 * When backed by a onlyloops-owned 0600 token store, acquires the store lock and re-reads
 * persisted credentials BEFORE invoking the remote refresh endpoint so lock timeouts never
 * burn single-use refresh tokens and concurrent writers never clobber rotated credentials.
 */
export class ProviderOAuthManager {
  private readonly cache = new Map<string, StoredOAuthToken>();
  private readonly inflight = new Map<string, Promise<string | undefined>>();
  private readonly tokenStorePath?: string;
  private readonly authStore?: AuthStorage;
  private readonly refreshSkewMs: number;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;
  private readonly fetchFn?: typeof fetch;
  private readonly now: () => number;

  constructor(options: ProviderOAuthManagerOptions = {}) {
    this.tokenStorePath = options.tokenStorePath ? path.resolve(options.tokenStorePath) : undefined;
    this.refreshSkewMs = Math.max(0, options.refreshSkewMs ?? 60_000);
    this.lockTimeoutMs = Math.max(10, options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
    this.lockStaleMs = Math.max(50, options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS);
    this.authStore = options.authStorePath
      ? new AuthStorage({
          authPath: options.authStorePath,
          lockTimeoutMs: this.lockTimeoutMs,
          lockStaleMs: this.lockStaleMs,
        })
      : undefined;
    this.fetchFn = options.fetchFn;
    this.now = options.now ?? Date.now;
    this.loadStore();
  }

  getTokenStorePath(): string | undefined {
    return this.tokenStorePath;
  }

  private loadStore(): void {
    if (!this.tokenStorePath) return;
    const disk = readTokenStoreFile(this.tokenStorePath);
    for (const [id, entry] of Object.entries(disk)) {
      this.cache.set(id, entry);
    }
  }

  private async withStoreLock<T>(fn: (diskTokens: Record<string, StoredOAuthToken>) => Promise<T>): Promise<T> {
    if (!this.tokenStorePath) {
      return fn({});
    }
    const storePath = this.tokenStorePath;
    const dir = path.dirname(storePath);
    const lockPath = `${storePath}.lock`;
    let lockFd: number | undefined;
    let lockIno: number | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    fs.mkdirSync(dir, { recursive: true });
    const deadline = Date.now() + this.lockTimeoutMs;

    const reclaimPath = `${lockPath}.reclaim`;
    try {
      while (true) {
        try {
          lockFd = fs.openSync(lockPath, "wx", 0o600);
          lockIno = fs.fstatSync(lockFd).ino;
          try {
            fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
          } catch {
            /* best effort metadata */
          }
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code !== "EEXIST") throw err;

          if (isLockFileStaleAndDead(lockPath, this.lockStaleMs)) {
            // Serialize stale-lock reclamation via an exclusive reclaim guard, re-verify staleness/dead PID
            // inside the guard, and atomically rename a freshly created lock over lockPath (no unlink race).
            let reclaimFd: number | undefined;
            try {
              reclaimFd = fs.openSync(reclaimPath, "wx", 0o600);
              try {
                fs.writeSync(reclaimFd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
              } catch {
                /* best effort metadata */
              }
              if (isLockFileStaleAndDead(lockPath, this.lockStaleMs)) {
                const replacementPath = `${lockPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.new`;
                let replacementFd: number | undefined;
                try {
                  replacementFd = fs.openSync(replacementPath, "wx", 0o600);
                  fs.writeSync(replacementFd, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
                  const replacementIno = fs.fstatSync(replacementFd).ino;
                  fs.renameSync(replacementPath, lockPath);
                  lockFd = replacementFd;
                  lockIno = replacementIno;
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
              const rCode = (reclaimErr as NodeJS.ErrnoException)?.code;
              if (rCode === "EEXIST" && isLockFileStaleAndDead(reclaimPath, this.lockStaleMs)) {
                try { fs.unlinkSync(reclaimPath); } catch { /* ignore */ }
              }
            } finally {
              if (reclaimFd !== undefined) {
                try { fs.closeSync(reclaimFd); } catch { /* ignore */ }
                try { fs.unlinkSync(reclaimPath); } catch { /* ignore */ }
              }
            }
          }

          if (Date.now() >= deadline) {
            throw new Error(`Timed out acquiring OAuth token store lock: ${lockPath}`);
          }
          await sleep(Math.min(LOCK_RETRY_DELAY_MS, Math.max(1, deadline - Date.now())));
        }
      }

      // Renew lock mtime while the active holder is in flight so slow OAuth requests are never treated as stale.
      const heartbeatMs = Math.max(10, Math.floor(this.lockStaleMs / 3));
      heartbeat = setInterval(() => {
        if (lockFd === undefined) return;
        try {
          const now = new Date();
          fs.futimesSync(lockFd, now, now);
        } catch {
          /* ignore */
        }
      }, heartbeatMs);
      heartbeat.unref?.();

      const diskTokens = readTokenStoreFile(storePath);
      return await fn(diskTokens);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (lockFd !== undefined) {
        let ownsLock = true;
        if (lockIno !== undefined) {
          try {
            ownsLock = fs.statSync(lockPath).ino === lockIno;
          } catch {
            ownsLock = false;
          }
        }
        try { fs.closeSync(lockFd); } catch { /* ignore */ }
        if (ownsLock) {
          try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
        }
      }
    }
  }

  private writeStoreUnlocked(diskTokens: Record<string, StoredOAuthToken>): void {
    if (!this.tokenStorePath) return;
    const storePath = this.tokenStorePath;
    const tmp = `${storePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, tokens: diskTokens }, null, 2) + "\n", {
      encoding: "utf-8",
      mode: 0o600,
    });
    fs.renameSync(tmp, storePath);
    try {
      fs.chmodSync(storePath, 0o600);
    } catch {
      /* best effort */
    }
  }

  private isCopilotOAuth(provider: ProviderConfig): boolean {
    return (
      canonicalizeProviderId(provider.id) === "github-copilot" ||
      (provider.authProviderId !== undefined && canonicalizeProviderId(provider.authProviderId) === "github-copilot")
    );
  }

  canRefresh(provider: ProviderConfig): boolean {
    const cached = this.cache.get(provider.id);
    const refreshToken = cached?.refreshToken ?? provider.oauth?.refreshToken;
    if (provider.authMode !== "oauth" || !refreshToken) return false;
    return Boolean(provider.oauth?.tokenUrl || this.isCopilotOAuth(provider));
  }

  private isExpired(expiresAtMs?: number): boolean {
    if (expiresAtMs === undefined || !Number.isFinite(expiresAtMs)) return false;
    return this.now() + this.refreshSkewMs >= expiresAtMs;
  }

  async resolveProvider(provider: ProviderConfig, signal?: AbortSignal): Promise<ProviderConfig> {
    if (provider.authMode !== "oauth") return provider;
    const token = await this.getAccessToken(provider, signal);
    const cachedBaseUrl = this.cache.get(provider.id)?.baseUrl;
    const nextBaseUrl = cachedBaseUrl && cachedBaseUrl !== provider.baseUrl ? cachedBaseUrl : provider.baseUrl;
    if ((token && token !== provider.apiKey) || nextBaseUrl !== provider.baseUrl) {
      return { ...provider, ...(token ? { apiKey: token } : {}), baseUrl: nextBaseUrl };
    }
    return provider;
  }

  async refreshAfterUnauthorized(
    provider: ProviderConfig,
    failedAccessToken?: string,
    signal?: AbortSignal,
  ): Promise<ProviderConfig | undefined> {
    if (!this.canRefresh(provider)) return undefined;
    const cached = this.cache.get(provider.id);
    if (cached && cached.accessToken && cached.accessToken !== failedAccessToken && !this.isExpired(cached.expiresAtMs)) {
      return { ...provider, apiKey: cached.accessToken, ...(cached.baseUrl ? { baseUrl: cached.baseUrl } : {}) };
    }
    const refreshed = await this.forceRefresh(provider, signal, failedAccessToken);
    const updatedBaseUrl = this.cache.get(provider.id)?.baseUrl;
    return refreshed
      ? { ...provider, apiKey: refreshed, ...(updatedBaseUrl ? { baseUrl: updatedBaseUrl } : {}) }
      : undefined;
  }

  async getAccessToken(provider: ProviderConfig, signal?: AbortSignal): Promise<string | undefined> {
    if (provider.authMode !== "oauth") return provider.apiKey;
    const cached = this.cache.get(provider.id);
    const currentAccess = cached?.accessToken ?? provider.apiKey;
    const expiresAtMs = cached?.expiresAtMs ?? provider.oauth?.expiresAtMs;
    if (currentAccess && !this.isExpired(expiresAtMs)) {
      return currentAccess;
    }
    if (!this.canRefresh(provider)) {
      return currentAccess;
    }
    return this.forceRefresh(provider, signal);
  }

  async forceRefresh(
    provider: ProviderConfig,
    signal?: AbortSignal,
    failedAccessToken?: string,
  ): Promise<string | undefined> {
    if (!this.canRefresh(provider)) return undefined;
    const existing = this.inflight.get(provider.id);
    if (existing) return existing;
    const promise = this.doRefresh(provider, signal, failedAccessToken).finally(() => {
      if (this.inflight.get(provider.id) === promise) {
        this.inflight.delete(provider.id);
      }
    });
    this.inflight.set(provider.id, promise);
    return promise;
  }

  private async doRefresh(
    provider: ProviderConfig,
    signal?: AbortSignal,
    failedAccessToken?: string,
  ): Promise<string | undefined> {
    const isCopilot = this.isCopilotOAuth(provider);
    const tokenUrl = provider.oauth?.tokenUrl;
    if (!tokenUrl && !isCopilot) return undefined;

    const performExchange = async (refreshToken: string): Promise<StoredOAuthToken> => {
      const doFetch = this.fetchFn ?? fetch;
      if (isCopilot) {
        const copilot = await exchangeGitHubCopilotToken(
          refreshToken,
          provider.oauth?.enterpriseDomain,
          doFetch,
          signal,
        );
        return {
          accessToken: copilot.token,
          refreshToken,
          expiresAtMs: copilot.expiresAtMs,
          baseUrl: copilot.baseUrl,
          updatedAt: new Date(this.now()).toISOString(),
        };
      }
      const useJson = provider.oauth?.tokenEncoding === "json";
      let body: string;
      let contentType: string;
      if (useJson) {
        const payload: Record<string, string> = {
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        };
        if (provider.oauth?.clientId) payload.client_id = provider.oauth.clientId;
        body = JSON.stringify(payload);
        contentType = "application/json";
      } else {
        const params = new URLSearchParams();
        params.set("grant_type", "refresh_token");
        params.set("refresh_token", refreshToken);
        if (provider.oauth?.clientId) params.set("client_id", provider.oauth.clientId);
        body = params.toString();
        contentType = "application/x-www-form-urlencoded";
      }
      const res = await doFetch(tokenUrl!, {
        method: "POST",
        headers: { "content-type": contentType, accept: "application/json" },
        body,
        signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`OAuth token refresh failed for ${provider.id} (HTTP ${res.status}): ${text.slice(0, 200)}`);
      }
      const json = (await res.json()) as Record<string, unknown>;
      const accessToken =
        typeof json.access_token === "string" && json.access_token.trim() ? json.access_token.trim() : undefined;
      if (!accessToken) {
        throw new Error(`OAuth token refresh response for ${provider.id} missing access_token`);
      }
      const nextRefresh =
        typeof json.refresh_token === "string" && json.refresh_token.trim() ? json.refresh_token.trim() : refreshToken;
      const expiresInSec =
        typeof json.expires_in === "number" && Number.isFinite(json.expires_in) ? json.expires_in : undefined;
      const expiresAtMs =
        expiresInSec !== undefined
          ? this.now() + expiresInSec * 1000
          : typeof json.expires_at === "number"
            ? json.expires_at > 1e12
              ? json.expires_at
              : json.expires_at * 1000
            : undefined;
      return {
        accessToken,
        refreshToken: nextRefresh,
        expiresAtMs,
        updatedAt: new Date(this.now()).toISOString(),
      };
    };

    // Native onlyloops auth.json OAuth credentials serialize refresh directly through AuthStorage.modify (Pi pattern).
    if (provider.authProviderId && this.authStore) {
      let resolvedAccess: string | undefined;
      await this.authStore.modify(provider.authProviderId, async (current) => {
        if (!current || current.type !== "oauth") {
          // Credential was logged out or replaced with api_key in auth.json; never resurrect it.
          this.cache.delete(provider.id);
          return undefined;
        }
        const curOAuth = current;
        const curEntry: StoredOAuthToken = {
          accessToken: curOAuth.access,
          refreshToken: curOAuth.refresh,
          expiresAtMs: curOAuth.expires || undefined,
          baseUrl: typeof curOAuth.baseUrl === "string" ? curOAuth.baseUrl : undefined,
          updatedAt: new Date(this.now()).toISOString(),
        };
        this.cache.set(provider.id, curEntry);
        const matchesFailed = failedAccessToken !== undefined && curOAuth.access === failedAccessToken;
        if (curOAuth.access && !matchesFailed && !this.isExpired(curOAuth.expires || undefined)) {
          resolvedAccess = curOAuth.access;
          return undefined;
        }
        const refreshToken = curOAuth.refresh;
        if (!refreshToken) return undefined;
        const entry = await performExchange(refreshToken);
        this.cache.set(provider.id, entry);
        resolvedAccess = entry.accessToken;
        return {
          ...(curOAuth ?? {}),
          type: "oauth",
          access: entry.accessToken,
          refresh: entry.refreshToken ?? refreshToken,
          expires: entry.expiresAtMs ?? 0,
          ...(entry.baseUrl ? { baseUrl: entry.baseUrl } : {}),
        };
      });
      return resolvedAccess;
    }

    return this.withStoreLock(async (diskTokens) => {
      const diskEntry = diskTokens[provider.id];
      if (diskEntry) {
        this.cache.set(provider.id, diskEntry);
        // Double-checked lock: if another process already rotated a valid token while we waited for the lock, reuse it.
        const matchesFailed = failedAccessToken !== undefined && diskEntry.accessToken === failedAccessToken;
        if (diskEntry.accessToken && !matchesFailed && !this.isExpired(diskEntry.expiresAtMs)) {
          return diskEntry.accessToken;
        }
      }

      const cached = this.cache.get(provider.id);
      const refreshToken = diskEntry?.refreshToken ?? cached?.refreshToken ?? provider.oauth?.refreshToken;
      if (!refreshToken) return undefined;

      const entry = await performExchange(refreshToken);
      this.cache.set(provider.id, entry);
      const latestDisk = this.tokenStorePath ? readTokenStoreFile(this.tokenStorePath) : diskTokens;
      latestDisk[provider.id] = entry;
      this.writeStoreUnlocked(latestDisk);
      return entry.accessToken;
    });
  }
}
