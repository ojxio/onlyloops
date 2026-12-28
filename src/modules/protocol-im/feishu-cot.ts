import { redact } from "./redact.js";
import type { KernelEvent } from "../../core/types.js";

export interface FeishuCotHandle {
  messageId: string;
  cotId: string;
}

export interface FeishuCotEvent {
  event_type: string;
  content: string;
  timestamp: number;
}

export interface FeishuCotTransport {
  createCot(chatId: string, opts?: { originMessageId?: string; replyInThread?: boolean }): Promise<FeishuCotHandle>;
  appendCot(cotId: string, messageId: string, events: FeishuCotEvent[]): Promise<void>;
  completeCot(cotId: string, messageId: string, reason: "done" | "error"): Promise<void>;
}

export interface FeishuNativeCotOptions {
  transport: FeishuCotTransport;
  chatId: string;
  threadId: string;
  runId: string;
  originMessageId?: string;
  replyInThread?: boolean;
  onStarted?(handle: FeishuCotHandle): void;
  onError?(error: unknown): void;
  now?: () => number;
}

const TEXT_CHUNK_SIZE = 300;
const MAX_EVENTS_PER_BATCH = 48;
const MAX_TOOL_RESULT_CHARS = 1024;
const MAX_COMMAND_CHARS = 512;
/** Hard UTF-8 byte cap for a single CoT event's serialized `content` JSON (Feishu rejects oversized payloads with code 10001). */
const MAX_EVENT_CONTENT_BYTES = 2048;

function preview(text: string, maxChars: number): string {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join("")}…`;
}

function fitSerializedField(
  basePayload: Record<string, unknown>,
  fieldKey: "content" | "delta",
  rawValue: string,
  maxEventBytes: number,
  wrap?: (candidate: string) => string,
): string {
  const encode = wrap ?? ((s: string) => s);
  if (Buffer.byteLength(JSON.stringify({ ...basePayload, [fieldKey]: encode(rawValue) }), "utf-8") <= maxEventBytes) {
    return encode(rawValue);
  }
  const chars = [...rawValue];
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = `${chars.slice(0, mid).join("")}…`;
    const serialized = JSON.stringify({ ...basePayload, [fieldKey]: encode(candidate) });
    if (Buffer.byteLength(serialized, "utf-8") <= maxEventBytes) lo = mid;
    else hi = mid - 1;
  }
  const best = lo > 0 ? `${chars.slice(0, lo).join("")}…` : "…";
  return encode(best);
}

function makeEvent(eventType: string, payload: Record<string, unknown>, timestamp: number): FeishuCotEvent {
  let content = JSON.stringify(payload);
  if (Buffer.byteLength(content, "utf-8") > MAX_EVENT_CONTENT_BYTES) {
    const trimmed: Record<string, unknown> = { ...payload };
    if (eventType === "TOOL_CALL_ARGS" && typeof trimmed.delta === "string") {
      try {
        const parsed = JSON.parse(trimmed.delta) as Record<string, unknown>;
        if (typeof parsed.command === "string") {
          trimmed.delta = fitSerializedField(
            trimmed,
            "delta",
            parsed.command,
            MAX_EVENT_CONTENT_BYTES,
            (cmd) => JSON.stringify({ ...parsed, command: cmd }),
          );
          content = JSON.stringify(trimmed);
        }
      } catch {
        /* fall through to generic field trimming */
      }
    }
    if (Buffer.byteLength(content, "utf-8") > MAX_EVENT_CONTENT_BYTES) {
      for (const key of ["content", "delta"] as const) {
        if (typeof trimmed[key] === "string") {
          trimmed[key] = fitSerializedField(trimmed, key, trimmed[key], MAX_EVENT_CONTENT_BYTES);
        }
      }
      content = JSON.stringify(trimmed);
    }
  }
  return {
    event_type: eventType,
    content,
    timestamp,
  };
}

function formatToolResult(output: string, isError: boolean): string {
  const trimmed = preview(redact(output.trim()), MAX_TOOL_RESULT_CHARS);
  if (!trimmed) return isError ? "[error]" : "(ok)";
  if (isError && !trimmed.startsWith("[error]")) return `[error]\n${trimmed}`;
  return trimmed;
}

/**
 * Feishu native Chain-of-Thought (`message_cot`) session driver (migrated from Avatar's Cot).
 *
 * Streams RUN_STARTED, intermediate TEXT_MESSAGE_*, TOOL_CALL_* / TOOL_CALL_RESULT,
 * and terminal RUN_FINISHED / RUN_ERROR events serially, then completes the CoT bubble.
 */
export class FeishuNativeCotSession {
  private handle?: FeishuCotHandle;
  private readonly queue: FeishuCotEvent[][] = [];
  private readonly openTools = new Map<string, string>();
  private toolSeq = 0;
  private textSeq = 0;
  private reasoningBuf = "";
  private textBuf = "";
  private started = false;
  private closed = false;
  private startPromise?: Promise<FeishuCotHandle | undefined>;
  private flushing?: Promise<void>;
  private readonly now: () => number;

  constructor(private readonly options: FeishuNativeCotOptions) {
    this.now = options.now ?? Date.now;
  }

  get active(): boolean {
    return Boolean(this.handle) && !this.closed;
  }

  get messageId(): string | undefined {
    return this.handle?.messageId;
  }

  get cotId(): string | undefined {
    return this.handle?.cotId;
  }

  private ensureStarted(): void {
    if (!this.closed && !this.started && !this.startPromise) {
      void this.start();
    }
  }

  async start(): Promise<FeishuCotHandle | undefined> {
    if (this.closed) return undefined;
    if (this.handle) return this.handle;
    if (this.startPromise) return this.startPromise;
    const pending = (async () => {
      try {
        const handle = await this.options.transport.createCot(this.options.chatId, {
          originMessageId: this.options.originMessageId,
          replyInThread: this.options.replyInThread,
        });
        this.handle = handle;
        const threadId = this.options.threadId || handle.messageId;
        this.started = true;
        this.options.onStarted?.(handle);
        this.queue.unshift([
          makeEvent(
            "RUN_STARTED",
            {
              threadId,
              runId: this.options.runId,
              input: {
                statusText: {
                  running: { zh_cn: "执行任务中", en_us: "Working" },
                },
              },
            },
            this.now(),
          ),
        ]);
        this.scheduleDrain();
        return handle;
      } catch (error) {
        this.options.onError?.(error);
        return undefined;
      }
    })();
    this.startPromise = pending;
    return pending;
  }

  pushText(text: string): void {
    const trimmed = redact(text.trim());
    if (!trimmed || this.closed) return;
    const ts = this.now();
    this.textSeq += 1;
    const id = `mid-${this.textSeq}`;
    const events: FeishuCotEvent[] = [
      makeEvent("TEXT_MESSAGE_START", { messageId: id, role: "assistant" }, ts),
    ];
    const chars = [...trimmed];
    let idx = 0;
    for (let i = 0; i < chars.length; i += TEXT_CHUNK_SIZE) {
      events.push(
        makeEvent(
          "TEXT_MESSAGE_CONTENT",
          { messageId: id, index: idx, delta: chars.slice(i, i + TEXT_CHUNK_SIZE).join("") },
          ts + idx + 1,
        ),
      );
      idx += 1;
    }
    events.push(makeEvent("TEXT_MESSAGE_END", { messageId: id }, ts + events.length));
    for (let i = 0; i < events.length; i += MAX_EVENTS_PER_BATCH) {
      this.queue.push(events.slice(i, i + MAX_EVENTS_PER_BATCH));
    }
    this.ensureStarted();
    this.scheduleDrain();
  }

  onKernelEvent(ev: KernelEvent): void {
    if (this.closed) return;
    if (ev.type === "reasoning_delta") {
      this.reasoningBuf += ev.delta;
      if (ev.delta.trim()) this.ensureStarted();
      return;
    }
    if (ev.type === "text_delta") {
      this.textBuf += ev.delta;
      return;
    }
    if (ev.type === "tool_start") {
      this.flushReasoning();
      this.flushNarration();
      this.recordToolStart(ev.callId, ev.command, ev.description);
      return;
    }
    if (ev.type === "tool_end") {
      const isError = Boolean(
        ev.blocked ||
          ev.result.timedOut ||
          ev.result.aborted ||
          (ev.result.exitCode !== null && ev.result.exitCode !== 0),
      );
      const output = ev.blocked && ev.reason ? `${ev.reason}\n${ev.result.output}` : ev.result.output;
      this.recordToolResult(ev.callId, output, isError);
      return;
    }
    if (ev.type === "turn_end") {
      this.flushReasoning();
      // Only emit text into CoT when the turn continues with tool calls;
      // final assistant answers are delivered in the final Feishu card.
      if (ev.stopReason === "tool_calls") {
        this.flushNarration();
      } else {
        this.textBuf = "";
      }
    }
  }

  async finish(status: "done" | "aborted" | "failed"): Promise<void> {
    if (this.closed) return;
    // Wait for any in-flight lazy createCot so we never orphan a Working bubble.
    if (this.startPromise && !this.handle) {
      await this.startPromise;
    }
    this.flushReasoning();
    this.textBuf = "";
    this.openTools.clear();
    if (!this.handle) {
      this.closed = true;
      return;
    }
    const threadId = this.options.threadId || this.handle.messageId;
    const [kind, runStatus, completeReason]: [string, string, "done" | "error"] =
      status === "done"
        ? ["RUN_FINISHED", "done", "done"]
        : status === "aborted"
          ? ["RUN_FINISHED", "interrupted", "error"]
          : ["RUN_ERROR", "failed", "error"];
    this.queue.push([
      makeEvent(kind, { threadId, runId: this.options.runId, status: runStatus }, this.now()),
    ]);
    while (this.flushing || this.queue.length > 0) {
      this.scheduleDrain();
      await this.flushing;
    }
    this.closed = true;
    try {
      await this.options.transport.completeCot(this.handle.cotId, this.handle.messageId, completeReason);
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  private flushReasoning(): void {
    if (!this.reasoningBuf.trim()) {
      this.reasoningBuf = "";
      return;
    }
    const text = this.reasoningBuf;
    this.reasoningBuf = "";
    this.pushText(text);
  }

  private flushNarration(): void {
    if (!this.textBuf.trim()) {
      this.textBuf = "";
      return;
    }
    const text = this.textBuf;
    this.textBuf = "";
    this.pushText(text);
  }

  private recordToolStart(callId: string, command: string, description?: string): void {
    this.toolSeq += 1;
    const toolCallId = `tool-${this.toolSeq}`;
    if (callId) this.openTools.set(callId, toolCallId);
    const ts = this.now();
    const cmd = preview(redact(command.trim()), MAX_COMMAND_CHARS);
    const compact = cmd.split(/\s+/).filter(Boolean).join(" ");
    const title = description?.trim()
      ? `bash · ${preview(redact(description.trim()), 65)}`
      : compact
        ? `bash · ${preview(compact, 65)}`
        : `bash · ${this.toolSeq}`;
    const events: FeishuCotEvent[] = [
      makeEvent("TOOL_CALL_START", { toolCallId, toolCallName: "bash", title }, ts),
    ];
    if (cmd) {
      events.push(
        makeEvent("TOOL_CALL_ARGS", { toolCallId, delta: JSON.stringify({ command: cmd }) }, ts + 1),
      );
    }
    events.push(makeEvent("TOOL_CALL_END", { toolCallId }, ts + events.length));
    this.queue.push(events);
    this.ensureStarted();
    this.scheduleDrain();
  }

  private recordToolResult(callId: string, output: string, isError: boolean): void {
    const toolCallId = callId ? this.openTools.get(callId) : undefined;
    if (callId) this.openTools.delete(callId);
    if (!toolCallId) return;
    const content = formatToolResult(output, isError);
    if (!content) return;
    this.queue.push([
      makeEvent(
        "TOOL_CALL_RESULT",
        {
          messageId: `tool-res-${toolCallId}`,
          toolCallId,
          content,
          role: "tool",
        },
        this.now(),
      ),
    ]);
    this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (!this.handle || !this.started || this.flushing) return;
    this.flushing = this.drain().finally(() => {
      this.flushing = undefined;
      if (this.queue.length > 0 && this.handle && !this.closed) {
        this.scheduleDrain();
      }
    });
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0 && this.handle) {
      const batch = this.queue.shift()!;
      try {
        await this.options.transport.appendCot(this.handle.cotId, this.handle.messageId, batch);
      } catch (error) {
        this.options.onError?.(error);
      }
    }
  }
}
