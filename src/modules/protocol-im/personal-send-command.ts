import type { BashRunRequest, BashRunResult, OnlyLoopsModule } from "../../core/types.js";
import type { PersonalDraftStartResult, PersonalMentionRef } from "./personal-send.js";

export const PERSONAL_SEND_DRAFT_COMMAND = "personal_send_draft";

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
 * Accepts either:
 *   personal_send_draft <<'EOF'
 *   {...json...}
 *   EOF
 * or:
 *   personal_send_draft --json '<single-quoted json>'
 */
export function parsePersonalSendCommand(command: string): { ok: true; payload: PersonalSendCommandPayload } | { ok: false; error: string } {
  const trimmed = command.trim();
  // Form 1: heredoc (safe for multiline message bodies).
  const heredoc = /^personal_send_draft[ \t]+<<'([A-Za-z0-9_]+)'\r?\n([\s\S]*?)\r?\n\1$/.exec(trimmed);
  let jsonRaw: string | undefined;
  if (heredoc) {
    jsonRaw = heredoc[2];
  } else {
    // Form 2: --json '<literal>' with no trailing shell operators.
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
      return { ok: false, error: `Field "${key}" is controlled by the host and cannot be supplied by the caller.` };
    }
  }
  if (typeof rec.to !== "string" || !rec.to.trim()) {
    return { ok: false, error: "Field \"to\" must be a non-empty string." };
  }
  if (typeof rec.text !== "string" || !rec.text.trim()) {
    return { ok: false, error: "Field \"text\" must be a non-empty string." };
  }
  if (rec.replyTo !== undefined && typeof rec.replyTo !== "string") {
    return { ok: false, error: "Field \"replyTo\" must be a string." };
  }
  if (rec.replyInThread !== undefined && typeof rec.replyInThread !== "boolean") {
    return { ok: false, error: "Field \"replyInThread\" must be a boolean." };
  }
  let mentions: PersonalMentionRef[] | undefined;
  if (rec.mentions !== undefined) {
    if (!Array.isArray(rec.mentions)) {
      return { ok: false, error: "Field \"mentions\" must be an array." };
    }
    mentions = [];
    for (const item of rec.mentions) {
      if (!item || typeof item !== "object" || typeof (item as { id?: unknown }).id !== "string" || !(item as { id: string }).id.trim()) {
        return { ok: false, error: "Each mention must have a non-empty string \"id\"." };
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
 * Intercept `personal_send_draft` inside `beforeBash` using the same in-process
 * `runBuiltin` pattern as `feishu-history.ts`, preserving `src/core/` unchanged
 * and the single `bash` tool surface.
 */
export function createPersonalSendModule(startDraft: StartPersonalDraftFn): OnlyLoopsModule {
  return {
    name: "personal-send",
    beforeBash(req) {
      const firstToken = req.command.trim().split(/\s+/)[0];
      if (firstToken !== PERSONAL_SEND_DRAFT_COMMAND) return;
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
