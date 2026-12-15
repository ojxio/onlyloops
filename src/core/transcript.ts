import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ContextEditRecord, TranscriptItem } from "./types.js";

export interface TranscriptAdoptionResult {
  changed: boolean;
  adopted: boolean;
  error?: string;
  record?: ContextEditRecord;
}

const VALID_TYPES = new Set(["message", "function_call", "function_call_output", "reasoning"]);

export class TranscriptStore {
  readonly sessionDir: string;
  readonly transcriptPath: string;
  readonly lastGoodPath: string;
  private items: TranscriptItem[] = [];
  private savedSha = "";
  private savedLen = 0;
  private savedBytes = 0;
  private editPending = false;
  private editCount = 0;

  constructor(sessionDir: string) {
    this.sessionDir = sessionDir;
    this.transcriptPath = path.join(sessionDir, "transcript.json");
    this.lastGoodPath = path.join(sessionDir, ".state", "transcript.last_good.json");
    fs.mkdirSync(path.join(sessionDir, ".state"), { recursive: true });
  }

  getItems(): TranscriptItem[] { return this.items; }
  setItems(items: TranscriptItem[]): void { this.items = [...items]; }
  append(item: TranscriptItem): void { this.items.push(item); }
  isEditPending(): boolean { return this.editPending; }
  getEditCount(): number { return this.editCount; }

  markAccepted(): void {
    if (!this.editPending) return;
    this.editPending = false;
    this.save(true);
  }

  save(markAsGood = true): void {
    const raw = JSON.stringify({ items: this.items }, null, 2) + "\n";
    const tmp = `${this.transcriptPath}.tmp`;
    fs.writeFileSync(tmp, raw, "utf-8");
    fs.renameSync(tmp, this.transcriptPath);
    this.savedBytes = Buffer.byteLength(raw, "utf-8");
    this.savedSha = sha256(raw);
    this.savedLen = this.items.length;
    if (markAsGood && !this.editPending) fs.copyFileSync(this.transcriptPath, this.lastGoodPath);
  }

  loadFromDisk(): boolean {
    for (const candidate of [this.transcriptPath, this.lastGoodPath]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const raw = fs.readFileSync(candidate, "utf-8");
        this.items = parseAndValidateTranscript(raw);
        this.savedSha = candidate === this.transcriptPath ? sha256(raw) : "";
        this.savedBytes = Buffer.byteLength(raw, "utf-8");
        this.savedLen = this.items.length;
        return true;
      } catch { /* try fallback */ }
    }
    return false;
  }

  adoptIfEdited(turn: number, when: ContextEditRecord["when"] = "before_call"): TranscriptAdoptionResult {
    if (!fs.existsSync(this.transcriptPath)) return { changed: false, adopted: false };
    const raw = fs.readFileSync(this.transcriptPath, "utf-8");
    const currentSha = sha256(raw);
    if (currentSha === this.savedSha) return { changed: false, adopted: false };
    const tail = this.items.slice(this.savedLen);
    let parsed: TranscriptItem[];
    try {
      parsed = parseAndValidateTranscript(raw);
      validateToolPairing(parsed);
    } catch (err) {
      this.savedSha = currentSha;
      const msg = err instanceof Error ? err.message : String(err);
      return { changed: true, adopted: false, error: `transcript.json edit invalid (${msg}); previous transcript kept.` };
    }
    const oldItems = this.items.slice(0, this.savedLen);
    const bytesAfter = Buffer.byteLength(raw, "utf-8");
    const bytesSaved = this.savedBytes - bytesAfter;
    const record: ContextEditRecord = {
      turn, timestamp: new Date().toISOString(), when,
      itemsBefore: oldItems.length, itemsAfter: parsed.length,
      bytesBefore: this.savedBytes, bytesAfter, bytesSaved,
      removedCallIds: computeRemovedCallIds(oldItems, parsed),
      summary: `items ${oldItems.length} -> ${parsed.length}, bytes ${this.savedBytes} -> ${bytesAfter} (${bytesSaved >= 0 ? `-${bytesSaved}` : `+${Math.abs(bytesSaved)}`} B)`,
    };
    this.items = [...parsed, ...tail];
    this.savedSha = currentSha;
    this.savedBytes = bytesAfter;
    this.savedLen = parsed.length;
    this.editPending = true;
    this.editCount += 1;
    return { changed: true, adopted: true, record };
  }

  rollbackToLastGood(reason: string): boolean {
    if (!fs.existsSync(this.lastGoodPath)) return false;
    try {
      this.items = parseAndValidateTranscript(fs.readFileSync(this.lastGoodPath, "utf-8"));
      this.editPending = false;
      this.save(true);
      this.items.push({ type: "message", role: "developer", content: `[onlyloops] your edited transcript.json was rejected (${reason}) and reverted to the last accepted state.` });
      return true;
    } catch { return false; }
  }
}

export function parseAndValidateTranscript(raw: string): TranscriptItem[] {
  const data = JSON.parse(raw) as unknown;
  const items = data && typeof data === "object" && !Array.isArray(data) && "items" in data ? (data as { items: unknown }).items : data;
  if (!Array.isArray(items)) throw new Error('expected {"items": [...]}');
  for (let i = 0; i < items.length; i++) {
    const o = items[i] as Record<string, unknown> | null;
    if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error(`item[${i}] must be an object`);
    if (typeof o.type !== "string" || !VALID_TYPES.has(o.type)) throw new Error(`item[${i}] invalid type`);
    if (o.type === "message" && !["user", "assistant", "developer"].includes(String(o.role))) throw new Error(`item[${i}] invalid role`);
    if (o.type === "function_call" && (typeof o.call_id !== "string" || typeof o.name !== "string")) throw new Error(`item[${i}] function_call missing call_id/name`);
    if (o.type === "function_call_output" && (typeof o.call_id !== "string" || typeof o.output !== "string")) throw new Error(`item[${i}] function_call_output missing call_id/output`);
  }
  return items as TranscriptItem[];
}

export function validateToolPairing(items: TranscriptItem[]): void {
  const pending = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    if (it.type === "function_call") {
      if (pending.has(it.call_id)) throw new Error(`item[${i}] duplicate function_call "${it.call_id}"`);
      pending.add(it.call_id);
    } else if (it.type === "function_call_output") {
      if (!pending.delete(it.call_id)) throw new Error(`item[${i}] unmatched function_call_output "${it.call_id}"`);
    } else if (pending.size > 0) {
      throw new Error(`item[${i}] appears before function_call_output for ${[...pending].join(", ")}`);
    }
  }
  if (pending.size > 0) throw new Error(`missing function_call_output for ${[...pending].join(", ")}`);
}

function computeRemovedCallIds(before: TranscriptItem[], after: TranscriptItem[]): string[] {
  const keep = new Set<string>();
  for (const it of after) if (it.type === "function_call" || it.type === "function_call_output") keep.add(it.call_id);
  const removed = new Set<string>();
  for (const it of before) if ((it.type === "function_call" || it.type === "function_call_output") && !keep.has(it.call_id)) removed.add(it.call_id);
  return [...removed];
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf-8").digest("hex");
}
