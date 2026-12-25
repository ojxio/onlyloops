import type { BashRunRequest, BashRunResult, OnlyLoopsModule } from "../../core/types.js";
import { parseStandaloneWsInvocation, runWsCommand } from "./cli.js";
import type { WorkspaceProvider } from "./types.js";

export interface WorkspaceModuleOptions {
  confirmDelete?: (target: string) => Promise<boolean>;
  redact?: (text: string) => string;
}

/**
 * Host module that intercepts standalone `onlyloops ws ...` invocations in `beforeBash`
 * and executes them via `runBuiltin` inside the host process (supporting `--no-net` sandboxes).
 * Intentionally defines NO `promptFragment` to preserve zero resident prompt delta.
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
        const timeout = AbortSignal.timeout(Math.max(1, Math.min(30_000, Math.floor(run.timeoutSeconds * 1000))));
        const signal = AbortSignal.any([
          timeout,
          ...(run.signal ? [run.signal] : []),
          ...(run.detachSignal ? [run.detachSignal] : []),
        ]);
        const result = await runWsCommand(args!, provider, {
          signal,
          maxOutputChars: run.maxOutputChars,
          confirmDelete: options.confirmDelete,
        });
        const output = options.redact ? options.redact(result.output) : result.output;
        return {
          output: output.slice(0, run.maxOutputChars),
          truncated: result.truncated || output.length > run.maxOutputChars,
          exitCode: result.exitCode,
          aborted: signal.aborted,
          timedOut: timeout.aborted,
          durationMs: Date.now() - start,
          backend: "workspace",
        };
      }
      return { request: { runBuiltin } };
    },
  };
}
