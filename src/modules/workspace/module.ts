import type { BashRunRequest, BashRunResult, OnlyLoopsModule } from "../../core/types.js";
import type { SessionRuntimeState } from "../../session-runtime.js";
import { parseStandaloneWsInvocation, runWsCommand, type WsApprovalRequest } from "./cli.js";
import { canonicalWorkspaceUri, resolveWorkspacePaths } from "./registry.js";
import type { FeishuDriveWorkspaceBinding, WorkspaceProvider } from "./types.js";

export interface WorkspaceModuleOptions {
  stagingDir?: string;
  confirmAction?: (req: WsApprovalRequest, opts?: { signal?: AbortSignal }) => Promise<boolean>;
  confirmDelete?: (target: string) => Promise<boolean>;
  redact?: (text: string) => string;
}

/**
 * Mandatory kernel options when assembling a session bound to a Feishu Drive workspace.
 * Forces `loadProjectInstructions: false` so untrusted Drive `AGENTS.md` files staged under
 * `execCwd` are never injected into the system prompt (`src/runtime.ts:86-90`).
 */
export function buildFeishuWorkspaceKernelOptions(
  binding: FeishuDriveWorkspaceBinding,
  options: { onlyloopsHome?: string; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): { cwd: string; loadProjectInstructions: false; runtimeState: Pick<SessionRuntimeState, "workspace"> } {
  const paths = resolveWorkspacePaths(binding, options);
  return {
    cwd: paths.stagingDir,
    loadProjectInstructions: false,
    runtimeState: {
      workspace: {
        uri: canonicalWorkspaceUri(binding),
        command: "onlyloops ws",
      },
    },
  };
}

/**
 * Host module that intercepts standalone `onlyloops ws ...` invocations in `beforeBash`
 * and executes them via `runBuiltin` inside the host process (supporting `--no-net` sandboxes).
 * Approvals run here after structured parsing because `sandboxGuard` precedes `extraModules`.
 * Intentionally defines NO `promptFragment` to preserve zero resident prompt delta until approved.
 */
export function createWorkspaceModule(
  provider: WorkspaceProvider,
  options: WorkspaceModuleOptions = {},
): OnlyLoopsModule {
  return {
    name: "workspace",
    beforeBash(req) {
      const args = parseStandaloneWsInvocation(req.command);
      if (!args) return;
      async function runBuiltin(run: BashRunRequest): Promise<BashRunResult> {
        const start = Date.now();
        const timeout = AbortSignal.timeout(Math.max(1, Math.floor(run.timeoutSeconds * 1000)));
        const callerSignals = [
          ...(run.signal ? [run.signal] : []),
          ...(run.detachSignal ? [run.detachSignal] : []),
        ];
        const approvalSignal = callerSignals.length > 0 ? AbortSignal.any(callerSignals) : undefined;
        const signal = AbortSignal.any([timeout, ...callerSignals]);
        const result = await runWsCommand(args!, provider, {
          signal,
          approvalSignal,
          maxOutputChars: run.maxOutputChars,
          stagingDir: options.stagingDir ?? run.cwd,
          confirmAction: options.confirmAction,
          confirmDelete: options.confirmDelete,
        });
        const output = options.redact ? options.redact(result.output) : result.output;
        return {
          output: output.slice(0, run.maxOutputChars),
          truncated: result.truncated || output.length > run.maxOutputChars,
          exitCode: result.exitCode,
          aborted: approvalSignal?.aborted ?? false,
          timedOut: timeout.aborted && !result.output,
          durationMs: Date.now() - start,
          backend: "workspace",
        };
      }
      return { request: { runBuiltin } };
    },
  };
}
