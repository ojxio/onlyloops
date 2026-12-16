import { bashCommand } from "../bash-command.js";
import { readonlyView } from "../readonly-view.js";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildBashToolSpecs, buildSystemPrompt } from "./prompt.js";
import { TranscriptStore } from "./transcript.js";
import type {
  BashRunRequest, BashRunResult, BashToolCall, OnlyLoopsModule, KernelContext,
  KernelEvent, ModelTransport, ModelTurnResponse, ReasoningEffort, RouteTarget, UserPromptInput,
} from "./types.js";

export interface OnlyLoopsKernelOptions {
  cwd: string; sessionDir: string; sessionId?: string; transport: ModelTransport; modules?: OnlyLoopsModule[];
  defaultTarget?: RouteTarget; requestedModel?: string; requestedProviderId?: string; reasoningEffort?: ReasoningEffort;
  steeringMode?: "all" | "one-at-a-time"; followUpMode?: "one-at-a-time" | "all"; promptCacheKey?: string;
  maxTurns?: number; defaultTimeoutSeconds?: number; maxOutputChars?: number;
  toolExecution?: "parallel" | "sequential"; maxParallelTools?: number;
}
export interface RunResult { sessionId: string; sessionDir: string; text: string; turns: number; stopReason: "completed" | "max_turns" | "cancelled"; }
type ToolOutcome = { callId: string; output: string };
type PreparedTool = { kind: "done"; outcome: ToolOutcome } | { kind: "run"; tc: BashToolCall; req: BashRunRequest };

/** Closed-to-change OnlyLoops microkernel: ReAct loop, transcript adoption, and typed module hooks. */
export class OnlyLoopsKernel {
  readonly sessionId: string; readonly sessionDir: string; readonly cwd: string; readonly transcript: TranscriptStore;
  private readonly transport: ModelTransport; private readonly modules: OnlyLoopsModule[]; private readonly defaultTarget?: RouteTarget;
  private reasoningEffort?: ReasoningEffort; private requestedModel?: string; private requestedProviderId?: string;
  private readonly steeringMode: "all" | "one-at-a-time"; private readonly followUpMode: "one-at-a-time" | "all";
  private readonly promptCacheKey?: string; private readonly maxTurns: number; private readonly defaultTimeoutSeconds: number;
  private readonly maxOutputChars: number; private readonly toolExecution: "parallel" | "sequential"; private readonly maxParallelTools: number;
  private readonly listeners = new Set<(event: KernelEvent) => void>();
  private readonly steeringQueue: UserPromptInput[] = []; private readonly followUpQueue: UserPromptInput[] = [];
  private turn = 0; private started = false; private activeAbort?: AbortController; private activeSteer?: AbortController;

  constructor(options: OnlyLoopsKernelOptions) {
    this.cwd = path.resolve(options.cwd); this.sessionDir = path.resolve(options.sessionDir);
    this.sessionId = options.sessionId ?? path.basename(this.sessionDir);
    fs.mkdirSync(path.join(this.sessionDir, "log", "outputs"), { recursive: true });
    this.transport = options.transport; this.modules = [...(options.modules ?? [])]; this.defaultTarget = options.defaultTarget;
    this.requestedModel = options.requestedModel; this.requestedProviderId = options.requestedProviderId; this.reasoningEffort = options.reasoningEffort;
    this.steeringMode = options.steeringMode ?? "all"; this.followUpMode = options.followUpMode ?? "one-at-a-time";
    this.promptCacheKey = options.promptCacheKey; this.maxTurns = options.maxTurns ?? Number.POSITIVE_INFINITY;
    this.defaultTimeoutSeconds = options.defaultTimeoutSeconds ?? 120; this.maxOutputChars = options.maxOutputChars ?? 40_000;
    this.toolExecution = options.toolExecution ?? "parallel"; this.maxParallelTools = Math.max(1, Math.floor(options.maxParallelTools ?? 8));
    this.transcript = new TranscriptStore(this.sessionDir); this.transcript.loadFromDisk();
  }

  subscribe(listener: (event: KernelEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  steer(message: UserPromptInput): void { const n = this.steeringQueue.length; this.enqueueInput(this.steeringQueue, message); if (this.steeringQueue.length > n) this.activeSteer?.abort(); }
  followUp(message: UserPromptInput): void { this.enqueueInput(this.followUpQueue, message); } pendingFollowUps(): number { return this.followUpQueue.length; } drainFollowUps(): UserPromptInput[] { return this.followUpQueue.splice(0); }
  private enqueueInput(queue: UserPromptInput[], message: UserPromptInput): void {
    if (typeof message === "string") { if (message.trim()) queue.push(message.trim()); } else if (message.length > 0) queue.push(message);
  }

  abort(): void { this.activeAbort?.abort(); }

  setRequestedModel(model?: string, providerId?: string): void { this.requestedModel = model; this.requestedProviderId = providerId; } getRequestedModel(): string | undefined { return this.requestedModel; } getRequestedProviderId(): string | undefined { return this.requestedProviderId; }
  setReasoningEffort(effort?: ReasoningEffort): void { this.reasoningEffort = effort; } getReasoningEffort(): ReasoningEffort | undefined { return this.reasoningEffort; }

  private ctx(): KernelContext {
    return { sessionId: this.sessionId, sessionDir: this.sessionDir, transcriptPath: this.transcript.transcriptPath, cwd: this.cwd, turn: this.turn, requestedModel: this.requestedModel, requestedProviderId: this.requestedProviderId };
  }

  private emit(event: KernelEvent): void {
    for (const fn of this.listeners) fn(event);
    for (const mod of this.modules) { try { void mod.onEvent?.(event); } catch { /* isolate observer errors */ } }
  }

  async run(userPrompt?: UserPromptInput, externalSignal?: AbortSignal): Promise<RunResult> {
    const ac = new AbortController();
    this.activeAbort = ac;
    if (externalSignal?.aborted) ac.abort();
    else externalSignal?.addEventListener("abort", () => ac.abort(), { once: true });
    if (!this.started) {
      this.started = true;
      this.emit({ type: "session_start", sessionId: this.sessionId, sessionDir: this.sessionDir, cwd: this.cwd });
      for (const mod of this.modules) await mod.onSessionStart?.(this.ctx(), (ev) => this.emit(ev));
    }

    if (ac.signal.aborted) { this.activeAbort = undefined; return { sessionId: this.sessionId, sessionDir: this.sessionDir, text: "", turns: this.turn, stopReason: "cancelled" }; }
    await this.adoptTranscript("between_turns");
    if (ac.signal.aborted) { this.activeAbort = undefined; return { sessionId: this.sessionId, sessionDir: this.sessionDir, text: "", turns: this.turn, stopReason: "cancelled" }; }
    const initialBatch = userPrompt !== undefined ? [userPrompt] : this.followUpMode === "all" ? this.followUpQueue.splice(0) : this.followUpQueue.splice(0, 1);
    if (initialBatch.length === 0) { this.activeAbort = undefined; return { sessionId: this.sessionId, sessionDir: this.sessionDir, text: "", turns: this.turn, stopReason: "completed" }; }
    const userText = initialBatch.map(promptTextSummary).join("\n");
    for (const msg of initialBatch) { this.transcript.append({ type: "message", role: "user", content: msg }); for (const mod of this.modules) await mod.onUserMessage?.(promptTextSummary(msg), this.ctx()); }
    this.transcript.save(true);

    let lastText = "";
    const tools = buildBashToolSpecs({ workdir: this.cwd, defaultTimeoutSeconds: this.defaultTimeoutSeconds });
    try {
      for (let step = 0; step < this.maxTurns; step++) {
        if (ac.signal.aborted) return { sessionId: this.sessionId, sessionDir: this.sessionDir, text: lastText, turns: this.turn, stopReason: "cancelled" };
        this.turn += 1;
        await this.adoptTranscript("before_call");
        const steeredBatch = this.steeringMode === "one-at-a-time" ? this.steeringQueue.splice(0, 1) : this.steeringQueue.splice(0);
        for (const steered of steeredBatch) {
          this.transcript.append({ type: "message", role: "user", content: steered });
          for (const mod of this.modules) await mod.onUserMessage?.(promptTextSummary(steered), this.ctx());
        }

        const extraFragments = this.modules.map((m) => m.promptFragment?.(this.ctx())).filter((v): v is string => Boolean(v));
        const systemPrompt = buildSystemPrompt({ transcriptPath: this.transcript.transcriptPath, extraFragments });
        const result = await this.callModelWithFailover(systemPrompt, tools, userText.slice(0, 200), ac.signal);
        if (!result || ac.signal.aborted) return { sessionId: this.sessionId, sessionDir: this.sessionDir, text: lastText, turns: this.turn, stopReason: "cancelled" };
        const { response, target } = result;
        this.transcript.markAccepted();
        lastText = response.text;

        for (const ri of response.reasoningItems ?? []) this.transcript.append(ri);
        if (response.text) this.transcript.append({ type: "message", role: "assistant", content: response.text });
        for (const tc of response.toolCalls) {
          this.transcript.append({ type: "function_call", call_id: tc.id, name: tc.name, arguments: tc.rawArguments ?? JSON.stringify(tc.arguments) });
        }
        const responseItems = this.transcript.getItems();
        const responseEnd = responseItems.length;
        if (response.toolCalls.length > 0) await this.executeToolBatch(response.toolCalls, response.stopReason, ac.signal);

        const items = this.transcript.getItems();
        const projection = Object.freeze({ ...readonlyView(items, tools), systemPrompt, responseEnd: items === responseItems ? responseEnd : undefined });
        const statusNotes: string[] = [];
        for (const mod of this.modules) {
          const out = await mod.afterTurn?.({ response, target, projection, transcriptEdits: this.transcript.getEditCount() }, this.ctx(), (ev) => this.emit(ev));
          if (out?.statusNote) statusNotes.push(out.statusNote);
        }
        if (statusNotes.length > 0 && response.toolCalls.length > 0) {
          this.transcript.append({ type: "message", role: "developer", content: statusNotes.join("\n") });
        }

        this.transcript.save(true);
        this.emit({
          type: "turn_end", sessionId: this.sessionId, turn: this.turn, stopReason: response.stopReason,
          text: response.text, usage: response.usage, providerId: target.provider.id, model: target.model,
        });
        if (ac.signal.aborted) return { sessionId: this.sessionId, sessionDir: this.sessionDir, text: lastText, turns: this.turn, stopReason: "cancelled" };
        if (response.toolCalls.length === 0 && this.steeringQueue.length === 0) {
          if (response.stopReason === "max_tokens" || this.followUpQueue.length === 0) return { sessionId: this.sessionId, sessionDir: this.sessionDir, text: lastText, turns: this.turn, stopReason: "completed" };
          if (step + 1 >= this.maxTurns) break;
          const followUps = this.followUpMode === "all" ? this.followUpQueue.splice(0) : this.followUpQueue.splice(0, 1);
          for (const fu of followUps) { this.transcript.append({ type: "message", role: "user", content: fu }); for (const mod of this.modules) await mod.onUserMessage?.(promptTextSummary(fu), this.ctx()); }
          this.transcript.save(true);
        }
      }
      return { sessionId: this.sessionId, sessionDir: this.sessionDir, text: lastText, turns: this.turn, stopReason: "max_turns" };
    } finally { this.activeAbort = undefined; }
  }

  private async callModelWithFailover(
    systemPrompt: string, tools: ReturnType<typeof buildBashToolSpecs>, promptPreview: string, signal: AbortSignal,
  ): Promise<{ response: ModelTurnResponse; target: RouteTarget } | undefined> {
    const failed = new Set<string>();
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      const target = await this.resolveTarget(promptPreview, failed);
      this.emit({ type: "turn_start", sessionId: this.sessionId, turn: this.turn, providerId: target.provider.id, model: target.model });
      try {
        const response = await this.transport.complete(target.provider, {
          systemPrompt, items: this.transcript.getItems(), tools, model: target.model,
          reasoningEffort: target.reasoningEffort ?? this.reasoningEffort, promptCacheKey: this.promptCacheKey, signal,
          onTextDelta: (delta) => this.emit({ type: "text_delta", sessionId: this.sessionId, turn: this.turn, delta }),
          onReasoningDelta: (delta) => this.emit({ type: "reasoning_delta", sessionId: this.sessionId, turn: this.turn, delta }),
        });
        return { response, target };
      } catch (err) {
        if (signal.aborted) return undefined;
        lastError = err;
        if (this.transcript.isEditPending() && this.transcript.rollbackToLastGood(err instanceof Error ? err.message : String(err))) {
          this.emit({ type: "transcript_rollback", sessionId: this.sessionId, turn: this.turn, reason: String(err) });
          continue;
        }
        let shouldRetry = false;
        let sameProvider = false;
        for (const mod of this.modules) {
          const decision = await mod.onModelError?.(err, target, this.ctx());
          if (decision?.retry) { shouldRetry = true; if (decision.sameProvider) sameProvider = true; }
        }
        if (shouldRetry && !signal.aborted && (sameProvider || !failed.has(target.provider.id))) {
          if (!sameProvider) failed.add(target.provider.id);
          await this.adoptTranscript("before_call");
          if (sameProvider) this.transcript.markAccepted();
          continue;
        }
        this.emit({ type: "error", sessionId: this.sessionId, message: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Exhausted model call failover attempts.");
  }

  private async resolveTarget(promptPreview: string, failedProviderIds: Set<string>): Promise<RouteTarget> {
    for (const mod of this.modules) {
      const target = await mod.resolveTarget?.({ ...this.ctx(), promptPreview, failedProviderIds });
      if (target) return target;
    }
    if (this.defaultTarget) return this.requestedModel && this.requestedModel !== "auto" ? { ...this.defaultTarget, model: this.requestedModel } : this.defaultTarget;
    throw new Error("No route target resolved. Attach discovery-router module or pass defaultTarget.");
  }

  private syntheticEnd(
    callId: string, output: string,
    opts: { blocked?: boolean; reason?: string; exitCode?: number | null; aborted?: boolean; backend?: string },
  ): ToolOutcome {
    const result: BashRunResult = {
      output, exitCode: opts.exitCode === undefined ? 1 : opts.exitCode, timedOut: false,
      aborted: Boolean(opts.aborted), truncated: false, durationMs: 0, backend: opts.backend ?? "none",
    };
    this.emit({
      type: "tool_end", sessionId: this.sessionId, turn: this.turn, callId, result,
      ...(opts.blocked ? { blocked: true } : {}), ...(opts.reason ? { reason: opts.reason } : {}),
    });
    return { callId, output };
  }

  private async prepareToolCall(tc: BashToolCall, signal: AbortSignal, detachSignal?: AbortSignal): Promise<PreparedTool> {
    const command = tc.arguments.command?.trim() ?? "";
    this.emit({ type: "tool_start", sessionId: this.sessionId, turn: this.turn, callId: tc.id, command, description: tc.arguments.description });
    if (signal.aborted) return { kind: "done", outcome: this.syntheticEnd(tc.id, "[onlyloops] tool execution aborted.", { aborted: true, exitCode: null }) };
    if (tc.name !== "bash") return { kind: "done", outcome: this.syntheticEnd(tc.id, `[onlyloops] unknown tool "${String(tc.name)}": only "bash" is available.`, { blocked: true, reason: "unknown tool" }) };
    if (!command) return { kind: "done", outcome: this.syntheticEnd(tc.id, "[onlyloops] invalid bash call: empty command.", { blocked: true, reason: "empty command" }) };

    let req: BashRunRequest = {
      callId: tc.id, command, description: tc.arguments.description, cwd: this.cwd, sessionDir: this.sessionDir,
      timeoutSeconds: tc.arguments.timeout_s ?? this.defaultTimeoutSeconds, maxOutputChars: this.maxOutputChars,
      env: { ...process.env, ONLYLOOPS_SESSION: this.sessionDir }, signal, detachSignal,
      onChunk: (chunk) => this.emit({ type: "tool_delta", sessionId: this.sessionId, turn: this.turn, callId: tc.id, chunk }),
    };
    for (const mod of this.modules) {
      try {
        const decision = await mod.beforeBash?.(req, this.ctx());
        if (signal.aborted) return { kind: "done", outcome: this.syntheticEnd(tc.id, "[onlyloops] tool execution aborted.", { aborted: true, exitCode: null }) };
        if (decision?.request) req = { ...req, ...decision.request };
        if (decision && decision.allow === false) {
          const reason = decision.reason || `blocked by module ${mod.name}`;
          return { kind: "done", outcome: this.syntheticEnd(tc.id, `[onlyloops] command refused: ${reason}`, { blocked: true, reason, exitCode: 126, backend: "guard" }) };
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        return { kind: "done", outcome: this.syntheticEnd(tc.id, `[onlyloops] beforeBash hook failed: ${reason}`, { blocked: true, reason, backend: "guard" }) };
      }
    }
    return { kind: "run", tc, req };
  }

  private async runPreparedTool(tc: BashToolCall, req: BashRunRequest, signal: AbortSignal): Promise<ToolOutcome> {
    if (signal.aborted) return this.syntheticEnd(tc.id, "[onlyloops] tool execution aborted.", { aborted: true, exitCode: null });
    if (req.detachSignal?.aborted) return this.syntheticEnd(tc.id, "[onlyloops] tool call skipped: user sent a steering message before execution started.", { exitCode: null });
    let result = await (req.runBuiltin ?? runBashProcess)(req);
    for (const mod of this.modules) {
      try {
        const modified = await mod.afterBash?.(req, result, this.ctx());
        if (modified) result = modified;
      } catch {
        return this.syntheticEnd(tc.id, `[onlyloops] afterBash hook failed (${mod.name}); output withheld.`, { blocked: true, reason: "afterBash hook failed", backend: "guard" });
      }
    }
    this.emit({ type: "tool_end", sessionId: this.sessionId, turn: this.turn, callId: tc.id, result });
    return { callId: tc.id, output: result.output };
  }

  private async executeToolBatch(toolCalls: BashToolCall[], stopReason: ModelTurnResponse["stopReason"], signal: AbortSignal): Promise<void> {
    const skip = (tc: BashToolCall, msg: string, opts: { blocked?: boolean; reason?: string; exitCode?: number | null }) => {
      this.emit({ type: "tool_start", sessionId: this.sessionId, turn: this.turn, callId: tc.id, command: tc.arguments.command?.trim() ?? "", description: tc.arguments.description });
      return this.syntheticEnd(tc.id, msg, opts);
    };
    if (stopReason === "max_tokens") {
      const msg = "[onlyloops] tool call not executed: response hit max_tokens, so arguments may be truncated. Re-issue with complete arguments.";
      for (const tc of toolCalls) { const done = skip(tc, msg, { blocked: true, reason: "truncated_max_tokens" }); this.transcript.append({ type: "function_call_output", call_id: done.callId, output: done.output }); }
      return;
    }
    const steerSkipMsg = "[onlyloops] tool call skipped: user sent a steering message before execution started.";
    if (this.steeringQueue.length > 0) {
      for (const tc of toolCalls) { const done = skip(tc, steerSkipMsg, { exitCode: null }); this.transcript.append({ type: "function_call_output", call_id: done.callId, output: done.output }); }
      return;
    }
    const steerAc = new AbortController();
    this.activeSteer = steerAc;
    try {
      if (this.toolExecution === "sequential" || toolCalls.length <= 1) {
        for (const tc of toolCalls) {
          const done = steerAc.signal.aborted ? skip(tc, steerSkipMsg, { exitCode: null }) : await (async () => {
            const prep = await this.prepareToolCall(tc, signal, steerAc.signal);
            const out = prep.kind === "done" ? prep.outcome : await this.runPreparedTool(prep.tc, prep.req, signal);
            if (prep.kind === "run" && !signal.aborted) await this.adoptTranscript("after_tool");
            return out;
          })();
          this.transcript.append({ type: "function_call_output", call_id: done.callId, output: done.output });
        }
        return;
      }
      // Parallel 3-phase execution (pi-agent-core): 1) sequential beforeBash; 2) bounded parallel run; 3) ordered commit.
      const outputs: ToolOutcome[] = new Array(toolCalls.length);
      const runnable: Array<{ index: number; tc: BashToolCall; req: BashRunRequest }> = [];
      for (let i = 0; i < toolCalls.length; i++) {
        if (steerAc.signal.aborted) { outputs[i] = skip(toolCalls[i]!, steerSkipMsg, { exitCode: null }); continue; }
        const prep = await this.prepareToolCall(toolCalls[i]!, signal, steerAc.signal);
        if (prep.kind === "done") outputs[i] = prep.outcome;
        else runnable.push({ index: i, tc: prep.tc, req: prep.req });
      }
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(this.maxParallelTools, runnable.length) }, async () => {
        while (cursor < runnable.length) {
          const job = runnable[cursor++]!;
          outputs[job.index] = await this.runPreparedTool(job.tc, job.req, signal);
        }
      }));
      for (const item of outputs) this.transcript.append({ type: "function_call_output", call_id: item.callId, output: item.output });
      if (runnable.length > 0 && !signal.aborted) await this.adoptTranscript("after_tool");
    } finally { this.activeSteer = undefined; }
  }

  private async adoptTranscript(when: "before_call" | "after_tool" | "between_turns"): Promise<void> {
    const res = this.transcript.adoptIfEdited(this.turn, when);
    if (res.adopted && res.record) {
      this.emit({ type: "transcript_edit", sessionId: this.sessionId, record: res.record });
      for (const mod of this.modules) await mod.onTranscriptEdit?.(res.record, this.ctx());
      this.transcript.append({ type: "message", role: "developer", content: `[onlyloops] loaded your edited transcript.json (${res.record.summary}).` });
    } else if (res.changed && res.error) {
      this.transcript.append({ type: "message", role: "developer", content: `[onlyloops] ${res.error}` });
    }
  }
}

export async function runBashProcess(req: BashRunRequest): Promise<BashRunResult> {
  const start = Date.now(), cmd = req.spawnOverride?.command ?? "bash", args = req.spawnOverride?.args ?? ["-lc", bashCommand(req.command)], backend = req.spawnOverride?.backend ?? "native";
  if (req.signal?.aborted) return { output: "[aborted]\n[exit_code: null]", exitCode: null, timedOut: false, aborted: true, truncated: false, durationMs: 0, backend };
  if (req.detachSignal?.aborted) return { output: "[onlyloops] tool call skipped: user sent a steering message before execution started.", exitCode: null, timedOut: false, aborted: false, truncated: false, durationMs: 0, backend };
  return new Promise<BashRunResult>((resolve) => {
    let outPath: string | undefined, writeFd: number | undefined, readFd: number | undefined, spillFailed = false;
    const closeFd = (fd: number | undefined) => { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } } };
    const unlinkQuiet = (p: string | undefined) => { if (p) { try { fs.unlinkSync(p); } catch { /* ignore */ } } };
    try {
      const outDir = path.join(req.sessionDir, "log", "outputs");
      fs.mkdirSync(outDir, { recursive: true });
      const candidate = path.join(outDir, `${crypto.randomBytes(6).toString("hex")}.log`);
      writeFd = fs.openSync(candidate, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_APPEND, 0o600);
      outPath = candidate; readFd = fs.openSync(outPath, "r");
    } catch { closeFd(writeFd); closeFd(readFd); writeFd = readFd = undefined; unlinkQuiet(outPath); outPath = undefined; spillFailed = true; }

    const limit = Math.max(0, req.maxOutputChars), half = Math.floor(limit / 2), readBuf = readFd !== undefined ? Buffer.allocUnsafe(65536) : undefined;
    let combined = "", head = "", tail = "", totalChars = 0, readPos = 0, truncated = false, timedOut = false, aborted = false, settled = false;
    const decOut = new TextDecoder(), decErr = new TextDecoder();

    const appendStr = (str: string) => {
      totalChars += str.length;
      if (!truncated) {
        combined += str;
        if (combined.length > limit) { truncated = true; head = half > 0 ? combined.slice(0, half) : ""; tail = half > 0 ? combined.slice(-half) : ""; combined = ""; }
      } else if (half > 0) tail = str.length >= half ? str.slice(-half) : (tail + str).slice(-half);
    };
    const emitText = (s: string) => { if (s) { appendStr(s); req.onChunk?.(s); } };
    const drainFile = (maxPos: number, maxBytes = Number.POSITIVE_INFINITY, holdUtf8 = false) => {
      if (readFd === undefined || !readBuf) return;
      for (let budget = maxBytes, n = 0; readPos < maxPos && budget > 0; ) {
        try { n = fs.readSync(readFd, readBuf, 0, Math.min(readBuf.length, maxPos - readPos, budget), readPos); } catch { spillFailed = true; break; }
        if (n <= 0) break;
        const usable = holdUtf8 ? trimIncompleteUtf8(readBuf, n) : n;
        if (usable <= 0) break;
        readPos += usable; budget -= usable; emitText(decOut.decode(readBuf.subarray(0, usable), { stream: true }));
        if (usable < n && readPos + (n - usable) >= maxPos) break;
      }
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { cwd: req.cwd, env: req.env, detached: true, stdio: writeFd !== undefined ? ["ignore", writeFd, writeFd] : ["ignore", "pipe", "pipe"] });
    } catch (err) {
      closeFd(writeFd); closeFd(readFd); unlinkQuiet(outPath);
      resolve({ output: `[spawn error: ${err instanceof Error ? err.message : String(err)}]\n[exit_code: 127]`, exitCode: 127, timedOut: false, aborted: false, truncated: false, durationMs: Date.now() - start, backend });
      return;
    }
    closeFd(writeFd); writeFd = undefined;

    let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
    const pollTimer = readFd !== undefined && req.onChunk ? setInterval(() => { try { drainFile(fs.fstatSync(readFd!).size, 262144, true); } catch { /* ignore */ } }, 50) : undefined;
    pollTimer?.unref?.();
    const killGroup = () => { if (!child.pid) return; try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* ignore */ } } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, Math.min(2_147_483_647, Math.max(1, req.timeoutSeconds) * 1000));
    const onAbort = () => { aborted = true; killGroup(); };
    const cleanupListeners = () => { clearTimeout(timer); if (pollTimer) clearInterval(pollTimer); if (exitDrainTimer) clearTimeout(exitDrainTimer); req.signal?.removeEventListener("abort", onAbort); req.detachSignal?.removeEventListener("abort", onDetach); };
    const pumpTo = (endPos: number, holdUtf8: boolean, done: () => void) => {
      if (readFd === undefined) { child.stdout?.destroy(); child.stderr?.destroy(); done(); return; }
      const step = () => {
        const prev = readPos;
        if (!spillFailed && readPos < endPos) drainFile(endPos, 1024 * 1024, holdUtf8);
        if (!spillFailed && readPos > prev && readPos < endPos) { setImmediate(step); return; }
        closeFd(readFd); readFd = undefined; done();
      };
      step();
    };
    const onDetach = () => {
      if (settled) return;
      settled = true; cleanupListeners(); child.unref();
      let endPos = readPos;
      if (readFd !== undefined) { try { endPos = fs.fstatSync(readFd).size; } catch { spillFailed = true; } }
      const live = child.exitCode === null && child.signalCode === null;
      pumpTo(endPos, live, () => {
        if (!live) { emitText(decOut.decode()); emitText(decErr.decode()); }
        const jobId = `job_${crypto.randomBytes(4).toString("hex")}`, pid = child.pid, pgid = child.pid, statusPath = recordDetachedJob(req, jobId, pid, outPath, readPos, start, backend, child);
        const note = outPath && !spillFailed ? `full output: ${outPath}` : "full output spill failed";
        const raw = sanitizeSurrogates(truncated ? `${head}\n\n... [truncated ${totalChars - limit} chars; ${note}] ...\n\n${tail}` : combined);
        const meta = [
          "[detached to background due to user steer — process still running]",
          `[job_id: ${jobId} | pid: ${pid ?? "unknown"} | pgid: ${pgid ?? "unknown"} | offset: ${readPos}]`,
          ...(outPath ? [`[log_path: ${outPath}]`] : []), ...(statusPath ? [`[status_file: ${statusPath}]`] : []),
          `[inspect: \`onlyloops jobs poll ${jobId} --wait 5\` | \`onlyloops jobs list\` | \`onlyloops jobs kill ${jobId}\`${outPath ? ` (or \`tail -c +${readPos + 1} ${outPath}\`${statusPath ? ` / \`cat ${statusPath}\`` : ""})` : ""}]`,
        ].join("\n");
        resolve({ output: `${raw}${raw ? "\n" : ""}${meta}`.trim(), exitCode: null, timedOut: false, aborted: false, detached: true, jobId, pid, pgid, fullOutputPath: outPath, jobStatusPath: statusPath, outputOffset: readPos, truncated, durationMs: Date.now() - start, backend });
      });
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });
    req.detachSignal?.addEventListener("abort", onDetach, { once: true });
    if (readFd === undefined) {
      child.stdout?.on("data", (b: Buffer) => emitText(decOut.decode(b, { stream: true })));
      child.stderr?.on("data", (b: Buffer) => emitText(decErr.decode(b, { stream: true })));
    }

    const finalize = (exitCode: number | null) => {
      if (settled) return;
      settled = true; cleanupListeners();
      let endPos = readPos;
      if (readFd !== undefined) { try { endPos = fs.fstatSync(readFd).size; } catch { spillFailed = true; } }
      pumpTo(endPos, false, () => {
        emitText(decOut.decode()); emitText(decErr.decode());
        if (outPath && (!truncated || spillFailed)) { unlinkQuiet(outPath); outPath = undefined; }
        const artifact = truncated && !spillFailed ? outPath : undefined, note = artifact ? `full output: ${artifact}` : "full output spill failed";
        const raw = truncated ? `${head}\n\n... [truncated ${totalChars - limit} chars; ${note}] ...\n\n${tail}` : combined;
        const footer = timedOut ? `\n[timed out after ${req.timeoutSeconds}s]` : aborted ? "\n[aborted]" : "";
        resolve({ output: `${sanitizeSurrogates(raw)}${footer}\n[exit_code: ${exitCode ?? "null"}]`.trim(), exitCode, timedOut, aborted, truncated, fullOutputPath: artifact, durationMs: Date.now() - start, backend });
      });
    };
    child.on("error", (err) => { appendStr(`\n[spawn error: ${err.message}]`); finalize(127); });
    if (readFd !== undefined) child.on("exit", (code) => finalize(code));
    else { child.on("close", (code) => finalize(code)); child.on("exit", (code) => { if (!settled && !exitDrainTimer) exitDrainTimer = setTimeout(() => finalize(code), 50); }); }
  });
}

function writeJobAtomically(filePath: string, data: Record<string, unknown>): void {
  const tmp = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 }); fs.renameSync(tmp, filePath);
}
function recordDetachedJob(req: BashRunRequest, id: string, pid: number | undefined, logPath: string | undefined, offset: number, startMs: number, backend: string, child: ReturnType<typeof spawn>): string | undefined {
  try {
    const dir = path.join(req.sessionDir, "log", "jobs"), statusPath = path.join(dir, `${id}.json`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const exited = child.exitCode !== null || child.signalCode !== null, now = new Date().toISOString();
    const record: Record<string, unknown> = {
      id, pid: pid ?? null, pgid: pid ?? null, command: req.command, ...(req.description ? { description: req.description } : {}),
      cwd: req.cwd, backend, logPath: logPath ?? null, detachedAtOffset: offset, lastReadOffset: offset, startedAt: new Date(startMs).toISOString(), detachedAt: now,
      status: exited ? "exited" : "running", exitCode: exited ? child.exitCode : null, signal: exited ? child.signalCode : null, finishedAt: exited ? now : null,
    };
    writeJobAtomically(statusPath, record);
    if (!exited) child.once("exit", (code, sig) => { try { writeJobAtomically(statusPath, { ...record, status: "exited", exitCode: code, signal: sig ?? null, finishedAt: new Date().toISOString() }); } catch { /* ignore */ } });
    return statusPath;
  } catch { return undefined; }
}
function trimIncompleteUtf8(buf: Buffer, len: number): number {
  let back = 0; while (back < 3 && len - 1 - back >= 0 && (buf[len - 1 - back]! & 0xc0) === 0x80) back++;
  const leadIdx = len - 1 - back; if (leadIdx < 0) return len;
  const b = buf[leadIdx]!, exp = (b & 0x80) === 0 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
  return exp > 1 && back + 1 < exp ? leadIdx : len;
}
function sanitizeSurrogates(text: string): string { return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, ""); }
function promptTextSummary(input: UserPromptInput): string { return typeof input === "string" ? input : input.map((p) => (p.type === "input_image" ? "[image]" : p.text)).filter(Boolean).join("\n"); }
