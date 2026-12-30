import { createHash } from "node:crypto";

export type PersonalLedgerStatus =
  | "pending"
  | "committing"
  | "sent"
  | "failed"
  | "unknown"
  | "cancelled"
  | "superseded"
  | "expired";

export type PersonalTaskStatus =
  | "pending_confirm"
  | "active"
  | "paused"
  | "revoked"
  | "expired"
  | "completed";

export type PersonalTaskKind = "once" | "recurring";

export type PersonalExecutionStatus =
  | "committing"
  | "sent"
  | "failed"
  | "unknown"
  | "skipped_missed"
  | "confirmed_sent"
  | "confirmed_not_sent_skip";

export type PersonalScheduleSpec =
  | { kind: "once"; runAtUtcMs: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; weekdays: number[]; hour: number; minute: number };

export interface PersonalMentionRef {
  id: string;
  name?: string;
}

export interface PersonalTaskPayload {
  text: string;
  mentions?: PersonalMentionRef[];
  replyTo?: string;
  rootId?: string;
  threadId?: string;
  replyInThread?: boolean;
}

export interface PersonalDraftLedgerRecord {
  draftId: string;
  draftKey: string;
  accountId: string;
  ownerActorId: string;
  targetId: string;
  confirmChatId: string;
  openMessageId?: string;
  status: PersonalLedgerStatus;
  originalStatus?: PersonalLedgerStatus;
  nativeMessageId?: string;
  messageId?: string;
  clientMessageKey?: string;
  errorCode?: string;
  createdAtMs: number;
  updatedAtMs: number;
  reconciledAtMs?: number;
  reconciledBy?: string;
  reconcileSource?: string;
}

export interface PersonalTaskRecord {
  taskId: string;
  accountId: string;
  ownerActorId: string;
  status: PersonalTaskStatus;
  activeVersion?: number;
  pendingVersion?: number;
  kind: PersonalTaskKind;
  timezone: string;
  schedule: PersonalScheduleSpec;
  startAtUtcMs: number;
  endAtUtcMs?: number;
  maxRuns?: number;
  runsClaimed: number;
  missGraceMs: number;
  nextRunAtUtcMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface PersonalTaskVersionRecord {
  taskId: string;
  version: number;
  accountId: string;
  targetId: string;
  targetLabel?: string;
  targetChatId?: string;
  payload?: PersonalTaskPayload;
  contentSha256: string;
  payloadRedacted: boolean;
  approvedBy?: string;
  approvedAtMs?: number;
  expiresAtMs?: number;
  confirmChatId?: string;
  confirmCardId?: string;
  confirmExpiresAtMs?: number;
  createdAtMs: number;
}

export interface PersonalExecutionRecord {
  executionId: string;
  taskId: string;
  version: number;
  scheduledAtUtcMs: number;
  status: PersonalExecutionStatus;
  originalStatus?: PersonalExecutionStatus;
  nativeMessageId?: string;
  messageId?: string;
  clientMessageKey?: string;
  errorCode?: string;
  claimedAtMs: number;
  finishedAtMs?: number;
  reconciledBy?: string;
  reconcileSource?: string;
  reconciledAtMs?: number;
}

export interface ClaimOnceResult {
  outcome:
    | "claimed"
    | "not_found"
    | "not_active"
    | "not_due"
    | "already_claimed"
    | "skipped_missed"
    | "expired"
    | "account_mismatch"
    | "target_unverified"
    | "version_missing";
  execution?: PersonalExecutionRecord;
  task?: PersonalTaskRecord;
  version?: PersonalTaskVersionRecord;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

function getLocalParts(utcMs: number, timeZone: string): LocalDateParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(new Date(utcMs))) {
    parts[p.type] = p.value;
  }
  const hourRaw = Number(parts.hour ?? 0);
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: hourRaw === 24 ? 0 : hourRaw,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAY_MAP[parts.weekday ?? ""] ?? 0,
  };
}

/** Validate an IANA timezone name via Intl.DateTimeFormat. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a local wall-clock time (Y-M-D H:M) in an IANA timezone to UTC ms.
 * - DST gap (nonexistent local time): returns null so the occurrence is skipped.
 * - DST fold (repeated local time): returns the EARLIEST matching UTC instant.
 */
export function resolveLocalTimeUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number | null {
  const targetNaive = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Sample offsets across +/-26h around naive time to find all candidate UTC offsets.
  const offsets = new Set<number>();
  for (const deltaHours of [-26, -12, -2, 0, 2, 12, 26]) {
    const probe = targetNaive + deltaHours * 3_600_000;
    const lp = getLocalParts(probe, timeZone);
    const localAsUtc = Date.UTC(lp.year, lp.month - 1, lp.day, lp.hour, lp.minute, lp.second, 0);
    offsets.add(localAsUtc - probe);
  }
  const matches: number[] = [];
  for (const offset of offsets) {
    const candidate = targetNaive - offset;
    const lp = getLocalParts(candidate, timeZone);
    if (lp.year === year && lp.month === month && lp.day === day && lp.hour === hour && lp.minute === minute) {
      matches.push(candidate);
    }
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => a - b);
  return matches[0]!;
}

/**
 * Compute the next valid scheduled UTC occurrence strictly >= afterUtcMs.
 * Skips nonexistent DST spring-forward times and selects the first occurrence
 * on DST fall-back repeats.
 */
export function nextOccurrenceUtc(
  schedule: PersonalScheduleSpec,
  timeZone: string,
  afterUtcMs: number,
  endAtUtcMs?: number,
): number | undefined {
  if (!isValidTimeZone(timeZone)) return undefined;
  if (schedule.kind === "once") {
    if (schedule.runAtUtcMs < afterUtcMs) return undefined;
    if (endAtUtcMs !== undefined && schedule.runAtUtcMs > endAtUtcMs) return undefined;
    return schedule.runAtUtcMs;
  }
  const start = getLocalParts(afterUtcMs, timeZone);
  const allowedDays = schedule.kind === "weekly" ? new Set(schedule.weekdays) : undefined;
  // Scan up to 400 local calendar days to cover leap years and sparse weekly rules.
  for (let offset = 0; offset < 400; offset++) {
    const probeDate = new Date(Date.UTC(start.year, start.month - 1, start.day + offset, 12, 0, 0));
    const y = probeDate.getUTCFullYear();
    const m = probeDate.getUTCMonth() + 1;
    const d = probeDate.getUTCDate();
    if (allowedDays && !allowedDays.has(probeDate.getUTCDay())) continue;
    const candidate = resolveLocalTimeUtc(y, m, d, schedule.hour, schedule.minute, timeZone);
    if (candidate === null) continue; // DST gap -> skip
    if (candidate < afterUtcMs) continue;
    if (endAtUtcMs !== undefined && candidate > endAtUtcMs) return undefined;
    return candidate;
  }
  return undefined;
}

export const DEFAULT_MISS_GRACE_MS = 5 * 60_000;

function asStr(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}
function asNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function rowToDraft(row: Record<string, unknown>): PersonalDraftLedgerRecord {
  return {
    draftId: String(row.draft_id),
    draftKey: String(row.draft_key),
    accountId: String(row.account_id),
    ownerActorId: String(row.owner_actor_id),
    targetId: String(row.target_id),
    confirmChatId: String(row.confirm_chat_id),
    openMessageId: asStr(row.open_message_id),
    status: String(row.status) as PersonalLedgerStatus,
    originalStatus: asStr(row.original_status) as PersonalLedgerStatus | undefined,
    nativeMessageId: asStr(row.native_message_id),
    messageId: asStr(row.message_id),
    clientMessageKey: asStr(row.client_message_key),
    errorCode: asStr(row.error_code),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    reconciledAtMs: asNum(row.reconciled_at_ms),
    reconciledBy: asStr(row.reconciled_by),
    reconcileSource: asStr(row.reconcile_source),
  };
}

export function rowToTask(row: Record<string, unknown>): PersonalTaskRecord {
  return {
    taskId: String(row.task_id),
    accountId: String(row.account_id),
    ownerActorId: String(row.owner_actor_id),
    status: String(row.status) as PersonalTaskStatus,
    activeVersion: asNum(row.active_version),
    pendingVersion: asNum(row.pending_version),
    kind: String(row.kind) as PersonalTaskKind,
    timezone: String(row.timezone),
    schedule: JSON.parse(String(row.schedule_json)) as PersonalScheduleSpec,
    startAtUtcMs: Number(row.start_at_utc),
    endAtUtcMs: asNum(row.end_at_utc),
    maxRuns: asNum(row.max_runs),
    runsClaimed: Number(row.runs_claimed),
    missGraceMs: Number(row.miss_grace_ms),
    nextRunAtUtcMs: asNum(row.next_run_at_utc),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export function rowToVersion(row: Record<string, unknown>): PersonalTaskVersionRecord {
  const payloadRaw = asStr(row.payload_json);
  return {
    taskId: String(row.task_id),
    version: Number(row.version),
    accountId: String(row.account_id),
    targetId: String(row.target_id),
    targetLabel: asStr(row.target_label),
    targetChatId: asStr(row.target_chat_id),
    payload: payloadRaw ? (JSON.parse(payloadRaw) as PersonalTaskPayload) : undefined,
    contentSha256: String(row.content_sha256),
    payloadRedacted: Boolean(row.payload_redacted),
    approvedBy: asStr(row.approved_by),
    approvedAtMs: asNum(row.approved_at_ms),
    expiresAtMs: asNum(row.expires_at_ms),
    confirmChatId: asStr(row.confirm_chat_id),
    confirmCardId: asStr(row.confirm_card_id),
    confirmExpiresAtMs: asNum(row.confirm_expires_at_ms),
    createdAtMs: Number(row.created_at_ms),
  };
}

export function rowToExecution(row: Record<string, unknown>): PersonalExecutionRecord {
  return {
    executionId: String(row.execution_id),
    taskId: String(row.task_id),
    version: Number(row.version),
    scheduledAtUtcMs: Number(row.scheduled_at_utc),
    status: String(row.status) as PersonalExecutionStatus,
    originalStatus: asStr(row.original_status) as PersonalExecutionStatus | undefined,
    nativeMessageId: asStr(row.native_message_id),
    messageId: asStr(row.message_id),
    clientMessageKey: asStr(row.client_message_key),
    errorCode: asStr(row.error_code),
    claimedAtMs: Number(row.claimed_at_ms),
    finishedAtMs: asNum(row.finished_at_ms),
    reconciledBy: asStr(row.reconciled_by),
    reconcileSource: asStr(row.reconcile_source),
    reconciledAtMs: asNum(row.reconciled_at_ms),
  };
}

/**
 * Durable SQLite store for immediate personal-send attempts and scheduled tasks.
 * All competing state transitions (pause/edit/revoke/claimOnce) serialize under
 * SQLite BEGIN IMMEDIATE transactions.
 */
