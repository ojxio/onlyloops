import type { BashRunRequest, BashRunResult, OnlyLoopsModule } from "../../core/types.js";
import type { CommandGuardian } from "../sandbox-guard/guard.js";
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
): { cwd: string; loadProjectInstructions: false; extraEnv: Record<string, string> } {
  const paths = resolveWorkspacePaths(binding, options);
  return {
    cwd: paths.stagingDir,
    loadProjectInstructions: false,
    extraEnv: {
      ONLYLOOPS_WORKSPACE_URI: canonicalWorkspaceUri(binding),
      ONLYLOOPS_WORKSPACE_COMMAND: "onlyloops ws",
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
          timedOut: timeout.aborted && result.exitCode !== 0,
          durationMs: Date.now() - start,
          backend: "workspace",
        };
      }
      return { request: { runBuiltin } };
    },
  };
}

/**
 * Strictly identify read-only standalone `onlyloops ws ...` commands using the quote-aware
 * tokenizer (never regex heuristics). Compound or piped commands return false.
 */
export function isReadOnlyWsCommand(command: string): boolean {
  const args = parseStandaloneWsInvocation(command);
  if (!args) return false;
  const cmd = args[0];
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return true;
  if (cmd === "inspect" || cmd === "doctor" || cmd === "ls" || cmd === "status") return true;
  if (cmd === "doc") return args[1] === "fetch" || args[1] === "--help" || args[1] === "-h";
  if (cmd === "sheet") return args[1] === "get" || args[1] === "search" || args[1] === "--help" || args[1] === "-h";
  if (cmd === "board") return ["tables", "fields", "list", "search", "--help", "-h"].includes(args[1] ?? "");
  return false;
}

/**
 * Wrap a command-level guardian (e.g. `createIMApprovalGuardian`) when `createWorkspaceModule`
 * is attached so read-only `onlyloops ws` commands never trigger spurious approval prompts and
 * standalone `ws` writes delegate approval to structured post-parse `confirmAction` without
 * double-prompting. Compound/piped commands and non-ws commands still hit `guardian`.
 */
export function wrapGuardianForWorkspace(guardian: CommandGuardian): CommandGuardian {
  return (command, ctx) => {
    if (parseStandaloneWsInvocation(command)) {
      return { allow: true, riskLevel: "low" };
    }
    return guardian(command, ctx);
  };
}
