import type { OnlyLoopsModule } from "../../core/types.js";
import {
  evaluateStaticGuard,
  filterShellEnv,
  maskSecrets,
  type CommandGuardian,
  type ShellEnvPolicy,
} from "./guard.js";
import { buildSandboxSpawn, detectSandboxCapabilities, type SandboxMode } from "./sandbox.js";

export interface SandboxGuardOptions {
  sandboxMode?: SandboxMode;
  allowNetwork?: boolean;
  extraWritablePaths?: string[];
  envPolicy?: ShellEnvPolicy;
  suppressRawOutput?: boolean;
  knownSecrets?: string[] | (() => string[]);
  enableStaticGuard?: boolean;
  guardian?: CommandGuardian;
  cwd?: string;
  sessionDir?: string;
}

export function createSandboxGuardModule(
  options: SandboxGuardOptions = {},
): OnlyLoopsModule {
  const sandboxMode: SandboxMode = options.sandboxMode ?? "off";
  const enableStaticGuard = options.enableStaticGuard !== false;
  const optSecrets = options.knownSecrets;
  const getKnownSecrets: () => string[] = typeof optSecrets === "function" ? optSecrets : () => optSecrets ?? [];

  return {
    name: "sandbox-guard",
    promptFragment() {
      if (sandboxMode === "workspace-write" && options.cwd && options.sessionDir) {
        return `Sandbox: workspace-write (writes restricted to ${options.cwd} and ${options.sessionDir}).`;
      }
      if (sandboxMode === "read-only" && options.sessionDir) {
        return `Sandbox: read-only (workspace writes disabled; only ${options.sessionDir} is writable for transcript.json).`;
      }
      return undefined;
    },
    async beforeBash(req, ctx) {
      if (enableStaticGuard) {
        const staticRes = evaluateStaticGuard(req.command);
        if (!staticRes.allow) {
          return { allow: false, reason: `${staticRes.reason} [${staticRes.matchedRule}]` };
        }
      }
      if (options.guardian) {
        const decision = await options.guardian(req.command, {
          cwd: ctx.cwd,
          turn: ctx.turn,
          sessionId: ctx.sessionId,
          signal: req.signal,
          sandboxMode,
        });
        if (!decision.allow) {
          return { allow: false, reason: decision.reason ?? "Blocked by guardian approval policy." };
        }
      }

      const filteredEnv = filterShellEnv(req.env, {
        ...(options.envPolicy ?? { inherit: "all", excludeDefaultSecrets: true }),
        set: {
          ...(options.envPolicy?.set ?? {}),
          ONLYLOOPS_SESSION: req.sessionDir,
        },
      });

      const spawnOverride = buildSandboxSpawn({
        mode: sandboxMode,
        command: req.command,
        cwd: req.cwd,
        sessionDir: req.sessionDir,
        extraWritablePaths: options.extraWritablePaths,
        allowNetwork: options.allowNetwork,
      });

      return {
        allow: true,
        request: {
          ...(options.suppressRawOutput && { onChunk: undefined }),
          env: filteredEnv,
          spawnOverride,
        },
      };
    },
    afterBash(_req, res) {
      const { masked, count } = maskSecrets(res.output, getKnownSecrets());
      if (count === 0) return res;
      return { ...res, output: masked };
    },
  };
}

export {
  detectSandboxCapabilities,
  buildSandboxSpawn,
  type SandboxMode,
} from "./sandbox.js";
export {
  filterShellEnv,
  maskSecrets,
  evaluateStaticGuard,
  type ShellEnvPolicy,
  type GuardDecision,
  type CommandGuardian,
} from "./guard.js";
