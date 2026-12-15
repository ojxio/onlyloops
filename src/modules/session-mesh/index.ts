import { randomUUID } from "node:crypto";
import type { RunResult } from "../../core/kernel.js";
import type { UserPromptInput } from "../../core/types.js";
import { summarizeUserPrompt } from "../multimodal/index.js";
import { recentTurns } from "./history.js";
import type { AskSessionInput, AskSessionResult, SessionMeshOptions, SessionRegistration, SessionSummary, SessionTurn, SpawnSessionInput, WakeItem } from "./types.js";
export type * from "./types.js";

interface Job {
  prompt: UserPromptInput;
  kind?: "consult" | "spawn" | "wake";
  urgent?: boolean;
  items?: WakeItem[];
  steeredQuestions?: WakeItem[];
  resolve?(result: RunResult): void;
  reject?(error: unknown): void;
}
interface Session {
  info: SessionSummary;
  kernel: SessionRegistration["kernel"];
  queue: Job[];
  active?: Job;
  running?: Promise<void>;
  wakeBuffer: WakeItem[];
  notes: WakeItem[];
  history: SessionTurn[];
  asks: number[];
  spawns: number[];
  unsubscribe?: () => void;
}

function charge(times: number[], limit: number) {
  const now = Date.now();
  while (times.length && times[0]! <= now - 3600000) times.shift();
  if (times.length >= limit) throw new Error("Hourly quota exceeded");
  times.push(now);
}
function formatWake(items: WakeItem[]) {
  return items.map(i => `[${i.kind} from ${i.sourceName ?? i.sourceSessionId} (${i.sourceSessionId})]\n${i.text}`).join("\n\n");
}
const timestamp = () => new Date().toISOString();
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export class SessionMesh {
  private readonly sessions = new Map<string, Session>();
  private readonly cancelWaits = new Set<() => void>();
  private closed = false;
  private readonly queueLimit: number;
  private readonly wakeLimit: number;
  constructor(private readonly options: SessionMeshOptions = {}) {
    this.queueLimit = options.maxQueueSize ?? 64;
    this.wakeLimit = options.maxWakeBufferSize ?? 64;
    for (const limit of [this.queueLimit, this.wakeLimit]) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Buffer limits must be positive integers");
    }
  }

  registerSession({ kernel, onRegistered, ...fields }: SessionRegistration): SessionSummary {
    if (this.closed) throw new Error("Session mesh is closed");
    if (this.sessions.has(fields.sessionId)) throw new Error("Duplicate session ID");
    const now = timestamp();
    const info: SessionSummary = { ...fields, status: "idle", createdAt: now, updatedAt: now, turns: 0 };
    const s: Session = { info, kernel, queue: [], wakeBuffer: [], notes: [], history: [], asks: [], spawns: [] };
    s.unsubscribe = kernel.subscribe?.(event => {
      info.updatedAt = timestamp();
      if (event.type === "turn_end") info.turns = event.turn;
      if (event.type === "error") { info.status = "error"; info.lastError = event.message; }
    });
    this.sessions.set(fields.sessionId, s);
    try {
      onRegistered?.();
    } catch (error) {
      this.sessions.delete(fields.sessionId);
      s.unsubscribe?.();
      throw error;
    }
    return { ...info };
  }

  listSessions() { return Array.from(this.sessions.values(), s => ({ ...s.info })); }

  private resolve(ref: string): Session {
    const exact = this.sessions.get(ref);
    if (exact) return exact;
    const matches = [...this.sessions.values()].filter(({ info }) => ref && (info.name === ref || info.sessionId.startsWith(ref)));
    if (matches.length > 1) throw new Error(`Ambiguous session: ${ref}`);
    if (!matches[0]) throw new Error(`Session not found: ${ref}`);
    return matches[0];
  }

  peekSession(ref: string, opts: { turns?: number; viewerSessionId?: string } = {}) {
    const s = this.resolve(ref);
    const limit = Math.max(1, Math.min(8, Math.trunc(opts.turns ?? 3))) || 3;
    const turns = recentTurns(s.info.sessionDir, s.history, limit);
    if (opts.viewerSessionId && s.info.parentId === opts.viewerSessionId) {
      const parent = this.resolve(opts.viewerSessionId);
      parent.wakeBuffer = parent.wakeBuffer.filter(i => i.kind === "child_question" || i.sourceSessionId !== s.info.sessionId || !turns.some(t => t.answer === i.text));
    }
    return { session: { ...s.info }, turns: turns.map(t => ({ ...t })), activePrompt: s.active ? summarizeUserPrompt(s.active.prompt) : undefined, notes: s.notes.map(n => ({ ...n })) };
  }

  private live(ref: string) {
    const s = this.resolve(ref);
    if (this.closed || s.info.status === "exited") throw new Error("Session exited; use peek");
    return s;
  }

  async runTurn(ref: string, prompt: UserPromptInput) { return this.enqueue(this.live(ref), prompt); }

  private enqueue(s: Session, prompt: UserPromptInput, kind?: "consult" | "spawn", urgent = false): Promise<RunResult> {
    if (s.queue.length >= this.queueLimit) throw new Error("Session queue is full");
    if (urgent) s.kernel.abort();
    return new Promise((resolve, reject) => {
      const job = { prompt, kind, urgent, resolve, reject };
      if (urgent) s.queue.unshift(job);
      else s.queue.push(job);
      this.pump(s);
    });
  }

  private pump(s: Session) {
    if (s.active || this.closed) return;
    let job: Job | undefined;
    if (s.wakeBuffer.length && !s.queue[0]?.urgent) {
      const items = s.wakeBuffer.splice(0);
      job = { kind: "wake", prompt: formatWake(items), items };
    } else {
      job = s.queue.shift();
    }
    if (job) s.running = this.execute(s, job);
  }

  private async execute(s: Session, job: Job) {
    s.active = job;
    s.info.status = "working";
    s.info.updatedAt = timestamp();
    try {
      const displayPrompt = summarizeUserPrompt(job.prompt);
      const result = job.items && this.options.dispatchTurn
        ? await this.options.dispatchTurn(s.info.sessionId, displayPrompt, { kind: "wake", items: job.items })
        : await s.kernel.run(job.prompt);
      s.history.push({ prompt: displayPrompt, answer: result.text });
      if (s.history.length > 8) s.history.shift();
      s.info.turns = result.turns;
      s.info.status = result.stopReason === "completed" ? "done" : "idle";
      this.replyToQuestions(s, job, result.text);
      job.resolve?.(result);
    } catch (error) {
      s.info.status = "error";
      s.info.lastError = message(error);
      this.replyToQuestions(s, job, message(error));
      job.reject?.(error);
      if (job.kind) this.options.onError?.(error, { sessionId: s.info.sessionId, kind: job.kind });
    } finally {
      s.active = undefined;
      s.running = undefined;
      s.info.updatedAt = timestamp();
      if (this.closed) s.info.status = "exited";
      this.pump(s);
    }
  }

  private replyToQuestions(parent: Session, job: Job, text: string) {
    for (const item of [...(job.items ?? []), ...(job.steeredQuestions ?? [])]) {
      if (item.kind === "child_question") this.deliver(this.resolve(item.sourceSessionId), parent, "consult_reply", text);
    }
  }

  private deliver(to: Session, from: Session, kind: WakeItem["kind"], text: string) {
    const item = { kind, text, sourceSessionId: from.info.sessionId, sourceName: from.info.name };
    return this.deliverWake(to.info.sessionId, item);
  }

  deliverWake(sessionId: string, fields: Omit<WakeItem, "createdAt">): "queued" | "steered" {
    if (this.closed) return "queued";
    const to = this.live(sessionId);
    const item = { ...fields, createdAt: timestamp() };
    const { kind } = item;
    const active = to.active;
    let status: "queued" | "steered" = "queued";
    if (kind === "child_question" && active && to.kernel.steer) {
      const questions = active.steeredQuestions ??= [];
      if (questions.length >= this.wakeLimit) throw new Error("Active turn question buffer is full");
      to.kernel.steer(formatWake([item]));
      status = "steered";
      questions.push(item);
    } else {
      const dropped = to.wakeBuffer.length >= this.wakeLimit ? to.wakeBuffer.shift() : undefined;
      to.wakeBuffer.push(item);
      if (dropped?.kind === "child_question") {
        this.deliver(this.resolve(dropped.sourceSessionId), to, "consult_reply", "Question dropped: wake buffer is full");
      }
      this.pump(to);
    }
    to.notes.push(item);
    if (to.notes.length > 16) to.notes.shift();
    return status;
  }

  async askSession(input: AskSessionInput): Promise<AskSessionResult> {
    const from = this.live(input.fromSessionId);
    const to = this.live(input.to);
    if (from === to) throw new Error("Cannot consult self");
    if (!input.question.trim()) throw new Error("Question required");
    if (from.active?.kind === "consult") throw new Error("Nested consult is not allowed");
    if (input.urgent && to.info.parentId !== from.info.sessionId) throw new Error("Only a direct parent may interrupt a child");
    charge(from.asks, this.options.consultsPerHour ?? 10);
    const ids = { consultId: randomUUID(), targetSessionId: to.info.sessionId };
    const waitMs = input.waitMs ?? 0;
    if (from.info.parentId === to.info.sessionId && to.active && waitMs <= 0) {
      return { ...ids, status: this.deliver(to, from, "child_question", input.question) };
    }
    const answer = this.enqueue(to, input.question, "consult", input.urgent);
    if (waitMs <= 0) {
      void answer.then(r => this.deliver(from, to, "consult_reply", r.text), e => this.deliver(from, to, "consult_reply", message(e)));
      return { ...ids, status: "queued" };
    }
    let cancel!: () => void;
    let timer!: NodeJS.Timeout;
    const timeout = new Promise<undefined>(resolve => {
      cancel = () => resolve(undefined);
      timer = setTimeout(cancel, waitMs);
      this.cancelWaits.add(cancel);
    });
    try {
      const result = await Promise.race([answer, timeout]);
      if (!result) void answer.catch(() => {});
      return result ? { ...ids, status: "answered", answer: result.text } : { ...ids, status: "timeout" };
    } finally {
      clearTimeout(timer);
      this.cancelWaits.delete(cancel);
    }
  }

  spawnSession({ parentSessionId, prompt, reportBack = true, ...spec }: SpawnSessionInput) {
    const parent = this.live(parentSessionId);
    if (parent.info.parentId) throw new Error("Child sessions cannot spawn children");
    if (!prompt.trim()) throw new Error("Prompt required");
    if (!this.options.createSession) throw new Error("Session factory required");
    charge(parent.spawns, this.options.spawnsPerHour ?? 3);
    const registration = this.options.createSession({
      ...spec,
      cwd: spec.cwd ?? parent.info.cwd,
      sandboxMode: spec.sandboxMode ?? parent.info.sandboxMode,
    });
    const child = this.registerSession({ ...registration, name: spec.name ?? registration.name, parentId: parent.info.sessionId, reportBack });
    const target = this.resolve(child.sessionId);
    const report = (text: string) => { if (reportBack) this.deliver(parent, target, "child_report", text); };
    void this.enqueue(target, prompt, "spawn").then(r => report(r.text), e => report(message(e)));
    return { sessionId: child.sessionId, name: child.name, status: "started" as const, reportBack };
  }

  async close() {
    if (this.closed) {
      await Promise.all(Array.from(this.sessions.values(), s => s.running));
      return;
    }
    this.closed = true;
    for (const cancel of this.cancelWaits) cancel();
    for (const s of this.sessions.values()) {
      s.info.status = "exited";
      s.unsubscribe?.();
      for (const job of s.queue.splice(0)) job.reject?.(new Error("Session exited"));
      s.wakeBuffer.length = 0;
      if (s.active) s.kernel.abort();
    }
    await Promise.all(Array.from(this.sessions.values(), s => s.running));
  }
}
