import type { BashRunRequest, BashRunResult, OnlyLoopsModule } from "../../core/types.js";
import type { PersonalDraftStartResult, PersonalMentionRef } from "./personal-send.js";

export const PERSONAL_SEND_DRAFT_COMMAND = "personal_send_draft";

export const PERSONAL_SEND_HELP = [
  "Usage:",
  "  personal_send_draft --help",
  "  personal_send_draft --json '{\"to\":\"<oc_|nativeId|user:uid|name>\",\"text\":\"...\"}'",
  "  personal_send_draft <<'EOF'",
  '  {"to":"...","text":"multiline...","replyTo":"<nativeMsgId>","replyInThread":true,"mentions":[{"id":"<nativeUid>","name":"Name"}]}',
  "  EOF",
  "",
  "Fields:",
  "  to (required): explicit target chat alias/oc_... (via chatMap), native numeric chat ID, user:<nativeUid>, or unique group name",
  "  text (required): message body (redacted before previewing if secrets match)",
  "  replyTo (optional): native numeric message ID to reply to",
  "  replyInThread (optional): boolean (topic groups clear this automatically)",
  "  mentions (optional): array of { id: native numeric user ID, name?: string }",
  "",
  "Owner confirmation is enforced by the host via an owner-only ephemeral card.",
  "Do not supply approved, ownerActorId, accountId, sessionId, allowlist, or requireConfirmation.",
].join("\n");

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

/**
 * Parse a standalone `personal_send_draft` invocation without invoking a shell.
 * Accepts heredoc (`personal_send_draft <<'EOF'\n{...}\nEOF`) for multiline text
 * or single-quoted JSON (`personal_send_draft --json '{...}'`).
 */
export function parsePersonalSendCommand(
  command: string,
): { ok: true; payload: PersonalSendCommandPayload } | { ok: false; error: string } {
  const trimmed = command.trim();
  const heredoc = /^personal_send_draft[ \t]+<<'([A-Za-z0-9_]+)'\r?\n([\s\S]*?)\r?\n\1$/.exec(trimmed);
  let jsonRaw: string | undefined;
  if (heredoc) jsonRaw = heredoc[2];
  else {
    const flag = /^personal_send_draft[ \t]+--json[ \t]+'([^']*)'$/.exec(trimmed);
    if (flag) jsonRaw = flag[1];
  }
  if (jsonRaw === undefined) {
    return {
      ok: false,
      error: `Expected standalone command: ${PERSONAL_SEND_DRAFT_COMMAND} <<'EOF'\\n{"to":"...","text":"..."}\\nEOF`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonRaw);
  } catch (error) {
    return { ok: false, error: `Invalid JSON payload: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Payload must be a JSON object." };
  }
  const rec = parsed as Record<string, unknown>;
  for (const key of FORBIDDEN_AUTHORITY_KEYS) {
    if (key in rec) {
      return { ok: false, error: `Field "${key}" is host-controlled and cannot be supplied by the caller.` };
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
    if (!Array.isArray(rec.mentions)) return { ok: false, error: 'Field "mentions" must be an array.' };
    mentions = [];
    for (const item of rec.mentions) {
      if (!item || typeof item !== "object" || typeof (item as { id?: unknown }).id !== "string" || !(item as { id: string }).id.trim()) {
        return { ok: false, error: 'Each mention must have a non-empty string "id".' };
      }
      const m = item as { id: string; name?: unknown };
      mentions.push({ id: m.id.trim(), ...(typeof m.name === "string" ? { name: m.name } : {}) });
    }
  }
  return {
    ok: true,
    payload: {
      to: rec.to.trim(),
      text: rec.text,
      ...(typeof rec.replyTo === "string" ? { replyTo: rec.replyTo.trim() } : {}),
      ...(typeof rec.replyInThread === "boolean" ? { replyInThread: rec.replyInThread } : {}),
      ...(mentions ? { mentions } : {}),
    },
  };
}

/**
 * Intercept `personal_send_draft` inside `beforeBash` using the in-process
 * `runBuiltin` hook (keeps `src/core/` untouched and the single `bash` tool).
 */
export function createPersonalSendModule(startDraft: StartPersonalDraftFn): OnlyLoopsModule {
  return {
    name: "personal-send",
    beforeBash(req) {
      const tokens = req.command.trim().split(/\s+/);
      if (tokens[0] !== PERSONAL_SEND_DRAFT_COMMAND) return;
      if (tokens.length === 2 && (tokens[1] === "--help" || tokens[1] === "-h")) {
        return {
          request: {
            runBuiltin: async (runReq) => ({
              output: PERSONAL_SEND_HELP.slice(0, runReq.maxOutputChars),
              truncated: PERSONAL_SEND_HELP.length > runReq.maxOutputChars,
              exitCode: 0,
              aborted: false,
              timedOut: false,
              durationMs: 0,
              backend: "feishu-personal",
            }),
          },
        };
      }
      const runBuiltin = async (runReq: BashRunRequest): Promise<BashRunResult> => {
        const start = Date.now();
        const parsed = parsePersonalSendCommand(req.command);
        if (!parsed.ok) {
          return {
            output: JSON.stringify({ status: "failed", error: parsed.error }),
            truncated: false,
            exitCode: 2,
            aborted: false,
            timedOut: false,
            durationMs: Date.now() - start,
            backend: "feishu-personal",
          };
        }
        try {
          const outcome = await startDraft(parsed.payload, runReq.signal);
          const output = JSON.stringify(outcome);
          return {
            output: output.slice(0, runReq.maxOutputChars),
            truncated: output.length > runReq.maxOutputChars,
            exitCode: outcome.status === "failed" ? 1 : 0,
            aborted: Boolean(runReq.signal?.aborted),
            timedOut: false,
            durationMs: Date.now() - start,
            backend: "feishu-personal",
          };
        } catch (error) {
          const output = JSON.stringify({ status: "failed", error: error instanceof Error ? error.message : String(error) });
          return {
            output: output.slice(0, runReq.maxOutputChars),
            truncated: output.length > runReq.maxOutputChars,
            exitCode: 1,
            aborted: Boolean(runReq.signal?.aborted),
            timedOut: false,
            durationMs: Date.now() - start,
            backend: "feishu-personal",
          };
        }
      };
      return { request: { runBuiltin } };
    },
  };
}
