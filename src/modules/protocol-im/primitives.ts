import { randomUUID } from "node:crypto";
import type { UsageMetrics } from "../../core/types.js";
import type { CommandGuardian } from "../sandbox-guard/index.js";

export type IMEventKind = "context_usage" | "progress" | "tool_activity" | "diff_summary" | "approval_required" | "context_pruned" | "artifact" | "final" | "error";
export interface IMEvent {
  kind: IMEventKind;
  sessionId: string;
  timestamp: string;
  title: string;
  body: string;
  needsAttention: boolean;
  metadata?: Record<string, unknown>;
}
export interface IMStepEntry {
  id: string;
  label: string;
  detail?: string;
  status: "running" | "done" | "error";
  timestamp: string;
}
export interface IMDiffSummary {
  files: string[];
  insertions: number;
  deletions: number;
  snippet: string;
  command?: string;
}
export interface IMArtifactRef {
  path: string;
  label: string;
  kind?: "log" | "file" | "diff" | "image";
  sizeBytes?: number;
}
export interface IMPendingApproval {
  ownerActorId?: string;
  requestId: string;
  sessionId: string;
  command: string;
  reason: string;
  riskLevel?: "medium" | "high";
  createdAt: string;
  expiresAt?: string;
}
export interface IMTurnSnapshot {
  sessionId: string;
  turnId: string;
  title: string;
  model?: string;
  status: "running" | "waiting_approval" | "done" | "aborted" | "failed";
  startedAt: string;
  updatedAt: string;
  elapsedMs: number;
  turns: number;
  toolCount: number;
  contextEdits: number;
  steps: IMStepEntry[];
  latestText: string;
  diffs: IMDiffSummary[];
  artifacts: IMArtifactRef[];
  pendingApproval?: IMPendingApproval;
  usage?: UsageMetrics;
  context?: { tokens: number; window?: number };
  error?: string;
}
export type IMCallbackAction = (
  | { kind: "personal_send_once"; draftId: string; chatId?: string; cardMessageId?: string }
  | { kind: "personal_send_allowlist"; draftId: string; chatId?: string; cardMessageId?: string }
  | { kind: "personal_send_cancel"; draftId: string; chatId?: string; cardMessageId?: string }
  | { kind: "personal_task_confirm"; taskId: string; version: number; chatId?: string; cardMessageId?: string }
  | { kind: "personal_task_cancel"; taskId: string; version: number; chatId?: string; cardMessageId?: string }
  | { kind: "personal_task_reconcile_sent"; taskId: string; executionId: string; chatId?: string; cardMessageId?: string }
  | { kind: "personal_task_reconcile_skip"; taskId: string; executionId: string; chatId?: string; cardMessageId?: string }
  | { kind: "stop"; sessionId: string }
  | { kind: "approve"; sessionId: string; requestId: string }
  | { kind: "deny"; sessionId: string; requestId: string }
  | { kind: "reply_option"; sessionId: string; label: string; value?: string; cardMessageId?: string }
  | { kind: "pick_model"; sessionId: string; model: string }
  | { kind: "import_provider"; sessionId?: string; providerId: string }
  | {
      kind: "wire_submit" | "wire_save" | "wire_unwire" | "wire_dismiss";
      chatId: string;
      publicSetup?: boolean;
      originMessageId?: string;
      cardMessageId?: string;
      form?: Record<string, unknown>;
    }
) & { actorId?: string };

export function extractDiffSummary(output: string, command?: string): IMDiffSummary | undefined {
  const files = new Set<string>();
  let insertions = 0, deletions = 0, start = -1;
  let oldLines = 0, newLines = 0;
  let totals: Pick<IMDiffSummary, "insertions" | "deletions"> | undefined;
  const lines = output.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    // Header-looking lines can also be hunk contents. Consume the declared ranges first.
    if (oldLines > 0 || newLines > 0) {
      if (line.startsWith("+") && newLines > 0) { insertions++; newLines--; continue; }
      if (line.startsWith("-") && oldLines > 0) { deletions++; oldLines--; continue; }
      if (line.startsWith(" ")) { oldLines--; newLines--; continue; }
      if (line.startsWith("\\")) continue;
      oldLines = newLines = 0;
    }
    const hunk = /^@@ -(?:\d+)(?:,(\d+))? \+(?:\d+)(?:,(\d+))? @@/.exec(line);
    const file = /^(?:diff --git a\/.+ b\/|\+\+\+ b\/|--- a\/)([^\t]+)/.exec(line);
    const stat = line.includes(" | ") && /^(.+?) \|\s+(?:\d+\s*[+-]*|Bin .+)$/.exec(line.trim());
    const summary = /^\s*\d+ files? changed\b/.test(line);
    if (!file && !hunk && !stat && !summary) continue;
    if (start < 0) start = i;
    if (hunk) {
      oldLines = Number(hunk[1] ?? 1);
      newLines = Number(hunk[2] ?? 1);
    }
    if (file?.[1]) files.add(file[1]);
    if (stat) files.add(stat[1]!.trim());
    if (summary) totals = {
      insertions: Number(/(\d+) insertions?/.exec(line)?.[1] ?? 0),
      deletions: Number(/(\d+) deletions?/.exec(line)?.[1] ?? 0),
    };
  }
  if (start < 0) return undefined;
  return { files: [...files], insertions, deletions, ...totals, command, snippet: lines.slice(start, start + 60).join("\n").slice(0, 3000) };
}

export class TurnSnapshotTracker {
  private firstTurn?: number;
  private state!: IMTurnSnapshot;
  constructor(sessionId: string, title = "Task", turnId?: string) { this.reset(sessionId, title, turnId); }
  reset(sessionId = this.state.sessionId, title = "Task", turnId: string = randomUUID(), startedAt = new Date().toISOString()) {
    this.firstTurn = undefined;
    this.state = { sessionId, turnId, title, status: "running", startedAt, updatedAt: startedAt, elapsedMs: 0, turns: 0,
      toolCount: 0, contextEdits: 0, steps: [], latestText: "", diffs: [], artifacts: [] };
  }
  get snapshot(): IMTurnSnapshot { return structuredClone(this.state); }
  setModel(model: string) { this.state.model = model; }
  setApproval(approval: IMPendingApproval) {
    if (approval.sessionId !== this.state.sessionId) return;
    this.state.pendingApproval = { ...approval };
    this.state.status = "waiting_approval";
  }
  clearApproval() {
    delete this.state.pendingApproval;
    if (this.state.status === "waiting_approval") this.state.status = "running";
  }
  finish(status: "done" | "aborted" | "failed", text: string, timestamp = new Date().toISOString()) {
    this.clearApproval();
    this.state.status = status;
    this.state.latestText = text;
    if (status === "failed") this.state.error = text;
    else delete this.state.error;
    this.touch(timestamp);
  }
  private touch(timestamp: string) {
    this.state.updatedAt = timestamp;
    this.state.elapsedMs = Math.max(0, Date.parse(timestamp) - Date.parse(this.state.startedAt));
  }
  consume(event: IMEvent) {
    const s = this.state, m = event.metadata ?? {};
    if (event.sessionId !== s.sessionId) return;
    this.touch(event.timestamp);
    if (typeof m.turn === "number") {
      this.firstTurn ??= m.turn;
      s.turns = m.turn - this.firstTurn + 1;
    }
    if (typeof m.model === "string") this.setModel(m.model);
    if (m.usage) {
      const usage = m.usage as UsageMetrics;
      s.usage ??= { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 };
      for (const key of ["inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteTokens"] as const) s.usage[key] += usage[key];
    }
    switch (event.kind) {
      case "progress":
        if (m.start) { this.clearApproval(); s.status = "running"; delete s.error; }
        s.latestText = m.delta ? (s.latestText + event.body).slice(-16000) : event.body;
        break;
      case "context_usage": {
        const { contextTokens, contextWindow } = m;
        if (typeof contextTokens === "number" && Number.isFinite(contextTokens) && contextTokens > 0) {
          const window = typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : undefined;
          s.context = { tokens: contextTokens, window };
        } else {
          delete s.context;
        }
        break;
      }
      case "context_pruned": s.contextEdits++; break;
      case "tool_activity": {
        const id = String(m.callId ?? event.timestamp);
        const step = s.steps.find(entry => entry.id === id);
        if (!step) {
          s.toolCount++;
          s.steps.push({ id, label: event.title, detail: event.body, status: "running", timestamp: event.timestamp });
          if (s.steps.length > 24) s.steps.shift();
        } else if (m.status === "done" || m.status === "error") step.status = m.status;
        break;
      }
      case "diff_summary": {
        if (m.diff) {
          const diff = structuredClone(m.diff as IMDiffSummary);
          const duplicate = s.diffs.some(existing =>
            existing.command === diff.command &&
            existing.insertions === diff.insertions &&
            existing.deletions === diff.deletions &&
            existing.snippet === diff.snippet &&
            existing.files.length === diff.files.length &&
            existing.files.every((file, index) => file === diff.files[index]),
          );
          if (!duplicate) s.diffs = [...s.diffs, diff].slice(-6);
        }
        break;
      }
      case "artifact": if (m.artifact) s.artifacts = [...s.artifacts, structuredClone(m.artifact as IMArtifactRef)].slice(-8); break;
      case "approval_required": if (m.approval) this.setApproval(m.approval as IMPendingApproval); break;
      case "final": this.finish("done", event.body, event.timestamp); break;
      case "error": this.finish("failed", event.body, event.timestamp); break;
    }
  }
}

export interface ApprovalRequest extends Pick<IMPendingApproval, "sessionId" | "command" | "reason" | "riskLevel" | "ownerActorId"> {
  timeoutMs?: number;
  signal?: AbortSignal;
}
type ApprovalListener = (approval: IMPendingApproval) => void | Promise<void>;
export class ApprovalGate {
  private readonly pending = new Map<string, { approval: IMPendingApproval; settle: (approved: boolean) => void }>();
  private readonly listeners = new Set<ApprovalListener>();
  subscribe(listener: ApprovalListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  requestApproval({ signal, timeoutMs = 120000, ...fields }: ApprovalRequest, notify?: ApprovalListener): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    const now = Date.now();
    const approval = { ...fields, requestId: randomUUID(), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + timeoutMs).toISOString() };
    return new Promise(resolve => {
      const deny = () => this.settle(approval.requestId, false);
      const timer = setTimeout(deny, timeoutMs);
      this.pending.set(approval.requestId, { approval, settle(approved) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", deny);
        resolve(approved);
      } });
      signal?.addEventListener("abort", deny, { once: true });
      for (const listener of [...this.listeners, ...(notify ? [notify] : [])]) {
        try { Promise.resolve(listener({ ...approval })).catch(deny); } catch { deny(); }
      }
    });
  }
  resolve(requestId: string, approved: boolean, meta?: { sessionId?: string; actorId?: string }) {
    const entry = this.pending.get(requestId);
    if (!entry || (meta?.sessionId !== undefined && meta.sessionId !== entry.approval.sessionId)) return false;
    if (entry.approval.ownerActorId !== undefined && meta?.actorId !== entry.approval.ownerActorId) return false;
    return this.settle(requestId, approved);
  }
  private settle(requestId: string, approved: boolean) {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    entry.settle(approved);
    return true;
  }
  cancelSession(sessionId: string, _reason?: string) {
    for (const { requestId } of this.listPending(sessionId)) this.settle(requestId, false);
  }
  listPending(sessionId?: string) {
    return [...this.pending.values()].filter(({ approval }) => sessionId === undefined || approval.sessionId === sessionId).map(({ approval }) => ({ ...approval }));
  }
}
export function createIMApprovalGuardian(gate: ApprovalGate, options: Partial<Omit<ApprovalRequest, "command">> & { onApprovalRequired?: ApprovalListener } = {}): CommandGuardian {
  return async (command, ctx) => {
    const sessionId = ctx.sessionId ?? options.sessionId;
    const reason = options.reason ?? "Human approval required";
    const riskLevel = options.riskLevel ?? "medium";
    const signals = [ctx.signal, options.signal].filter((s): s is AbortSignal => !!s);
    const allow = !!sessionId && await gate.requestApproval({ sessionId, command, reason, riskLevel, ownerActorId: options.ownerActorId, timeoutMs: options.timeoutMs, signal: AbortSignal.any(signals) }, options.onApprovalRequired);
    return { allow, riskLevel, reason: allow ? undefined : "Command approval denied or expired" };
  };
}

export type AnswerBlock = { kind: "markdown"; text: string }
  | { kind: "details"; title: string; text: string }
  | { kind: "callout"; level: "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION"; text: string };
export interface StructuredAnswer { title?: string; reminder?: string; blocks: AnswerBlock[]; options: string[] }
export function parseStructuredAnswer(raw: string): StructuredAnswer {
  const lines = raw.trim().split(/\r?\n/);
  const answer: StructuredAnswer = { blocks: [], options: [] };
  const heading = /^\*\*(.+?)\*\*$/.exec(lines[0] ?? "");
  if (heading) { answer.title = heading[1]; lines.shift(); }
  let prose: string[] = [], fence = "";
  const flush = () => {
    const text = prose.join("\n").trim();
    if (text) answer.blocks.push({ kind: "markdown", text });
    prose = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker || fence) {
      if (!fence) fence = marker!;
      else if (marker?.startsWith(fence)) fence = "";
      prose.push(line);
      continue;
    }
    const reminder = /^(?:提醒|Reminder)\s*[:：]\s*(.+)$/i.exec(line);
    const options = /^(?:选项|Options)\s*[:：]\s*(.+)$/i.exec(line);
    if (reminder && i === lines.length - 1) { answer.reminder = reminder[1]; continue; }
    if (options) { answer.options = options[1]!.split("|").map(s => s.trim()).filter(Boolean).slice(0, 4); continue; }
    const callout = /^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/.exec(line);
    if (callout) {
      flush();
      const text = [callout[2]];
      while (lines[i + 1]?.startsWith(">")) text.push(lines[++i]!.replace(/^> ?/, ""));
      answer.blocks.push({ kind: "callout", level: callout[1] as Extract<AnswerBlock, { kind: "callout" }>["level"], text: text.join("\n").trim() });
      continue;
    }
    if (line.trimStart().startsWith("<details>")) {
      let end = i;
      while (end < lines.length && !lines[end]!.includes("</details>")) end++;
      const details = /^\s*<details>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>\s*$/.exec(lines.slice(i, end + 1).join("\n"));
      if (details) {
        flush(); answer.blocks.push({ kind: "details", title: details[1]!.trim(), text: details[2]!.trim() }); i = end; continue;
      }
    }
    prose.push(line);
  }
  flush();
  return answer;
}
