import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { addBounded } from "./feishu-anchors.js";

export type PersonalLedgerStatus =
  | "pending"
  | "committing"
  | "sent"
  | "failed"
  | "unknown"
  | "cancelled"
  | "superseded"
  | "expired";

export interface PersonalLedgerEntry {
  draftId: string;
  draftKey: string;
  accountId: string;
  ownerActorId: string;
  targetId: string;
  status: PersonalLedgerStatus;
  originalStatus?: PersonalLedgerStatus;
  nativeMessageId?: string;
  messageId?: string;
  clientMessageKey?: string;
  errorCode?: string;
  updatedAtMs: number;
}

interface LedgerSnapshot {
  version: 1;
  entries: PersonalLedgerEntry[];
  echoIds: string[];
}

const MAX_ENTRIES = 512;
const MAX_ECHO_IDS = 1024;
const BLOCKING_STATUSES = new Set<PersonalLedgerStatus>([
  "pending",
  "committing",
  "sent",
  "unknown",
]);

/**
 * Minimal durable 0600 JSON ledger for immediate personal sends.
 * Never persists raw message text, cookies, or credentials.
 */
export class PersonalSendLedger {
  private readonly entries = new Map<string, PersonalLedgerEntry>();
  private readonly echoIds = new Set<string>();
  private corrupt = false;

  constructor(private readonly filePath?: string) {
    this.load();
  }

  get isCorrupt(): boolean {
    return this.corrupt;
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.corrupt = true;
        return;
      }
      const snap = parsed as Partial<LedgerSnapshot>;
      if (Array.isArray(snap.entries)) {
        for (const entry of snap.entries.slice(-MAX_ENTRIES)) {
          if (entry && typeof entry.draftId === "string" && typeof entry.draftKey === "string") {
            this.entries.set(entry.draftId, entry);
          }
        }
      }
      if (Array.isArray(snap.echoIds)) {
        for (const id of snap.echoIds.slice(-MAX_ECHO_IDS)) {
          if (typeof id === "string" && id) this.echoIds.add(id);
        }
      }
    } catch {
      // Preserve the corrupt file on disk and fail closed on any subsequent write.
      this.corrupt = true;
    }
  }

  private persist(): void {
    if (this.corrupt) {
      throw new Error("Personal send ledger is corrupt; refusing to overwrite existing file");
    }
    if (!this.filePath) return;
    mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const snapshot: LedgerSnapshot = {
      version: 1,
      entries: [...this.entries.values()].slice(-MAX_ENTRIES),
      echoIds: [...this.echoIds.values()].slice(-MAX_ECHO_IDS),
    };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore unsupported filesystems.
    }
  }

  private trimEntries(): void {
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  recoverOnStartup(nowMs = Date.now()): { unknown: number; expired: number } {
    if (this.corrupt) return { unknown: 0, expired: 0 };
    let unknown = 0;
    let expired = 0;
    for (const entry of this.entries.values()) {
      if (entry.status === "committing") {
        entry.originalStatus ??= "committing";
        entry.status = "unknown";
        entry.errorCode ??= "process_restart";
        entry.updatedAtMs = nowMs;
        unknown++;
      } else if (entry.status === "pending") {
        entry.status = "expired";
        entry.updatedAtMs = nowMs;
        expired++;
      }
    }
    if (unknown > 0 || expired > 0) this.persist();
    return { unknown, expired };
  }

  /** Returns false if an active or unresolved record already exists for `draftKey`. */
  recordPending(input: {
    draftId: string;
    draftKey: string;
    accountId: string;
    ownerActorId: string;
    targetId: string;
    clientMessageKey: string;
    nowMs?: number;
  }): boolean {
    if (this.corrupt) return false;
    const existing = this.findByKey(input.draftKey);
    if (existing && BLOCKING_STATUSES.has(existing.status)) return false;
    this.entries.set(input.draftId, {
      draftId: input.draftId,
      draftKey: input.draftKey,
      accountId: input.accountId,
      ownerActorId: input.ownerActorId,
      targetId: input.targetId,
      status: "pending",
      clientMessageKey: input.clientMessageKey,
      updatedAtMs: input.nowMs ?? Date.now(),
    });
    this.trimEntries();
    this.persist();
    return true;
  }

  claimCommit(draftId: string, clientMessageKey: string, nowMs = Date.now()): boolean {
    if (this.corrupt) return false;
    const entry = this.entries.get(draftId);
    if (!entry || entry.status !== "pending") return false;
    entry.status = "committing";
    entry.clientMessageKey = clientMessageKey;
    entry.updatedAtMs = nowMs;
    this.persist();
    return true;
  }

  finish(
    draftId: string,
    status: Exclude<PersonalLedgerStatus, "pending" | "committing">,
    meta?: {
      nativeMessageId?: string;
      messageId?: string;
      clientMessageKey?: string;
      errorCode?: string;
    },
    nowMs = Date.now(),
  ): void {
    const entry = this.entries.get(draftId);
    if (!entry) return;
    entry.status = status;
    entry.originalStatus ??= status;
    if (meta?.nativeMessageId) entry.nativeMessageId = meta.nativeMessageId;
    if (meta?.messageId) entry.messageId = meta.messageId;
    if (meta?.clientMessageKey) entry.clientMessageKey = meta.clientMessageKey;
    if (meta?.errorCode) entry.errorCode = meta.errorCode;
    entry.updatedAtMs = nowMs;
    if (status === "sent") {
      if (meta?.nativeMessageId) addBounded(this.echoIds, meta.nativeMessageId, MAX_ECHO_IDS);
      if (meta?.messageId) addBounded(this.echoIds, meta.messageId, MAX_ECHO_IDS);
    }
    if (!this.corrupt) this.persist();
  }

  findByKey(draftKey: string): PersonalLedgerEntry | undefined {
    const list = [...this.entries.values()];
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]!.draftKey === draftKey) return list[i];
    }
    return undefined;
  }

  get(draftId: string): PersonalLedgerEntry | undefined {
    return this.entries.get(draftId);
  }

  addEcho(id?: string): void {
    this.addEchoes([id]);
  }

  addEchoes(ids: ReadonlyArray<string | undefined>): void {
    if (this.corrupt) return;
    let changed = false;
    for (const id of ids) {
      if (!id) continue;
      addBounded(this.echoIds, id, MAX_ECHO_IDS);
      changed = true;
    }
    if (changed) this.persist();
  }

  hasEcho(id?: string): boolean {
    return Boolean(id && this.echoIds.has(id));
  }
}
