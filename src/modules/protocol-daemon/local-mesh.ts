import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SandboxMode } from "../sandbox-guard/sandbox.js";
import type { SessionRegistration, WakeItem } from "../session-mesh/index.js";
import { OnlyLoopsDaemon, type DaemonSessionFactory, type OnlyLoopsDaemonOptions } from "./index.js";

export interface PreparedExternalSession {
  sessionId: string;
  sessionToken: string;
  daemonUrl: string;
  sessionEnv: Record<string, string>;
}

export interface LocalMeshHostOptions {
  sessionsRoot: string;
  factory: DaemonSessionFactory;
  defaultSandboxMode?: SandboxMode;
  isolateSessionTrees?: boolean;
  meshOptions?: OnlyLoopsDaemonOptions["meshOptions"];
  env?: NodeJS.ProcessEnv;
}

export interface LocalMeshHost {
  readonly enabled: boolean;
  readonly url: string | undefined;
  start(): Promise<string | undefined>;
  prepare(sessionId: string): PreparedExternalSession | undefined;
  prepareAsync(sessionId: string): Promise<PreparedExternalSession | undefined>;
  register(params: {
    sessionId: string;
    sessionDir: string;
    cwd: string;
    name?: string;
    sandboxMode?: SandboxMode;
    kernel: SessionRegistration["kernel"];
    sessionToken: string;
    onWake?: (item: WakeItem) => void;
  }): void;
  close(): Promise<void>;
}

function makeShortSocketDir(): string {
  const preferred = os.tmpdir();
  const base = Buffer.byteLength(path.join(preferred, "ol-123456/d.sock")) <= 96 ? preferred : "/tmp";
  return fs.mkdtempSync(path.join(base, "ol-"));
}

/**
 * Per-process Unix-socket OnlyLoopsDaemon that lets CLI, ACP, and Feishu sessions
 * spawn, steer, wait on, peek, and stop child sessions without manually running
 * `onlyloops daemon` first. Automatically disabled when ONLYLOOPS_DAEMON_URL is
 * already set in the environment (prevents nested daemons).
 */
export function createLocalMeshHost(options: LocalMeshHostOptions): LocalMeshHost {
  const env = options.env ?? process.env;
  const enabled = !env.ONLYLOOPS_DAEMON_URL?.trim();
  let daemon: OnlyLoopsDaemon | undefined;
  let socketDir: string | undefined;
  let starting: Promise<string | undefined> | undefined;
  let closed = false;

  const start = async (): Promise<string | undefined> => {
    if (!enabled || closed) return undefined;
    if (daemon?.url) return daemon.url;
    return (starting ??= (async () => {
      const dir = makeShortSocketDir();
      socketDir = dir;
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Best effort when filesystem ignores chmod.
      }
      const next = new OnlyLoopsDaemon({
        sessionsRoot: options.sessionsRoot,
        factory: options.factory,
        defaultSandboxMode: options.defaultSandboxMode,
        isolateSessionTrees: options.isolateSessionTrees,
        meshOptions: options.meshOptions,
      });
      try {
        const info = await next.listenUnix(path.join(dir, "d.sock"));
        if (closed) {
          await next.close();
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
          socketDir = undefined;
          return undefined;
        }
        daemon = next;
        return info.url;
      } catch (error) {
        await next.close().catch(() => {});
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
        socketDir = undefined;
        starting = undefined;
        throw error;
      }
    })());
  };

  const prepare = (sessionId: string): PreparedExternalSession | undefined => {
    if (!enabled || closed || !daemon?.url) return undefined;
    const sessionToken = crypto.randomBytes(16).toString("hex");
    return {
      sessionId,
      sessionToken,
      daemonUrl: daemon.url,
      sessionEnv: {
        ONLYLOOPS_SESSION_ID: sessionId,
        ONLYLOOPS_DAEMON_TOKEN: sessionToken,
        ONLYLOOPS_DAEMON_URL: daemon.url,
      },
    };
  };

  return {
    enabled,
    get url() { return daemon?.url; },
    start,
    prepare,
    async prepareAsync(sessionId) {
      if (!enabled || closed) return undefined;
      await start();
      return prepare(sessionId);
    },
    register(params) {
      if (!daemon || closed) return;
      daemon.registerExternalSession({ ...params, replaceExternal: true });
    },
    async close() {
      if (closed) return;
      closed = true;
      const pending = starting;
      if (pending) await pending.catch(() => {});
      const active = daemon;
      daemon = undefined;
      const dir = socketDir;
      socketDir = undefined;
      if (active) await active.close().catch(() => {});
      if (dir) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    },
  };
}
