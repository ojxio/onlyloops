import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  DEFAULT_MISS_GRACE_MS,
  isValidTimeZone,
  nextOccurrenceUtc,
  rowToDraft,
  rowToExecution,
  rowToTask,
  rowToVersion,
  sha256Hex,
  type ClaimOnceResult,
  type PersonalDraftLedgerRecord,
  type PersonalExecutionRecord,
  type PersonalExecutionStatus,
  type PersonalLedgerStatus,
  type PersonalMentionRef,
  type PersonalScheduleSpec,
  type PersonalTaskKind,
  type PersonalTaskPayload,
  type PersonalTaskRecord,
  type PersonalTaskStatus,
  type PersonalTaskVersionRecord,
} from "./personal-send-tz.js";

export {
  DEFAULT_MISS_GRACE_MS,
  isValidTimeZone,
  nextOccurrenceUtc,
  resolveLocalTimeUtc,
  sha256Hex,
  type ClaimOnceResult,
  type PersonalDraftLedgerRecord,
  type PersonalExecutionRecord,
  type PersonalExecutionStatus,
  type PersonalLedgerStatus,
  type PersonalMentionRef,
  type PersonalScheduleSpec,
  type PersonalTaskKind,
  type PersonalTaskPayload,
  type PersonalTaskRecord,
  type PersonalTaskStatus,
  type PersonalTaskVersionRecord,
} from "./personal-send-tz.js";

interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const require = createRequire(import.meta.url);

function openSqlite(filePath: string): SqliteDb {
  const mod = require("node:sqlite") as { DatabaseSync: new (p: string) => SqliteDb };
  if (filePath !== ":memory:") {
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  }
  const db = new mod.DatabaseSync(filePath);
  if (filePath !== ":memory:" && existsSync(filePath)) {
    try { chmodSync(filePath, 0o600); } catch { /* best-effort on filesystems without POSIX modes */ }
  }
  return db;
}


export class PersonalSendStore {
  private readonly db: SqliteDb;
  private closed = false;

  constructor(readonly dbPath = ":memory:") {
    this.db = openSqlite(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS personal_draft_ledger (
        draft_id TEXT PRIMARY KEY,
        draft_key TEXT NOT NULL,
        account_id TEXT NOT NULL,
        owner_actor_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        confirm_chat_id TEXT NOT NULL,
        open_message_id TEXT,
        status TEXT NOT NULL,
        original_status TEXT,
        native_message_id TEXT,
        message_id TEXT,
        client_message_key TEXT,
        error_code TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        reconciled_at_ms INTEGER,
        reconciled_by TEXT,
        reconcile_source TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pdl_key ON personal_draft_ledger(draft_key);

      CREATE TABLE IF NOT EXISTS personal_tasks (
        task_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        owner_actor_id TEXT NOT NULL,
        status TEXT NOT NULL,
        active_version INTEGER,
        pending_version INTEGER,
        kind TEXT NOT NULL,
        timezone TEXT NOT NULL,
        schedule_json TEXT NOT NULL,
        start_at_utc INTEGER NOT NULL,
        end_at_utc INTEGER,
        max_runs INTEGER,
        runs_claimed INTEGER NOT NULL DEFAULT 0,
        miss_grace_ms INTEGER NOT NULL,
        next_run_at_utc INTEGER,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS personal_task_versions (
        task_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        account_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_label TEXT,
        target_chat_id TEXT,
        payload_json TEXT,
        content_sha256 TEXT NOT NULL,
        payload_redacted INTEGER NOT NULL DEFAULT 0,
        approved_by TEXT,
        approved_at_ms INTEGER,
        expires_at_ms INTEGER,
        confirm_chat_id TEXT,
        confirm_card_id TEXT,
        confirm_expires_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (task_id, version),
        FOREIGN KEY (task_id) REFERENCES personal_tasks(task_id)
      );

      CREATE TABLE IF NOT EXISTS personal_executions (
        execution_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        scheduled_at_utc INTEGER NOT NULL,
        status TEXT NOT NULL,
        original_status TEXT,
        native_message_id TEXT,
        message_id TEXT,
        client_message_key TEXT,
        error_code TEXT,
        claimed_at_ms INTEGER NOT NULL,
        finished_at_ms INTEGER,
        reconciled_by TEXT,
        reconcile_source TEXT,
        reconciled_at_ms INTEGER,
        UNIQUE(task_id, scheduled_at_utc),
        FOREIGN KEY (task_id) REFERENCES personal_tasks(task_id)
      );
    `);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw error;
    }
  }

  /** On process restart, convert any in-flight committing entries to unknown; expire unconfirmed drafts. */
  recoverOnStartup(nowMs = Date.now()): { unknownDrafts: number; unknownExecutions: number; expiredDrafts: number } {
    return this.tx(() => {
      const d1 = this.db.prepare(
        "UPDATE personal_draft_ledger SET status='unknown', original_status=COALESCE(original_status, 'committing'), error_code=COALESCE(error_code, 'process_restart'), updated_at_ms=? WHERE status='committing'",
      ).run(nowMs);
      const d2 = this.db.prepare(
        "UPDATE personal_draft_ledger SET status='expired', updated_at_ms=? WHERE status='pending'",
      ).run(nowMs);
      const e1 = this.db.prepare(
        "UPDATE personal_executions SET status='unknown', original_status=COALESCE(original_status, 'committing'), error_code=COALESCE(error_code, 'process_restart'), finished_at_ms=? WHERE status='committing'",
      ).run(nowMs);
      this.db.prepare(
        "UPDATE personal_tasks SET status='paused', next_run_at_utc=NULL, updated_at_ms=? WHERE status='active' AND task_id IN (SELECT task_id FROM personal_executions WHERE status IN ('committing', 'unknown'))",
      ).run(nowMs);
      return {
        unknownDrafts: Number(d1.changes),
        unknownExecutions: Number(e1.changes),
        expiredDrafts: Number(d2.changes),
      };
    });
  }

  recordDraft(input: {
    draftId: string;
    draftKey: string;
    accountId: string;
    ownerActorId: string;
    targetId: string;
    confirmChatId: string;
    openMessageId?: string;
    clientMessageKey?: string;
    nowMs?: number;
  }): void {
    const now = input.nowMs ?? Date.now();
    this.tx(() => {
      this.db.prepare(`
        INSERT INTO personal_draft_ledger (
          draft_id, draft_key, account_id, owner_actor_id, target_id,
          confirm_chat_id, open_message_id, status, client_message_key,
          created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
      `).run(
        input.draftId, input.draftKey, input.accountId, input.ownerActorId, input.targetId,
        input.confirmChatId, input.openMessageId ?? null, input.clientMessageKey ?? null, now, now,
      );
    });
  }

  setDraftCardId(draftId: string, openMessageId: string, nowMs = Date.now()): void {
    this.db.prepare(
      "UPDATE personal_draft_ledger SET open_message_id=?, updated_at_ms=? WHERE draft_id=?",
    ).run(openMessageId, nowMs, draftId);
  }

  /** Atomically claim a pending draft for sending; returns false if already claimed or terminal. */
  claimDraftCommit(draftId: string, clientMessageKey: string, nowMs = Date.now()): boolean {
    return this.tx(() => {
      const r = this.db.prepare(
        "UPDATE personal_draft_ledger SET status='committing', client_message_key=?, updated_at_ms=? WHERE draft_id=? AND status='pending'",
      ).run(clientMessageKey, nowMs, draftId);
      return Number(r.changes) === 1;
    });
  }

  finishDraft(
    draftId: string,
    status: Exclude<PersonalLedgerStatus, "pending" | "committing">,
    receipt?: { nativeMessageId?: string; messageId?: string; clientMessageKey?: string; errorCode?: string },
    nowMs = Date.now(),
  ): void {
    this.db.prepare(`
      UPDATE personal_draft_ledger
      SET status=?,
          original_status=CASE WHEN status='unknown' AND original_status IS NOT NULL THEN original_status ELSE COALESCE(original_status, ?) END,
          native_message_id=COALESCE(?, native_message_id),
          message_id=COALESCE(?, message_id),
          client_message_key=COALESCE(?, client_message_key),
          error_code=COALESCE(?, error_code),
          updated_at_ms=?
      WHERE draft_id=?
    `).run(
      status, status,
      receipt?.nativeMessageId ?? null,
      receipt?.messageId ?? null,
      receipt?.clientMessageKey ?? null,
      receipt?.errorCode ?? null,
      nowMs,
      draftId,
    );
  }

  getDraft(draftId: string): PersonalDraftLedgerRecord | undefined {
    const row = this.db.prepare("SELECT * FROM personal_draft_ledger WHERE draft_id=?").get(draftId);
    return row ? rowToDraft(row) : undefined;
  }

  findDraftByKey(draftKey: string): PersonalDraftLedgerRecord | undefined {
    const row = this.db.prepare(
      "SELECT * FROM personal_draft_ledger WHERE draft_key=? ORDER BY created_at_ms DESC LIMIT 1",
    ).get(draftKey);
    return row ? rowToDraft(row) : undefined;
  }

  createTask(input: {
    taskId?: string;
    accountId: string;
    ownerActorId: string;
    kind: PersonalTaskKind;
    timezone: string;
    schedule: PersonalScheduleSpec;
    startAtUtcMs: number;
    endAtUtcMs?: number;
    maxRuns?: number;
    missGraceMs?: number;
    targetId: string;
    targetLabel?: string;
    targetChatId?: string;
    payload: PersonalTaskPayload;
    payloadRedacted?: boolean;
    confirmChatId?: string;
    confirmCardId?: string;
    confirmExpiresAtMs: number;
    nowMs?: number;
  }): { task: PersonalTaskRecord; version: PersonalTaskVersionRecord } {
    if (!isValidTimeZone(input.timezone)) {
      throw new Error(`Invalid IANA timezone: ${input.timezone}`);
    }
    const taskId = input.taskId ?? `pt_${randomUUID()}`;
    const now = input.nowMs ?? Date.now();
    const payloadJson = JSON.stringify(input.payload);
    const contentSha256 = sha256Hex(payloadJson);
    return this.tx(() => {
      this.db.prepare(`
        INSERT INTO personal_tasks (
          task_id, account_id, owner_actor_id, status, active_version, pending_version,
          kind, timezone, schedule_json, start_at_utc, end_at_utc, max_runs,
          runs_claimed, miss_grace_ms, next_run_at_utc, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, 'pending_confirm', NULL, 1, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)
      `).run(
        taskId, input.accountId, input.ownerActorId, input.kind, input.timezone,
        JSON.stringify(input.schedule), input.startAtUtcMs, input.endAtUtcMs ?? null,
        input.maxRuns ?? null, input.missGraceMs ?? DEFAULT_MISS_GRACE_MS, now, now,
      );
      this.db.prepare(`
        INSERT INTO personal_task_versions (
          task_id, version, account_id, target_id, target_label, target_chat_id,
          payload_json, content_sha256, payload_redacted, expires_at_ms,
          confirm_chat_id, confirm_card_id, confirm_expires_at_ms, created_at_ms
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        taskId, input.accountId, input.targetId, input.targetLabel ?? null, input.targetChatId ?? null,
        payloadJson, contentSha256, input.payloadRedacted ? 1 : 0, input.endAtUtcMs ?? null,
        input.confirmChatId ?? null, input.confirmCardId ?? null, input.confirmExpiresAtMs, now,
      );
      return {
        task: this.getTask(taskId)!,
        version: this.getTaskVersion(taskId, 1)!,
      };
    });
  }

  setVersionCardId(taskId: string, version: number, cardId: string): void {
    this.db.prepare(
      "UPDATE personal_task_versions SET confirm_card_id=? WHERE task_id=? AND version=?",
    ).run(cardId, taskId, version);
  }

  /** Approve a pending task version. Enforces owner, account, card, chat, and TTL binding. */
  approveTaskVersion(input: {
    taskId: string;
    version: number;
    actorId: string;
    accountId: string;
    confirmChatId?: string;
    confirmCardId?: string;
    nowMs?: number;
  }): { ok: boolean; reason?: string; task?: PersonalTaskRecord } {
    const now = input.nowMs ?? Date.now();
    return this.tx(() => {
      const taskRow = this.db.prepare("SELECT * FROM personal_tasks WHERE task_id=?").get(input.taskId);
      if (!taskRow) return { ok: false, reason: "not_found" };
      const task = rowToTask(taskRow);
      if (task.status === "revoked") return { ok: false, reason: "revoked" };
      if (task.ownerActorId !== input.actorId) return { ok: false, reason: "unauthorized" };
      if (task.accountId !== input.accountId) return { ok: false, reason: "account_mismatch" };
      if (task.pendingVersion !== input.version) return { ok: false, reason: "version_mismatch" };
      const verRow = this.db.prepare(
        "SELECT * FROM personal_task_versions WHERE task_id=? AND version=?",
      ).get(input.taskId, input.version);
      if (!verRow) return { ok: false, reason: "version_missing" };
      const ver = rowToVersion(verRow);
      if (!ver.confirmChatId || !input.confirmChatId || ver.confirmChatId !== input.confirmChatId) {
        return { ok: false, reason: "chat_mismatch" };
      }
      if (!ver.confirmCardId || !input.confirmCardId || ver.confirmCardId !== input.confirmCardId) {
        return { ok: false, reason: "card_mismatch" };
      }
      if (ver.confirmExpiresAtMs !== undefined && now > ver.confirmExpiresAtMs) {
        if (task.status === "pending_confirm") {
          this.db.prepare("UPDATE personal_tasks SET status='expired', pending_version=NULL, updated_at_ms=? WHERE task_id=?").run(now, input.taskId);
        } else {
          // Revision confirm timed out: old version MUST remain paused.
          this.db.prepare("UPDATE personal_tasks SET pending_version=NULL, updated_at_ms=? WHERE task_id=?").run(now, input.taskId);
        }
        return { ok: false, reason: "confirm_expired" };
      }
      const nextAfter = Math.max(task.startAtUtcMs, now);
      const nextRun = nextOccurrenceUtc(task.schedule, task.timezone, nextAfter, task.endAtUtcMs);
      if (nextRun === undefined) {
        this.db.prepare("UPDATE personal_tasks SET status='expired', pending_version=NULL, next_run_at_utc=NULL, updated_at_ms=? WHERE task_id=?").run(now, input.taskId);
        return { ok: false, reason: "schedule_expired" };
      }
      this.db.prepare(
        "UPDATE personal_task_versions SET approved_by=?, approved_at_ms=? WHERE task_id=? AND version=?",
      ).run(input.actorId, now, input.taskId, input.version);
      this.db.prepare(`
        UPDATE personal_tasks
        SET status='active', active_version=?, pending_version=NULL, next_run_at_utc=?, updated_at_ms=?
        WHERE task_id=?
      `).run(input.version, nextRun, now, input.taskId);
      return { ok: true, task: this.getTask(input.taskId)! };
    });
  }

  /** Pause old version immediately and create a pending revision requiring re-confirmation. */
  beginEditTask(input: {
    taskId: string;
    actorId: string;
    targetId: string;
    targetLabel?: string;
    targetChatId?: string;
    payload: PersonalTaskPayload;
    payloadRedacted?: boolean;
    confirmChatId?: string;
    confirmExpiresAtMs: number;
    nowMs?: number;
  }): { ok: boolean; reason?: string; task?: PersonalTaskRecord; version?: PersonalTaskVersionRecord } {
    const now = input.nowMs ?? Date.now();
    return this.tx(() => {
      const task = this.getTask(input.taskId);
      if (!task) return { ok: false, reason: "not_found" };
      if (task.ownerActorId !== input.actorId) return { ok: false, reason: "unauthorized" };
      if (task.status === "revoked" || task.status === "completed" || task.status === "expired") {
        return { ok: false, reason: task.status };
      }
      const maxRow = this.db.prepare(
        "SELECT MAX(version) AS mv FROM personal_task_versions WHERE task_id=?",
      ).get(input.taskId);
      const nextVersion = Number(maxRow?.mv ?? 0) + 1;
      const payloadJson = JSON.stringify(input.payload);
      this.db.prepare(`
        INSERT INTO personal_task_versions (
          task_id, version, account_id, target_id, target_label, target_chat_id,
          payload_json, content_sha256, payload_redacted, expires_at_ms,
          confirm_chat_id, confirm_expires_at_ms, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.taskId, nextVersion, task.accountId, input.targetId, input.targetLabel ?? null,
        input.targetChatId ?? null, payloadJson, sha256Hex(payloadJson),
        input.payloadRedacted ? 1 : 0, task.endAtUtcMs ?? null,
        input.confirmChatId ?? null, input.confirmExpiresAtMs, now,
      );
      // Pause old version immediately while awaiting confirmation for the new version.
      this.db.prepare(
        "UPDATE personal_tasks SET status='paused', pending_version=?, next_run_at_utc=NULL, updated_at_ms=? WHERE task_id=?",
      ).run(nextVersion, now, input.taskId);
      return {
        ok: true,
        task: this.getTask(input.taskId)!,
        version: this.getTaskVersion(input.taskId, nextVersion)!,
      };
    });
  }

  /** Expire a timed-out confirmation. Old active version remains paused. */
  expirePendingVersion(taskId: string, version: number, nowMs = Date.now()): boolean {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (!task || task.pendingVersion !== version) return false;
      const nextStatus: PersonalTaskStatus = task.status === "pending_confirm" ? "expired" : "paused";
      this.db.prepare(
        "UPDATE personal_tasks SET status=?, pending_version=NULL, updated_at_ms=? WHERE task_id=?",
      ).run(nextStatus, nowMs, taskId);
      return true;
    });
  }

  pauseTask(taskId: string, actorId: string, nowMs = Date.now()): { ok: boolean; reason?: string; task?: PersonalTaskRecord } {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (!task) return { ok: false, reason: "not_found" };
      if (task.ownerActorId !== actorId) return { ok: false, reason: "unauthorized" };
      if (task.status === "revoked") return { ok: false, reason: "revoked" };
      if (task.status !== "active") return { ok: false, reason: "not_active" };
      this.db.prepare(
        "UPDATE personal_tasks SET status='paused', next_run_at_utc=NULL, updated_at_ms=? WHERE task_id=?",
      ).run(nowMs, taskId);
      return { ok: true, task: this.getTask(taskId)! };
    });
  }

  /** Revoke permanently. Deterministic against concurrent claimOnce under BEGIN IMMEDIATE. */
  revokeTask(taskId: string, actorId: string, nowMs = Date.now()): {
    ok: boolean;
    reason?: string;
    hasInFlight: boolean;
    task?: PersonalTaskRecord;
  } {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (!task) return { ok: false, reason: "not_found", hasInFlight: false };
      if (task.ownerActorId !== actorId) return { ok: false, reason: "unauthorized", hasInFlight: false };
      this.db.prepare(
        "UPDATE personal_tasks SET status='revoked', pending_version=NULL, next_run_at_utc=NULL, updated_at_ms=? WHERE task_id=?",
      ).run(nowMs, taskId);
      const inFlightRow = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM personal_executions WHERE task_id=? AND status='committing'",
      ).get(taskId);
      return {
        ok: true,
        hasInFlight: Number(inFlightRow?.cnt ?? 0) > 0,
        task: this.getTask(taskId)!,
      };
    });
  }

  /** Resume a paused task for FUTURE periods only (never resends missed/unknown periods). */
  resumeTask(taskId: string, actorId: string, nowMs = Date.now()): {
    ok: boolean;
    reason?: string;
    task?: PersonalTaskRecord;
  } {
    return this.tx(() => {
      const task = this.getTask(taskId);
      if (!task) return { ok: false, reason: "not_found" };
      if (task.ownerActorId !== actorId) return { ok: false, reason: "unauthorized" };
      if (task.status === "revoked") return { ok: false, reason: "revoked" };
      if (task.status !== "paused") return { ok: false, reason: "not_paused" };
      if (task.activeVersion === undefined) return { ok: false, reason: "no_active_version" };
      const unresolved = this.db.prepare(
        "SELECT COUNT(*) AS cnt FROM personal_executions WHERE task_id=? AND status IN ('committing', 'unknown')",
      ).get(taskId);
      if (Number(unresolved?.cnt ?? 0) > 0) return { ok: false, reason: "unresolved_unknown" };
      if (task.endAtUtcMs !== undefined && nowMs > task.endAtUtcMs) {
        this.db.prepare("UPDATE personal_tasks SET status='expired', updated_at_ms=? WHERE task_id=?").run(nowMs, taskId);
        return { ok: false, reason: "expired" };
      }
      const nextRun = nextOccurrenceUtc(task.schedule, task.timezone, nowMs, task.endAtUtcMs);
      if (nextRun === undefined) {
        this.db.prepare("UPDATE personal_tasks SET status='expired', updated_at_ms=? WHERE task_id=?").run(nowMs, taskId);
        return { ok: false, reason: "expired" };
      }
      this.db.prepare(
        "UPDATE personal_tasks SET status='active', pending_version=NULL, next_run_at_utc=?, updated_at_ms=? WHERE task_id=?",
      ).run(nextRun, nowMs, taskId);
      return { ok: true, task: this.getTask(taskId)! };
    });
  }

  /**
   * Atomically claim one due execution for a scheduled task.
   * - Never claims early (nowMs < scheduledAtUtcMs).
   * - Late beyond missGraceMs -> records skipped_missed and advances next run.
   * - Otherwise writes committing BEFORE outbound transport is ever invoked.
   */
  claimOnce(input: {
    taskId: string;
    scheduledAtUtcMs: number;
    accountId: string;
    nowMs?: number;
    clientMessageKey?: string;
    verifyTarget?: (version: PersonalTaskVersionRecord) => boolean;
  }): ClaimOnceResult {
    const now = input.nowMs ?? Date.now();
    return this.tx(() => {
      const task = this.getTask(input.taskId);
      if (!task) return { outcome: "not_found" };
      if (task.status !== "active" || task.activeVersion === undefined) {
        return { outcome: "not_active", task };
      }
      if (task.accountId !== input.accountId) return { outcome: "account_mismatch", task };
      if (task.endAtUtcMs !== undefined && now > task.endAtUtcMs) {
        this.db.prepare(
          "UPDATE personal_tasks SET status='expired', next_run_at_utc=NULL, updated_at_ms=? WHERE task_id=?",
        ).run(now, task.taskId);
        return { outcome: "expired", task: this.getTask(task.taskId)! };
      }
      if (now < input.scheduledAtUtcMs) return { outcome: "not_due", task };
      const existing = this.db.prepare(
        "SELECT execution_id FROM personal_executions WHERE task_id=? AND scheduled_at_utc=?",
      ).get(task.taskId, input.scheduledAtUtcMs);
      if (existing) return { outcome: "already_claimed", task };

      const version = this.getTaskVersion(task.taskId, task.activeVersion);
      if (!version || !version.payload || version.accountId !== input.accountId) {
        return { outcome: "version_missing", task };
      }
      if (input.verifyTarget && !input.verifyTarget(version)) {
        this.db.prepare(
          "UPDATE personal_tasks SET status='paused', next_run_at_utc=NULL, updated_at_ms=? WHERE task_id=?",
        ).run(now, task.taskId);
        return { outcome: "target_unverified", task: this.getTask(task.taskId)!, version };
      }

      const executionId = `pe_${randomUUID()}`;
      const late = now - input.scheduledAtUtcMs > task.missGraceMs;
      const status: PersonalExecutionStatus = late ? "skipped_missed" : "committing";
      const clientMessageKey = late ? undefined : (input.clientMessageKey ?? `cmk_${randomUUID()}`);

      this.db.prepare(`
        INSERT INTO personal_executions (
          execution_id, task_id, version, scheduled_at_utc, status,
          client_message_key, claimed_at_ms, finished_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        executionId, task.taskId, version.version, input.scheduledAtUtcMs, status,
        clientMessageKey ?? null, now, late ? now : null,
      );

      const runsClaimed = late ? task.runsClaimed : task.runsClaimed + 1;
      const hitMax = task.kind === "once"
        || (task.maxRuns !== undefined && runsClaimed >= task.maxRuns);
      const nextAfter = late ? Math.max(input.scheduledAtUtcMs + 60_000, now + 1) : input.scheduledAtUtcMs + 60_000;
      const nextRun = hitMax
        ? undefined
        : nextOccurrenceUtc(task.schedule, task.timezone, nextAfter, task.endAtUtcMs);
      const nextStatus: PersonalTaskStatus = nextRun === undefined ? "completed" : "active";

      this.db.prepare(
        "UPDATE personal_tasks SET runs_claimed=?, next_run_at_utc=?, status=?, updated_at_ms=? WHERE task_id=?",
      ).run(runsClaimed, nextRun ?? null, nextStatus, now, task.taskId);

      const execution = this.getExecution(executionId)!;
      return {
        outcome: late ? "skipped_missed" : "claimed",
        execution,
        task: this.getTask(task.taskId)!,
        version,
      };
    });
  }

  completeExecution(
    executionId: string,
    status: "sent" | "failed" | "unknown",
    receipt?: { nativeMessageId?: string; messageId?: string; clientMessageKey?: string; errorCode?: string },
    nowMs = Date.now(),
  ): PersonalExecutionRecord | undefined {
    return this.tx(() => {
      this.db.prepare(`
        UPDATE personal_executions
        SET status=?,
            original_status=COALESCE(original_status, ?),
            native_message_id=COALESCE(?, native_message_id),
            message_id=COALESCE(?, message_id),
            client_message_key=COALESCE(?, client_message_key),
            error_code=COALESCE(?, error_code),
            finished_at_ms=?
        WHERE execution_id=? AND status='committing'
      `).run(
        status, status,
        receipt?.nativeMessageId ?? null,
        receipt?.messageId ?? null,
        receipt?.clientMessageKey ?? null,
        receipt?.errorCode ?? null,
        nowMs,
        executionId,
      );
      const updated = this.getExecution(executionId);
      if (status === "unknown" && updated?.status === "unknown") {
        this.db.prepare(
          "UPDATE personal_tasks SET status='paused', next_run_at_utc=NULL, updated_at_ms=? WHERE task_id=? AND status='active'",
        ).run(nowMs, updated.taskId);
      }
      return updated;
    });
  }

  /**
   * Owner manual resolution for an `unknown` execution. Preserves `original_status='unknown'`
   * and never resends the affected period.
   */
  reconcileExecution(input: {
    executionId: string;
    taskId?: string;
    actorId: string;
    resolution: "confirmed_sent" | "confirmed_not_sent_skip";
    source: string;
    nowMs?: number;
  }): { ok: boolean; reason?: string; execution?: PersonalExecutionRecord } {
    const now = input.nowMs ?? Date.now();
    return this.tx(() => {
      const exec = this.getExecution(input.executionId);
      if (!exec) return { ok: false, reason: "not_found" };
      if (input.taskId !== undefined && exec.taskId !== input.taskId) {
        return { ok: false, reason: "task_mismatch" };
      }
      const task = this.getTask(exec.taskId);
      if (!task || task.ownerActorId !== input.actorId) return { ok: false, reason: "unauthorized" };
      if (exec.status !== "unknown") return { ok: false, reason: "not_unknown" };
      this.db.prepare(`
        UPDATE personal_executions
        SET status=?,
            original_status=COALESCE(original_status, 'unknown'),
            reconciled_by=?,
            reconcile_source=?,
            reconciled_at_ms=?
        WHERE execution_id=?
      `).run(input.resolution, input.actorId, input.source.slice(0, 120), now, input.executionId);
      return { ok: true, execution: this.getExecution(input.executionId)! };
    });
  }

  /** Scrub payload text from terminal tasks once all executions are settled/reconciled. */
  pruneSensitivePayloads(): number {
    return this.tx(() => {
      const r = this.db.prepare(`
        UPDATE personal_task_versions
        SET payload_json=NULL, payload_redacted=1
        WHERE payload_json IS NOT NULL
          AND task_id IN (
            SELECT t.task_id FROM personal_tasks t
            WHERE t.status IN ('revoked', 'expired', 'completed')
              AND NOT EXISTS (
                SELECT 1 FROM personal_executions e
                WHERE e.task_id = t.task_id AND e.status IN ('committing', 'unknown')
              )
          )
      `).run();
      return Number(r.changes);
    });
  }

  getTask(taskId: string): PersonalTaskRecord | undefined {
    const row = this.db.prepare("SELECT * FROM personal_tasks WHERE task_id=?").get(taskId);
    return row ? rowToTask(row) : undefined;
  }

  getTaskVersion(taskId: string, version: number): PersonalTaskVersionRecord | undefined {
    const row = this.db.prepare(
      "SELECT * FROM personal_task_versions WHERE task_id=? AND version=?",
    ).get(taskId, version);
    return row ? rowToVersion(row) : undefined;
  }

  getExecution(executionId: string): PersonalExecutionRecord | undefined {
    const row = this.db.prepare("SELECT * FROM personal_executions WHERE execution_id=?").get(executionId);
    return row ? rowToExecution(row) : undefined;
  }

  listTasks(accountId?: string): PersonalTaskRecord[] {
    const rows = accountId
      ? this.db.prepare("SELECT * FROM personal_tasks WHERE account_id=? ORDER BY created_at_ms DESC").all(accountId)
      : this.db.prepare("SELECT * FROM personal_tasks ORDER BY created_at_ms DESC").all();
    return rows.map(rowToTask);
  }

  listDueTasks(nowMs: number, accountId?: string): PersonalTaskRecord[] {
    const rows = accountId
      ? this.db.prepare(
          "SELECT * FROM personal_tasks WHERE status='active' AND account_id=? AND next_run_at_utc IS NOT NULL AND next_run_at_utc <= ? ORDER BY next_run_at_utc ASC",
        ).all(accountId, nowMs)
      : this.db.prepare(
          "SELECT * FROM personal_tasks WHERE status='active' AND next_run_at_utc IS NOT NULL AND next_run_at_utc <= ? ORDER BY next_run_at_utc ASC",
        ).all(nowMs);
    return rows.map(rowToTask);
  }

  listExecutions(taskId: string): PersonalExecutionRecord[] {
    const rows = this.db.prepare(
      "SELECT * FROM personal_executions WHERE task_id=? ORDER BY scheduled_at_utc DESC",
    ).all(taskId);
    return rows.map(rowToExecution);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
