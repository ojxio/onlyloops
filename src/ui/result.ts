export const exitStates = {
  0: "ok", 1: "failed", 2: "usage", 3: "needs_input", 4: "dependency_missing", 6: "conflict",
} as const;

type Exit = keyof typeof exitStates;
type Cause = { message: string; check_command?: string; fix?: string; status?: string; evidence?: string };

export class CliError extends Error {
  constructor(
    readonly code: string,
    readonly exit: Exclude<Exit, 0>,
    readonly causes: Cause[],
    readonly next: string[],
    readonly command?: string,
  ) {
    super(causes[0]?.message ?? code);
  }
}

export function emitResult(command: string, result: {
  code: string;
  exit?: Exit;
  data?: object;
  causes?: Cause[];
  next?: string[];
  humanAction?: string;
  retryable?: boolean;
}): void {
  const exit = result.exit ?? 0;
  process.exitCode = exit;
  console.log(JSON.stringify({
    event: "result", schema_version: 1, command, ok: exit === 0,
    state: exitStates[exit], code: result.code, exit_code: exit, data: result.data ?? {},
    requires_human_action: exit === 3 || !!result.humanAction,
    human_action: result.humanAction ?? null, causes: result.causes ?? [],
    next_commands: result.next ?? [], retryable: result.retryable ?? false,
  }));
}

export function reportFailure(command: string, failure: CliError, json: boolean): void {
  if (json) return emitResult(command, failure);
  console.error(`${failure.message}\nNext: ${failure.next[0]}`);
  process.exitCode = failure.exit;
}
