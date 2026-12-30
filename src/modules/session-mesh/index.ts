import { randomUUID } from "node:crypto";
import type { RunResult } from "../../core/kernel.js";
import type { UserPromptInput } from "../../core/types.js";
import { summarizeUserPrompt } from "../multimodal/index.js";
import { recentTurns } from "./history.js";
import type {
  AskSessionInput,
  AskSessionResult,
  SessionMeshOptions,
  SessionRegistration,
  SessionRegistrationOptions,
  SessionSummary,
  SessionTurn,
  SpawnSessionInput,
  SteerSessionInput,
  SteerSessionResult,
  StopSessionInput,
  StopSessionResult,
  WaitSessionInput,
  WaitSessionResult,
  WakeItem,
} from "./types.js";
export type * from "./types.js";
export { parseDaemonRpcTarget, postDaemonRpc, type DaemonRpcOptions, type DaemonRpcTarget } from "./rpc.js";

const MAX_WAIT_MS = 2_147_483_647;
const DEFAULT_WAIT_MS = 30_000;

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
  onWake?: (item: WakeItem) => void;
  queue: Job[];
  active?: Job;
  running?: Promise<void>;
  wakeBuffer: WakeItem[];
  notes: WakeItem[];
  history: SessionTurn[];
  asks: number[];
  spawns: number[];
  waiters: Set<() => void>;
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

  registerSession(
    { kernel, onRegistered, onWake, ...fields }: SessionRegistration,
    opts: SessionRegistrationOptions = {},
  ): SessionSummary {
    if (this.closed) throw new Error("Session mesh is closed");
    const existing = this.sessions.get(fields.sessionId);
    if (existing) {
      if (!opts.replaceExternal || !existing.info.external || !fields.external) {
        throw new Error("Duplicate session ID");
      }
      if (existing.active) {
        throw new Error("Cannot replace an active external session");
      }
      existing.unsubscribe?.();
      this.options.onSessionExit?.(fields.sessionId);
      this.sessions.delete(fields.sessionId);
      this.notifyWaiters(existing);
    }
    const now = timestamp();
    const info: SessionSummary = { ...fields, status: "idle", createdAt: now, updatedAt: now, turns: 0 };
    const s: Session = { info, kernel, onWake, queue: [], wakeBuffer: [], notes: [], history: [], asks: [], spawns: [], waiters: new Set() };
    s.unsubscribe = kernel.subscribe?.(event => {
      if (info.status === "exited") return;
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

  listSessions(opts: { viewerSessionId?: string; isolateTrees?: boolean } = {}): SessionSummary[] {
    const all = Array.from(this.sessions.values(), s => ({ ...s.info }));
    if (!opts.isolateTrees || !opts.viewerSessionId) return all;
    const viewer = this.sessions.get(opts.viewerSessionId);
    if (!viewer) return [];
    const root = this.treeRoot(viewer);
    return all.filter(info => (info.parentId ?? info.sessionId) === root);
  }

  private treeRoot(s: Session): string {
    return s.info.parentId ?? s.info.sessionId;
  }

  private resolve(ref: string, viewerSessionId?: string, isolateTrees = false): Session {
    const exact = this.sessions.get(ref);
    let target: Session | undefined = exact;
    if (!target) {
      const matches = [...this.sessions.values()].filter(({ info }) => {
        if (!ref) return false;
        if (isolateTrees && viewerSessionId) {
          const viewer = this.sessions.get(viewerSessionId);
          if (!viewer || (info.parentId ?? info.sessionId) !== this.treeRoot(viewer)) return false;
        }
        return info.name === ref || info.sessionId.startsWith(ref);
      });
      if (matches.length > 1) throw new Error(`Ambiguous session: ${ref}`);
      target = matches[0];
    }
    if (!target) throw new Error(`Session not found: ${ref}`);
    if (isolateTrees && viewerSessionId) {
      const viewer = this.sessions.get(viewerSessionId);
      if (!viewer || this.treeRoot(target) !== this.treeRoot(viewer)) {
        throw new Error(`Session not found: ${ref}`);
      }
    }
    return target;
  }

  private notifyWaiters(s: Session): void {
    if (!s.waiters.size) return;
    for (const wake of [...s.waiters]) wake();
  }

  private isExited(s: Session): boolean {
    return this.closed || s.info.status === "exited";
  }

  private isSettled(s: Session): boolean {
    return !s.active && (this.isExited(s) || s.queue.length === 0);
  }

  peekSession(ref: string, opts: { turns?: number; viewerSessionId?: string; isolateTrees?: boolean } = {}) {
    const s = this.resolve(ref, opts.viewerSessionId, opts.isolateTrees);
    const limit = Math.max(1, Math.min(8, Math.trunc(opts.turns ?? 3))) || 3;
    const turns = recentTurns(s.info.sessionDir, s.history, limit);
    if (opts.viewerSessionId && s.info.parentId === opts.viewerSessionId) {
      const parent = this.resolve(opts.viewerSessionId);
      parent.wakeBuffer = parent.wakeBuffer.filter(i => i.kind === "child_question" || i.sourceSessionId !== s.info.sessionId || !turns.some(t => t.answer === i.text));
    }
    return { session: { ...s.info }, turns: turns.map(t => ({ ...t })), activePrompt: s.active ? summarizeUserPrompt(s.active.prompt) : undefined, notes: s.notes.map(n => ({ ...n })) };
  }

  private live(ref: string, viewerSessionId?: string, isolateTrees = false) {
    const s = this.resolve(ref, viewerSessionId, isolateTrees);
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
    if (s.active || this.closed || s.info.status === "exited" || s.info.external) {
      if (this.isSettled(s)) this.notifyWaiters(s);
      return;
    }
    let job: Job | undefined;
    if (s.wakeBuffer.length && !s.queue[0]?.urgent) {
      const items = s.wakeBuffer.splice(0);
      job = { kind: "wake", prompt: formatWake(items), items };
    } else {
      job = s.queue.shift();
    }
    if (job) s.running = this.execute(s, job);
    else this.notifyWaiters(s);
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
      if (!this.isExited(s)) {
        s.info.status = result.stopReason === "completed" ? "done" : "idle";
        this.replyToQuestions(s, job, result.text);
      }
      job.resolve?.(result);
    } catch (error) {
      if (!this.isExited(s)) {
        s.info.status = "error";
        s.info.lastError = message(error);
        this.replyToQuestions(s, job, message(error));
      }
      job.reject?.(error);
      if (job.kind) this.options.onError?.(error, { sessionId: s.info.sessionId, kind: job.kind });
    } finally {
      s.active = undefined;
      s.running = undefined;
      s.info.updatedAt = timestamp();
      if (this.isExited(s)) s.info.status = "exited";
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
      if (to.info.external) to.onWake?.(item);
      else this.pump(to);
    }
    to.notes.push(item);
    if (to.notes.length > 16) to.notes.shift();
    return status;
  }

  private assertDirectParent(fromSessionId: string | undefined, target: Session, action: string): void {
    if (!fromSessionId) return;
    if (target.info.sessionId === fromSessionId) throw new Error(`Cannot ${action} self`);
    if (target.info.parentId !== fromSessionId) {
      throw new Error(`Only a direct parent may ${action} a child`);
    }
  }

  steerSession(input: SteerSessionInput & { isolateTrees?: boolean }): SteerSessionResult {
    const to = this.live(input.to, input.fromSessionId, input.isolateTrees);
    if (!input.message.trim()) throw new Error("Message required");
    this.assertDirectParent(input.fromSessionId, to, "steer");
    if (!to.active) return { targetSessionId: to.info.sessionId, steered: false, active: false };
    if (!to.kernel.steer) throw new Error("Session does not support steering");
    to.kernel.steer(input.message);
    return { targetSessionId: to.info.sessionId, steered: true, active: true };
  }

  async stopSession(input: StopSessionInput & { isolateTrees?: boolean }): Promise<StopSessionResult> {
    const to = this.resolve(input.to, input.fromSessionId, input.isolateTrees);
    this.assertDirectParent(input.fromSessionId, to, "stop");
    if (to.info.status === "exited") {
      return { targetSessionId: to.info.sessionId, status: "exited", aborted: false, droppedQueued: 0 };
    }
    to.info.status = "exited";
    to.info.updatedAt = timestamp();
    to.unsubscribe?.();
    to.unsubscribe = undefined;
    const queued = to.queue.splice(0);
    for (const job of queued) job.reject?.(new Error("Session exited"));
    to.wakeBuffer.length = 0;
    const aborted = Boolean(to.active);
    if (aborted) to.kernel.abort();
    const running = to.running;
    try {
      if (running) await running.catch(() => {});
      await to.kernel.close?.();
    } finally {
      this.options.onSessionExit?.(to.info.sessionId);
      this.notifyWaiters(to);
    }
    return { targetSessionId: to.info.sessionId, status: "exited", aborted, droppedQueued: queued.length };
  }

  async waitSession(input: WaitSessionInput & { isolateTrees?: boolean }): Promise<WaitSessionResult> {
    const to = this.resolve(input.to, input.viewerSessionId, input.isolateTrees);
    const waitMs = input.waitMs === undefined
      ? DEFAULT_WAIT_MS
      : Math.max(0, Math.min(MAX_WAIT_MS, Math.trunc(input.waitMs)));

    const snapshot = (status: "settled" | "timeout"): WaitSessionResult => {
      const peek = status === "settled"
        ? this.peekSession(to.info.sessionId, { turns: 3, viewerSessionId: input.viewerSessionId, isolateTrees: input.isolateTrees })
        : { session: { ...to.info }, turns: recentTurns(to.info.sessionDir, to.history, 3) };
      return {
        session: peek.session,
        status,
        active: Boolean(to.active),
        turns: peek.turns,
        ...(peek.session.lastError ? { lastError: peek.session.lastError } : {}),
      };
    };

    if (this.isSettled(to)) return snapshot("settled");
    if (waitMs === 0 || input.signal?.aborted) return snapshot("timeout");

    await new Promise<void>(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        to.waiters.delete(onWake);
        this.cancelWaits.delete(finish);
        input.signal?.removeEventListener("abort", finish);
        resolve();
      };
      const onWake = () => { if (this.isSettled(to)) finish(); };
      const timer = setTimeout(finish, waitMs);
      to.waiters.add(onWake);
      this.cancelWaits.add(finish);
      input.signal?.addEventListener("abort", finish, { once: true });
    });

    return snapshot(this.isSettled(to) ? "settled" : "timeout");
  }

  async askSession(input: AskSessionInput & { isolateTrees?: boolean }): Promise<AskSessionResult> {
    const from = this.live(input.fromSessionId);
    const to = this.live(input.to, input.fromSessionId, input.isolateTrees);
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
      parentSessionId: parent.info.sessionId,
      cwd: spec.cwd ?? parent.info.cwd,
      sandboxMode: spec.sandboxMode ?? parent.info.sandboxMode,
    });
    const child = this.registerSession({ ...registration, name: spec.name ?? registration.name, parentId: parent.info.sessionId, reportBack });
    const target = this.resolve(child.sessionId);
    const report = (text: string) => {
      if (reportBack && !this.closed && target.info.status !== "exited" && parent.info.status !== "exited") {
        this.deliver(parent, target, "child_report", text);
      }
    };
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
      this.notifyWaiters(s);
    }
    await Promise.all(Array.from(this.sessions.values(), s => s.running));
  }
}
