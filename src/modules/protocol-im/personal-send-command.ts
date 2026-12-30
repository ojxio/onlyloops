import type { BashRunRequest, BashRunResult, OnlyLoopsModule } from "../../core/types.js";
import type {
  PersonalDraftStartResult,
  PersonalMentionRef,
  PersonalRecallResult,
} from "./personal-send.js";

export const PERSONAL_SEND_COMMAND = "onlyloops feishu send --as me";

export interface PersonalSendCommandPayload {
  to: string;
  text: string;
  replyTo?: string;
  replyInThread?: boolean;
  mentions?: PersonalMentionRef[];
}

export type StartPersonalDraftFn = (
  payload: PersonalSendCommandPayload,
  signal?: AbortSignal,
) => Promise<PersonalDraftStartResult>;

export type RecallPersonalMessageFn = (
  nativeMessageId: string,
  signal?: AbortSignal,
) => Promise<PersonalRecallResult>;

export const FEISHU_SEND_HELP = [
  "Usage:",
  "  onlyloops feishu send --as bot --to <oc_chat|om_msg> --text <text> [--reply-to <om_...>] [--in-thread]",
  "  onlyloops feishu send --as me  --to <oc_|nativeId|user:uid|name> --text <text> [--reply-to <om_|nativeId>] [--in-thread] [--mention <nativeNumericUid|exactName>]",
  "  onlyloops feishu send --as me  --json <<'EOF'",
  '  {"to":"...","text":"multiline...","replyTo":"<nativeId>","replyInThread":true,"mentions":[{"id":"<uid>","name":"Name"}]}',
  "  EOF",
  "  onlyloops feishu recall --as bot --message-id <om_...>",
  "  onlyloops feishu recall --as me  --message-id <nativeId>",
  "",
  "Rules: run as a single standalone bash command (no &&, ;, pipes, or subshells).",
  "Reply targets (--reply-to) accept OpenAPI om_... IDs (strictly paired via bot read-only lookup, fail-closed) or native numeric IDs.",
  "Mentions (--mention / JSON mentions[].id) accept native numeric user IDs or exact unique person names (not ou_... open IDs).",
  "Personal sends (--as me) always require owner confirmation on an owner-only ephemeral card.",
  "After a pending draft is created, reply with exact text NO_REPLY (never echo draft text into a public reply card).",
  "Do not supply approved, ownerActorId, accountId, sessionId, allowlist, or requireConfirmation.",
].join("\n");

const FORBIDDEN_AUTHORITY_KEYS = [
  "approved",
  "ownerActorId",
  "owner_actor_id",
  "accountId",
  "account_id",
  "sessionId",
  "session_id",
  "allowlist",
  "requireConfirmation",
] as const;

type ParsedAction =
  | { ok: true; kind: "help" }
  | { ok: true; kind: "send"; payload: PersonalSendCommandPayload }
  | { ok: true; kind: "recall"; messageId: string }
  | { ok: false; error: string };

function tokenizeSimple(input: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < input.length) {
        const next = input[++i]!;
        if (next === "n") cur += "\n";
        else if (next === "t") cur += "\t";
        else cur += next;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "`" || ch === "$") {
      return null;
    }
    cur += ch;
    hasToken = true;
  }
  if (quote) return null;
  if (hasToken) out.push(cur);
  return out;
}

function validateJsonPayload(jsonRaw: string): ParsedAction {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonRaw);
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON payload: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Payload must be a JSON object." };
  }
  const rec = parsed as Record<string, unknown>;
  for (const key of FORBIDDEN_AUTHORITY_KEYS) {
    if (key in rec) {
      return {
        ok: false,
        error: `Field "${key}" is host-controlled and cannot be supplied by the caller.`,
      };
    }
  }
  if (typeof rec.to !== "string" || !rec.to.trim()) {
    return { ok: false, error: 'Field "to" must be a non-empty string.' };
  }
  if (typeof rec.text !== "string" || !rec.text.trim()) {
    return { ok: false, error: 'Field "text" must be a non-empty string.' };
  }
  if (rec.replyTo !== undefined && typeof rec.replyTo !== "string") {
    return { ok: false, error: 'Field "replyTo" must be a string.' };
  }
  if (rec.replyInThread !== undefined && typeof rec.replyInThread !== "boolean") {
    return { ok: false, error: 'Field "replyInThread" must be a boolean.' };
  }
  let mentions: PersonalMentionRef[] | undefined;
  if (rec.mentions !== undefined) {
    if (!Array.isArray(rec.mentions)) {
      return { ok: false, error: 'Field "mentions" must be an array.' };
    }
    mentions = [];
    for (const item of rec.mentions) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof (item as { id?: unknown }).id !== "string" ||
        !(item as { id: string }).id.trim()
      ) {
        return { ok: false, error: 'Each mention must have a non-empty string "id".' };
      }
      const m = item as { id: string; name?: unknown };
      mentions.push({
        id: m.id.trim(),
        ...(typeof m.name === "string" ? { name: m.name } : {}),
      });
    }
  }
  return {
    ok: true,
    kind: "send",
    payload: {
      to: rec.to.trim(),
      text: rec.text,
      ...(typeof rec.replyTo === "string" ? { replyTo: rec.replyTo.trim() } : {}),
      ...(typeof rec.replyInThread === "boolean" ? { replyInThread: rec.replyInThread } : {}),
      ...(mentions ? { mentions } : {}),
    },
  };
}

function isPersonalFeishuInvocation(command: string): boolean {
  const trimmed = command.trim();
  if (!/^onlyloops[ \t]+feishu[ \t]+(send|recall)(?:[ \t]|$)/.test(trimmed)) return false;
  if (/^onlyloops[ \t]+feishu[ \t]+send[ \t]+--as(?:[ \t]+|=)me[ \t]+--json[ \t]+<<'([A-Za-z0-9_]+)'\r?\n/.test(trimmed)) {
    return true;
  }
  const tokens = tokenizeSimple(trimmed);
  if (!tokens || tokens.length < 3 || tokens[0] !== "onlyloops" || tokens[1] !== "feishu") {
    return false;
  }
  if (tokens[2] !== "send" && tokens[2] !== "recall") return false;
  let explicitAs: string | undefined;
  let hasHelp = false;
  for (let i = 3; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "--help" || tok === "-h") {
      hasHelp = true;
    } else if (tok === "--as" && tokens[i + 1] !== undefined) {
      explicitAs = tokens[++i];
    } else if (tok.startsWith("--as=")) {
      explicitAs = tok.slice(5);
    } else if (
      tok === "--to" ||
      tok === "--text" ||
      tok === "--reply-to" ||
      tok === "--mention" ||
      tok === "--message-id" ||
      tok === "--json" ||
      tok === "--profile" ||
      tok === "--app-id"
    ) {
      // Skip the flag value so literals inside --text (e.g. "run --help") are never inspected as options.
      if (i + 1 < tokens.length) i++;
    }
  }
  if (explicitAs === "me") return true;
  if (explicitAs === "bot") return false;
  return hasHelp;
}

/**
 * Parse a standalone `onlyloops feishu send --as me ...` or
 * `onlyloops feishu recall --as me ...` invocation without invoking a shell.
 */
export function parsePersonalSendCommand(command: string): ParsedAction {
  const trimmed = command.trim();
  const heredoc =
    /^onlyloops[ \t]+feishu[ \t]+send[ \t]+--as(?:[ \t]+|=)me[ \t]+--json[ \t]+<<'([A-Za-z0-9_]+)'\r?\n([\s\S]*?)\r?\n\1$/.exec(
      trimmed,
    );
  if (heredoc) {
    return validateJsonPayload(heredoc[2] ?? "");
  }

  const tokens = tokenizeSimple(trimmed);
  if (!tokens || tokens.length < 3 || tokens[0] !== "onlyloops" || tokens[1] !== "feishu") {
    return { ok: false, error: "Invalid command syntax. Run `onlyloops feishu send --help`." };
  }
  const sub = tokens[2];
  if (tokens.includes("--help") || tokens.includes("-h")) {
    return { ok: true, kind: "help" };
  }

  if (sub === "recall") {
    let messageId = "";
    for (let i = 3; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "--as" && tokens[i + 1] === "me") i++;
      else if (tok === "--as=me") continue;
      else if (tok === "--message-id" && tokens[i + 1]) messageId = tokens[++i]!.trim();
      else if (tok.startsWith("--message-id=")) messageId = tok.slice(13).trim();
      else return { ok: false, error: `Unknown option for recall: ${tok}` };
    }
    if (!messageId) {
      return { ok: false, error: 'Missing required "--message-id <nativeId>".' };
    }
    return { ok: true, kind: "recall", messageId };
  }

  if (sub !== "send") {
    return { ok: false, error: "Expected `onlyloops feishu send` or `onlyloops feishu recall`." };
  }

  let to = "";
  let text = "";
  let replyTo: string | undefined;
  let replyInThread: boolean | undefined;
  const mentions: PersonalMentionRef[] = [];
  for (let i = 3; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "--as" && tokens[i + 1] === "me") i++;
    else if (tok === "--as=me") continue;
    else if (tok === "--json" && tokens[i + 1]) return validateJsonPayload(tokens[++i]!);
    else if (tok === "--to" && tokens[i + 1]) to = tokens[++i]!.trim();
    else if (tok.startsWith("--to=")) to = tok.slice(5).trim();
    else if (tok === "--text" && tokens[i + 1]) text = tokens[++i]!;
    else if (tok.startsWith("--text=")) text = tok.slice(7);
    else if (tok === "--reply-to" && tokens[i + 1]) replyTo = tokens[++i]!.trim();
    else if (tok.startsWith("--reply-to=")) replyTo = tok.slice(11).trim();
    else if (tok === "--in-thread") replyInThread = true;
    else if (tok === "--mention" && tokens[i + 1]) {
      const raw = tokens[++i]!.trim();
      const sep = raw.indexOf(":");
      if (sep > 0) mentions.push({ id: raw.slice(0, sep), name: raw.slice(sep + 1) });
      else if (raw) mentions.push({ id: raw });
    } else {
      return { ok: false, error: `Unknown or forbidden option: ${tok}` };
    }
  }
  if (!to || !text.trim()) {
    return { ok: false, error: 'Both "--to" and "--text" are required.' };
  }
  return {
    ok: true,
    kind: "send",
    payload: {
      to,
      text,
      ...(replyTo ? { replyTo } : {}),
      ...(replyInThread !== undefined ? { replyInThread } : {}),
      ...(mentions.length ? { mentions } : {}),
    },
  };
}

function builtinResult(
  output: string,
  exitCode: number,
  maxOutputChars: number,
  durationMs: number,
  aborted = false,
): BashRunResult {
  return {
    output: output.slice(0, maxOutputChars),
    truncated: output.length > maxOutputChars,
    exitCode,
    aborted,
    timedOut: false,
    durationMs,
    backend: "feishu-personal",
  };
}

/**
 * Intercept `onlyloops feishu send --as me` and `onlyloops feishu recall --as me`
 * in-process via `beforeBash -> runBuiltin` (0 system-prompt overhead, single bash tool).
 */
export function createPersonalSendModule(
  startDraft: StartPersonalDraftFn,
  recallMessage?: RecallPersonalMessageFn,
): OnlyLoopsModule {
  return {
    name: "personal-send",
    beforeBash(req) {
      if (!isPersonalFeishuInvocation(req.command)) return;
      const runBuiltin = async (runReq: BashRunRequest): Promise<BashRunResult> => {
        const start = Date.now();
        const parsed = parsePersonalSendCommand(req.command);
        if (!parsed.ok) {
          return builtinResult(
            JSON.stringify({ status: "failed", error: parsed.error }),
            2,
            runReq.maxOutputChars,
            Date.now() - start,
          );
        }
        if (parsed.kind === "help") {
          return builtinResult(
            FEISHU_SEND_HELP,
            0,
            runReq.maxOutputChars,
            Date.now() - start,
          );
        }
        try {
          if (parsed.kind === "recall") {
            if (!recallMessage) {
              return builtinResult(
                JSON.stringify({ status: "failed", error: "Personal recall is unavailable" }),
                1,
                runReq.maxOutputChars,
                Date.now() - start,
              );
            }
            const res = await recallMessage(parsed.messageId, runReq.signal);
            return builtinResult(
              JSON.stringify(res),
              res.status === "failed" ? 1 : 0,
              runReq.maxOutputChars,
              Date.now() - start,
              Boolean(runReq.signal?.aborted),
            );
          }
          const outcome = await startDraft(parsed.payload, runReq.signal);
          return builtinResult(
            JSON.stringify(outcome),
            outcome.status === "failed" ? 1 : 0,
            runReq.maxOutputChars,
            Date.now() - start,
            Boolean(runReq.signal?.aborted),
          );
        } catch (error) {
          return builtinResult(
            JSON.stringify({
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
            }),
            1,
            runReq.maxOutputChars,
            Date.now() - start,
            Boolean(runReq.signal?.aborted),
          );
        }
      };
      return { request: { runBuiltin } };
    },
  };
}
