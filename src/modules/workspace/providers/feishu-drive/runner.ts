import { execFile } from "node:child_process";
import { WorkspaceError } from "../../types.js";

export type LarkDriveRunner = (
  args: string[],
  input: string,
  opts?: { cwd?: string; signal?: AbortSignal },
) => Promise<string>;

export const DEFAULT_LARK_CLI_TIMEOUT_MS = 30_000;
export const DEFAULT_LARK_CLI_MAX_BUFFER = 2 * 1024 * 1024;

export const defaultLarkDriveRunner: LarkDriveRunner = (args, input, opts) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      "lark-cli",
      args,
      {
        cwd: opts?.cwd,
        signal: opts?.signal,
        timeout: DEFAULT_LARK_CLI_TIMEOUT_MS,
        maxBuffer: DEFAULT_LARK_CLI_MAX_BUFFER,
      },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const detail = stderr.trim() || stdout.trim() || error.message;
        reject(new Error(`lark-cli ${args.slice(0, 2).join(" ")} exited ${error.code ?? error.signal}: ${detail}`, { cause: error }));
      },
    );
    if (input) child.stdin?.end(input);
    else child.stdin?.end();
  });

/** Always pin `--profile` and `--as bot`; never emit `--as user` from the Drive adapter. */
export function buildBotArgs(args: string[], profile: string): string[] {
  return [...args, "--profile", profile, "--as", "bot", "--json"];
}

export function mapLarkDriveError(error: unknown, fallbackMessage = "Feishu Drive operation failed"): WorkspaceError {
  if (error instanceof WorkspaceError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();

  if (
    lower.includes("upload_all") ||
    lower.includes("overwrite-version") ||
    lower.includes("overwrite_version") ||
    (lower.includes("overwrite") && lower.includes("not supported"))
  ) {
    return new WorkspaceError(
      "CAPABILITY_UNAVAILABLE",
      "Tenant does not support Drive upload_all overwrite-version; refusing to delete and re-upload (preserves fileToken)",
      { cause: message },
    );
  }
  if (lower.includes("revision") && (lower.includes("mismatch") || lower.includes("conflict") || lower.includes("outdated") || lower.includes("stale"))) {
    return new WorkspaceError("CONFLICT", "Remote document revision changed since last fetch", { cause: message });
  }
  if (
    lower.includes("permission") ||
    lower.includes("forbidden") ||
    lower.includes("no access") ||
    lower.includes("99991663") ||
    lower.includes("99991672") ||
    lower.includes("1061004") ||
    lower.includes("1061005")
  ) {
    return new WorkspaceError(
      "PERMISSION_DENIED",
      "Bot app lacks permission for this Feishu Drive resource. Grant the bot collaborator access instead of falling back to --as user.",
      { cause: message },
    );
  }
  if (lower.includes("rate limit") || lower.includes("too many requests") || lower.includes("429") || lower.includes("99991400")) {
    return new WorkspaceError("RATE_LIMITED", "Feishu Drive API rate limit reached; retry later", { cause: message });
  }
  if (lower.includes("not found") || lower.includes("1061002") || lower.includes("404")) {
    return new WorkspaceError("NOT_FOUND", "Feishu Drive resource not found", { cause: message });
  }
  return new WorkspaceError("REMOTE_ERROR", `${fallbackMessage}: ${message}`);
}

export function parseLarkJson<T = Record<string, unknown>>(stdout: string, context: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new WorkspaceError("REMOTE_ERROR", `Invalid JSON returned by lark-cli ${context}`);
  }
  if (parsed && typeof parsed === "object" && "ok" in parsed) {
    const env = parsed as { ok?: boolean; data?: unknown; error?: { message?: string; code?: string | number } };
    if (env.ok === false) {
      const errText = [env.error?.code, env.error?.message].filter(Boolean).join(" ") || `lark-cli ${context} failed`;
      throw mapLarkDriveError(new Error(errText), context);
    }
    return (env.data ?? {}) as T;
  }
  return parsed as T;
}

export async function runLarkBotJson<T = Record<string, unknown>>(
  runner: LarkDriveRunner,
  profile: string,
  args: string[],
  input = "",
  opts?: { cwd?: string; signal?: AbortSignal },
): Promise<T> {
  const fullArgs = buildBotArgs(args, profile);
  const context = args.slice(0, 2).join(" ");
  let stdout: string;
  try {
    stdout = await runner(fullArgs, input, opts);
  } catch (error) {
    throw mapLarkDriveError(error, context);
  }
  return parseLarkJson<T>(stdout, context);
}
