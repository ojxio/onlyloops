import fs from "node:fs";
import { LocalWorkspaceProvider } from "./local.js";
import { resolveSafeStagingPath } from "./registry.js";
import { WorkspaceError, type WorkspaceProvider } from "./types.js";

const WS_HELP = `Usage: onlyloops ws <command> [options]

Commands
  inspect [--json]
  doctor [--json]
  ls [path] [--json]
  status [--quick] [--json]
  pull [--path <rel>] [--dry-run] [--json]
  push [--path <rel>] [--dry-run] [--json]
  doc fetch <target> [--json]
  doc create --title <name> (--content <text> | --body-file <rel>) [--kind docx|markdown|file] [--dry-run] [--json]
  doc update <target> (--content <text> | --body-file <rel>) [--revision-id <n>=0..] [--sha256 <hex>] [--dry-run] [--json]
  sheet get --token <tok> --sheet <name> --range <A1:B2> [--json]
  sheet set --token <tok> --sheet <name> --range <A1:B2> (--values <json> | --values-file <rel>) [--allow-overwrite] [--dry-run] [--json]
  sheet search --token <tok> --query <text> [--json]
  board tables --token <tok> [--json]
  board fields --token <tok> --table <id_or_name> [--json]
  board list --token <tok> --table <id_or_name> [--limit <n>] [--json]
  board search --token <tok> --table <id_or_name> --filter <json> [--limit <n>] [--json]
  board create --token <tok> --table <id_or_name> (--fields <json> | --fields-file <rel>) [--dry-run] [--json]
  board update --token <tok> --table <id_or_name> --record-id <id> (--fields <json> | --fields-file <rel>) [--modified <ts>] [--dry-run] [--json]
  delete <target> [--dry-run] [--json]
`;

const UNSAFE_UNQUOTED_RE = /[;&|<>`$()\r\n\0]/;

/**
 * Parse a standalone `onlyloops ws ...` command for host proxy interception.
 * Returns `undefined` for non-ws commands or any compound/piped/substituted shell syntax
 * so callers cannot piggyback arbitrary shell commands onto the host proxy.
 */
export function parseStandaloneWsInvocation(command: string): string[] | undefined {
  if (!command || /[\r\n\0]/.test(command)) return undefined;
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  const tokens: string[] = [];
  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === " " || trimmed[i] === "\t")) i++;
    if (i >= trimmed.length) break;
    let tok = "";
    let quote: "'" | '"' | undefined;
    while (i < trimmed.length) {
      const ch = trimmed[i]!;
      if (quote === "'") {
        if (ch === "'") {
          quote = undefined;
          i++;
        } else {
          tok += ch;
          i++;
        }
        continue;
      }
      if (quote === '"') {
        if (ch === '"') {
          quote = undefined;
          i++;
          continue;
        }
        if (ch === "`" || (ch === "$" && trimmed[i + 1] === "(")) return undefined;
        if (ch === "\\" && i + 1 < trimmed.length) {
          tok += trimmed[i + 1]!;
          i += 2;
          continue;
        }
        tok += ch;
        i++;
        continue;
      }
      if (ch === " " || ch === "\t") break;
      if (UNSAFE_UNQUOTED_RE.test(ch)) return undefined;
      if (ch === "'" || ch === '"') {
        quote = ch;
        i++;
        continue;
      }
      if (ch === "\\" && i + 1 < trimmed.length) {
        tok += trimmed[i + 1]!;
        i += 2;
        continue;
      }
      tok += ch;
      i++;
    }
    if (quote) return undefined;
    tokens.push(tok);
  }
  if (tokens.length < 2 || tokens[0] !== "onlyloops" || tokens[1] !== "ws") return undefined;
  return tokens.slice(2);
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
}

function parseStrictArgs(args: string[], allowedValueFlags: Set<string>, allowedBoolFlags: Set<string>): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      flags.set("help", true);
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    const inlineVal = eq >= 0 ? arg.slice(eq + 1) : undefined;
    if (allowedBoolFlags.has(name)) {
      if (inlineVal !== undefined) throw new WorkspaceError("INVALID_REQUEST", `Flag --${name} does not accept a value`);
      flags.set(name, true);
      continue;
    }
    if (allowedValueFlags.has(name)) {
      const value = inlineVal ?? args[++i];
      if (value === undefined) throw new WorkspaceError("INVALID_REQUEST", `Flag --${name} requires a value`);
      flags.set(name, value);
      continue;
    }
    throw new WorkspaceError("INVALID_REQUEST", `Unknown flag: --${name}`);
  }
  return { positionals, flags };
}

function requireFlag(flags: Map<string, string | boolean>, name: string): string {
  const val = flags.get(name);
  if (typeof val !== "string" || !val.length) {
    throw new WorkspaceError("INVALID_REQUEST", `Missing required flag --${name}`);
  }
  return val;
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkspaceError("INVALID_REQUEST", `Invalid JSON for ${label}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorkspaceError("INVALID_REQUEST", `${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function parseJsonMatrix(raw: string): unknown[][] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WorkspaceError("INVALID_REQUEST", "Invalid JSON for --values");
  }
  if (!Array.isArray(parsed) || !parsed.every((row) => Array.isArray(row))) {
    throw new WorkspaceError("INVALID_REQUEST", "--values must be a 2D JSON array");
  }
  return parsed as unknown[][];
}

export interface WsApprovalRequest {
  action: "delete" | "bulk_push" | "sheet_overwrite";
  target: string;
  detail: string;
}

export interface WsCommandContext {
  signal?: AbortSignal;
  approvalSignal?: AbortSignal;
  maxOutputChars?: number;
  stagingDir?: string;
  confirmAction?: (req: WsApprovalRequest, opts?: { signal?: AbortSignal }) => Promise<boolean>;
  confirmDelete?: (target: string) => Promise<boolean>;
}

const NON_NEGATIVE_INT_RE = /^\d+$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;

function parseStrictNonNegativeInt(raw: string, flag: string): number {
  if (!NON_NEGATIVE_INT_RE.test(raw)) {
    throw new WorkspaceError("INVALID_REQUEST", `--${flag} must be a non-negative integer (-1 and decimals/suffixes are forbidden)`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new WorkspaceError("INVALID_REQUEST", `--${flag} is out of safe integer range`);
  }
  return value;
}

function parseStrictPositiveInt(raw: string, flag: string): number {
  if (!POSITIVE_INT_RE.test(raw)) {
    throw new WorkspaceError("INVALID_REQUEST", `--${flag} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new WorkspaceError("INVALID_REQUEST", `--${flag} is out of safe integer range`);
  }
  return value;
}

function readStagingText(relPath: string, provider: WorkspaceProvider, stagingDir: string | undefined, flag: string): string {
  const baseDir = stagingDir ?? (provider.binding.kind === "local" ? provider.binding.rootPath : undefined);
  if (!baseDir) {
    throw new WorkspaceError("INVALID_REQUEST", `--${flag} requires a bound staging directory`);
  }
  const safePath = resolveSafeStagingPath(baseDir, relPath);
  if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
    throw new WorkspaceError("NOT_FOUND", `File not found in staging for --${flag}: ${relPath}`);
  }
  return fs.readFileSync(safePath, "utf-8");
}

function readInlineOrFile(
  flags: Map<string, string | boolean>,
  inlineFlag: string,
  fileFlag: string,
  provider: WorkspaceProvider,
  stagingDir?: string,
): string {
  const inline = flags.get(inlineFlag);
  const fileRel = flags.get(fileFlag);
  if (typeof inline === "string" && typeof fileRel === "string") {
    throw new WorkspaceError("INVALID_REQUEST", `Cannot combine --${inlineFlag} and --${fileFlag}`);
  }
  if (typeof fileRel === "string") {
    return readStagingText(fileRel, provider, stagingDir, fileFlag);
  }
  return requireFlag(flags, inlineFlag);
}

function readBodyContent(
  flags: Map<string, string | boolean>,
  provider: WorkspaceProvider,
  stagingDir?: string,
): string {
  return readInlineOrFile(flags, "content", "body-file", provider, stagingDir);
}

async function requestApproval(ctx: WsCommandContext, req: WsApprovalRequest): Promise<boolean> {
  const approvalSignal = ctx.approvalSignal ?? ctx.signal;
  if (ctx.confirmAction) return ctx.confirmAction(req, approvalSignal ? { signal: approvalSignal } : undefined);
  if (req.action === "delete" && ctx.confirmDelete) return ctx.confirmDelete(req.target);
  return false;
}

function helpResult(wantJson: boolean): WsCommandResult {
  if (wantJson) {
    return {
      exitCode: 0,
      output: JSON.stringify({
        command: "ws",
        commands: ["inspect", "doctor", "ls", "status", "pull", "push", "doc", "sheet", "board", "delete"],
        usage: WS_HELP.trim(),
      }),
      truncated: false,
    };
  }
  return { exitCode: 0, output: WS_HELP.trim(), truncated: false };
}

export interface WsCommandResult {
  exitCode: number;
  output: string;
  truncated: boolean;
}

function formatResult(data: unknown, maxOutputChars: number): WsCommandResult {
  const raw = JSON.stringify({ source: "untrusted workspace content", ok: true, data });
  if (raw.length <= maxOutputChars) return { exitCode: 0, output: raw, truncated: false };
  let lo = 0;
  let hi = Math.min(raw.length, maxOutputChars);
  let best = JSON.stringify({ source: "untrusted workspace content", ok: true, truncated: true, preview: "" });
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = JSON.stringify({ source: "untrusted workspace content", ok: true, truncated: true, preview: raw.slice(0, mid) });
    if (candidate.length <= maxOutputChars) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { exitCode: 0, output: best, truncated: true };
}

function formatError(code: string, message: string, exitCode: number, details?: Record<string, unknown>): WsCommandResult {
  return {
    exitCode,
    output: JSON.stringify({ ok: false, error: { code, message, ...(details ? { details } : {}) } }),
    truncated: false,
  };
}

export async function runWsCommand(
  args: string[],
  provider: WorkspaceProvider,
  ctx: WsCommandContext = {},
): Promise<WsCommandResult> {
  const maxOutputChars = ctx.maxOutputChars ?? 40_000;
  const cmd = args[0];
  const wantJson = args.includes("--json");
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    return helpResult(wantJson);
  }
  const rest = args.slice(1);
  const dryRunOpts = (flags: Map<string, string | boolean>) => ({
    signal: ctx.signal,
    dryRun: Boolean(flags.get("dry-run")),
  });

  try {
    if (cmd === "inspect") {
      const { positionals, flags } = parseStrictArgs(rest, new Set(), new Set(["json"]));
      if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
      if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
      return formatResult(await provider.inspect({ signal: ctx.signal }), maxOutputChars);
    }
    if (cmd === "doctor") {
      const { positionals, flags } = parseStrictArgs(rest, new Set(), new Set(["json"]));
      if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
      if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
      return formatResult(await provider.doctor({ signal: ctx.signal }), maxOutputChars);
    }
    if (cmd === "ls") {
      const { positionals, flags } = parseStrictArgs(rest, new Set(), new Set(["json"]));
      if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
      if (positionals.length > 1) throw new WorkspaceError("INVALID_REQUEST", "ls accepts at most one path argument");
      return formatResult(await provider.ls(positionals[0], { signal: ctx.signal }), maxOutputChars);
    }
    if (cmd === "status") {
      const { positionals, flags } = parseStrictArgs(rest, new Set(), new Set(["json", "quick"]));
      if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
      if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
      return formatResult(await provider.status({ signal: ctx.signal, quick: Boolean(flags.get("quick")) }), maxOutputChars);
    }
    if (cmd === "pull" || cmd === "push") {
      const { positionals, flags } = parseStrictArgs(rest, new Set(["path"]), new Set(["json", "dry-run"]));
      if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
      if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
      const relPath = typeof flags.get("path") === "string" ? (flags.get("path") as string) : undefined;
      if (cmd === "push" && !flags.get("dry-run") && !relPath && provider.binding.kind === "feishu-drive") {
        const preview = await provider.push({ signal: ctx.signal, dryRun: true });
        if (preview.conflicts.length > 0) {
          throw new WorkspaceError(
            "CONFLICT",
            `Remote and local both changed: ${preview.conflicts.map((c) => c.relPath).join(", ")}`,
            { conflicts: preview.conflicts },
          );
        }
        if (preview.affected.length > 1) {
          const ok = await requestApproval(ctx, {
            action: "bulk_push",
            target: provider.uri,
            detail: `Push ${preview.affected.length} files (${preview.affected.join(", ")}) to ${provider.uri}`,
          });
          if (!ok) {
            throw new WorkspaceError("PERMISSION_DENIED", "Multi-file bulk push requires explicit host approval");
          }
        }
      }
      const result = cmd === "pull"
        ? await provider.pull({ ...dryRunOpts(flags), relPath })
        : await provider.push({ ...dryRunOpts(flags), relPath });
      return formatResult(result, maxOutputChars);
    }
    if (cmd === "doc") {
      const sub = rest[0];
      if (!sub || sub === "--help" || sub === "-h") return helpResult(wantJson);
      const subArgs = rest.slice(1);
      if (sub === "fetch") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(), new Set(["json"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length !== 1) throw new WorkspaceError("INVALID_REQUEST", "doc fetch requires <target>");
        return formatResult(await provider.docFetch(positionals[0]!, { signal: ctx.signal }), maxOutputChars);
      }
      if (sub === "create") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["title", "content", "body-file", "kind"]), new Set(["json", "dry-run"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
        const kindRaw = flags.get("kind");
        const kind = kindRaw === undefined ? undefined : (kindRaw === "docx" || kindRaw === "markdown" || kindRaw === "file" ? kindRaw : undefined);
        if (kindRaw !== undefined && !kind) throw new WorkspaceError("INVALID_REQUEST", `Invalid --kind: ${String(kindRaw)}`);
        return formatResult(
          await provider.docCreate({ title: requireFlag(flags, "title"), content: readBodyContent(flags, provider, ctx.stagingDir), kind }, dryRunOpts(flags)),
          maxOutputChars,
        );
      }
      if (sub === "update") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["content", "body-file", "revision-id", "sha256"]), new Set(["json", "dry-run"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length !== 1) throw new WorkspaceError("INVALID_REQUEST", "doc update requires <target>");
        const revRaw = flags.get("revision-id");
        const expectedRevisionId = typeof revRaw === "string" ? parseStrictNonNegativeInt(revRaw, "revision-id") : undefined;
        const expectedSha256 = typeof flags.get("sha256") === "string" ? (flags.get("sha256") as string) : undefined;
        return formatResult(
          await provider.docUpdate(
            { target: positionals[0]!, content: readBodyContent(flags, provider, ctx.stagingDir), expectedRevisionId, expectedSha256 },
            dryRunOpts(flags),
          ),
          maxOutputChars,
        );
      }
      throw new WorkspaceError("INVALID_REQUEST", `Unknown doc subcommand: ${String(sub ?? "")}`);
    }
    if (cmd === "sheet") {
      const sub = rest[0];
      if (!sub || sub === "--help" || sub === "-h") return helpResult(wantJson);
      const subArgs = rest.slice(1);
      if (sub === "get") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["token", "sheet", "range"]), new Set(["json"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
        return formatResult(
          await provider.sheetGet({ token: requireFlag(flags, "token"), sheet: requireFlag(flags, "sheet"), range: requireFlag(flags, "range") }, { signal: ctx.signal }),
          maxOutputChars,
        );
      }
      if (sub === "set") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["token", "sheet", "range", "values", "values-file"]), new Set(["json", "dry-run", "allow-overwrite"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
        const allowOverwrite = Boolean(flags.get("allow-overwrite"));
        const token = requireFlag(flags, "token");
        const sheet = requireFlag(flags, "sheet");
        const range = requireFlag(flags, "range");
        const values = parseJsonMatrix(readInlineOrFile(flags, "values", "values-file", provider, ctx.stagingDir));
        if (allowOverwrite && !flags.get("dry-run") && provider.binding.kind === "feishu-drive") {
          const ok = await requestApproval(ctx, {
            action: "sheet_overwrite",
            target: `${token}:${sheet}!${range}`,
            detail: `Allow overwriting non-empty cells in ${sheet}!${range}`,
          });
          if (!ok) {
            throw new WorkspaceError("PERMISSION_DENIED", "Overwriting non-empty Sheet cells requires explicit host approval");
          }
        }
        return formatResult(
          await provider.sheetSet({ token, sheet, range, values, allowOverwrite }, dryRunOpts(flags)),
          maxOutputChars,
        );
      }
      if (sub === "search") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["token", "query"]), new Set(["json"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
        return formatResult(
          await provider.sheetSearch({ token: requireFlag(flags, "token"), query: requireFlag(flags, "query") }, { signal: ctx.signal }),
          maxOutputChars,
        );
      }
      throw new WorkspaceError("INVALID_REQUEST", `Unknown sheet subcommand: ${String(sub ?? "")}`);
    }
    if (cmd === "board") {
      const sub = rest[0];
      if (!sub || sub === "--help" || sub === "-h") return helpResult(wantJson);
      const subArgs = rest.slice(1);
      if (sub === "tables") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["token"]), new Set(["json"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
        return formatResult(await provider.boardTables(requireFlag(flags, "token"), { signal: ctx.signal }), maxOutputChars);
      }
      if (sub === "fields") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["token", "table"]), new Set(["json"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
        return formatResult(await provider.boardFields({ token: requireFlag(flags, "token"), table: requireFlag(flags, "table") }, { signal: ctx.signal }), maxOutputChars);
      }
      if (sub === "list") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["token", "table", "limit"]), new Set(["json"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
        const limitRaw = flags.get("limit");
        const limit = typeof limitRaw === "string" ? parseStrictPositiveInt(limitRaw, "limit") : undefined;
        return formatResult(await provider.boardList({ token: requireFlag(flags, "token"), table: requireFlag(flags, "table"), limit }, { signal: ctx.signal }), maxOutputChars);
      }
      if (sub === "search") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["token", "table", "filter", "limit"]), new Set(["json"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
        const limitRaw = flags.get("limit");
        const limit = typeof limitRaw === "string" ? parseStrictPositiveInt(limitRaw, "limit") : undefined;
        const filterJson = requireFlag(flags, "filter");
        parseJsonObject(filterJson, "--filter");
        return formatResult(
          await provider.boardSearch({ token: requireFlag(flags, "token"), table: requireFlag(flags, "table"), filterJson, limit }, { signal: ctx.signal }),
          maxOutputChars,
        );
      }
      if (sub === "create") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["token", "table", "fields", "fields-file"]), new Set(["json", "dry-run"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
        return formatResult(
          await provider.boardCreate({ token: requireFlag(flags, "token"), table: requireFlag(flags, "table"), fields: parseJsonObject(readInlineOrFile(flags, "fields", "fields-file", provider, ctx.stagingDir), "--fields") }, dryRunOpts(flags)),
          maxOutputChars,
        );
      }
      if (sub === "update") {
        const { positionals, flags } = parseStrictArgs(subArgs, new Set(["token", "table", "record-id", "fields", "fields-file", "modified"]), new Set(["json", "dry-run"]));
        if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
        if (positionals.length) throw new WorkspaceError("INVALID_REQUEST", `Unexpected arguments: ${positionals.join(" ")}`);
        const expectedModifiedTime = typeof flags.get("modified") === "string" ? (flags.get("modified") as string) : undefined;
        return formatResult(
          await provider.boardUpdate(
            {
              token: requireFlag(flags, "token"),
              table: requireFlag(flags, "table"),
              recordId: requireFlag(flags, "record-id"),
              fields: parseJsonObject(readInlineOrFile(flags, "fields", "fields-file", provider, ctx.stagingDir), "--fields"),
              expectedModifiedTime,
            },
            dryRunOpts(flags),
          ),
          maxOutputChars,
        );
      }
      throw new WorkspaceError("INVALID_REQUEST", `Unknown board subcommand: ${String(sub ?? "")}`);
    }
    if (cmd === "delete") {
      const { positionals, flags } = parseStrictArgs(rest, new Set(), new Set(["json", "dry-run"]));
      if (flags.get("help")) return helpResult(Boolean(flags.get("json")));
      if (positionals.length !== 1) throw new WorkspaceError("INVALID_REQUEST", "delete requires <target>");
      if (provider.binding.kind === "feishu-drive" && !provider.binding.allowDelete) {
        throw new WorkspaceError("PERMISSION_DENIED", "Workspace delete is disabled (allowDelete=false)");
      }
      if (!provider.deleteEntry) {
        throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Provider does not support delete");
      }
      const dryRun = Boolean(flags.get("dry-run"));
      if (dryRun) {
        return formatResult(await provider.deleteEntry(positionals[0]!, { signal: ctx.signal, dryRun: true, approved: false }), maxOutputChars);
      }
      const approved = await requestApproval(ctx, { action: "delete", target: positionals[0]!, detail: `Delete ${positionals[0]!}` });
      if (!approved) {
        throw new WorkspaceError("PERMISSION_DENIED", "Workspace delete requires explicit host approval");
      }
      return formatResult(await provider.deleteEntry(positionals[0]!, { signal: ctx.signal, dryRun: false, approved: true }), maxOutputChars);
    }
    throw new WorkspaceError("INVALID_REQUEST", `Unknown ws command: ${cmd}`);
  } catch (error) {
    if (error instanceof WorkspaceError) {
      const exitCode = error.code === "INVALID_REQUEST" ? 2 : 1;
      return formatError(error.code, error.message, exitCode, error.details);
    }
    return formatError("REMOTE_ERROR", error instanceof Error ? error.message : String(error), 1);
  }
}

/** Direct CLI entrypoint for `onlyloops ws ...` outside sandbox interception (local cwd default). */
export async function wsCliCommand(argv: string[], cwd = process.cwd()): Promise<void> {
  const provider = new LocalWorkspaceProvider(cwd);
  const result = await runWsCommand(argv, provider);
  process.stdout.write(result.output + "\n");
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}
