import { redact } from "./redact.js";
import type { OnlyLoopsModule, KernelEvent } from "../../core/types.js";
import { extractDiffSummary, TurnSnapshotTracker, type IMEvent, type IMTurnSnapshot, type IMArtifactRef } from "./primitives.js";

export interface ChatBridgePayload {
  responseKind: "progress" | "final";
  attention: boolean;
  markdown: string;
}

/**
 * IM / ChatBridge-compatible structured event stream adapter.
 * Translates fine-grained kernel events into clean, chat-friendly IM cards/messages
 * without coupling any Feishu/Slack SDK directly into the OnlyLoops core.
 */
export interface IMAdapterOptions {
  onIMEvent: (event: IMEvent) => void | Promise<void>;
  tracker?: TurnSnapshotTracker;
  onSnapshot?: (snapshot: IMTurnSnapshot) => void | Promise<void>;
}
export function createIMAdapterModule(options: IMAdapterOptions): OnlyLoopsModule {
  let tracker = options.tracker;
  const liveProgress = Boolean(tracker || options.onSnapshot);
  const commands = new Map<string, string>();
  function emit(event: IMEvent) {
    if (!tracker && options.onSnapshot) tracker = new TurnSnapshotTracker(event.sessionId);
    tracker?.consume(event);
    return Promise.all([options.onIMEvent(event), tracker && options.onSnapshot?.(tracker.snapshot)]);
  }
  let toolCount = 0;

  return {
    name: "protocol-im",
    async onEvent(ev: KernelEvent) {
      const now = new Date().toISOString();

      if (liveProgress && ev.type === "module_event" && ev.module === "meter-xray" && ev.name === "meter") {
        await emit({
          kind: "context_usage",
          sessionId: ev.sessionId,
          timestamp: now,
          title: "Context usage",
          body: "",
          needsAttention: false,
          metadata: { contextTokens: ev.payload.contextTokens, contextWindow: ev.payload.contextWindow },
        });
      } else if (ev.type === "tool_start") {
        toolCount += 1;
        const command = redact(ev.command);
        commands.set(ev.callId, command);
        await emit({
          kind: "tool_activity",
          sessionId: ev.sessionId,
          timestamp: now,
          title: `Step ${toolCount}: ${redact(ev.description || "Run command")}`,
          body: `\`${command.slice(0, 140)}\``,
          needsAttention: false,
          metadata: { callId: ev.callId, turn: ev.turn },
        });
      } else if (liveProgress && ev.type === "turn_start") {
        // Wait for turn_end to classify credentials split across text deltas.
        await emit({ kind: "progress", sessionId: ev.sessionId, timestamp: now, title: "Working",
          body: "", needsAttention: false,
          metadata: { turn: ev.turn, model: ev.model, start: true } });
      } else if (ev.type === "tool_end") {
        const command = commands.get(ev.callId);
        commands.delete(ev.callId);
        const base = { sessionId: ev.sessionId, timestamp: now, needsAttention: false };
        const events: IMEvent[] = [];
        if (liveProgress) events.push({ ...base, kind: "tool_activity", title: "Command finished", body: "",
          metadata: { callId: ev.callId, turn: ev.turn, status: ev.blocked || (!ev.result.detached && ev.result.exitCode !== 0) ? "error" : "done" } });
        const diff = extractDiffSummary(redact(ev.result.output), command);
        if (diff) events.push({ ...base, kind: "diff_summary", title: "Changes", body: diff.snippet, metadata: { diff } });
        if (ev.result.fullOutputPath) {
          const artifact: IMArtifactRef = { path: redact(ev.result.fullOutputPath), label: "Full command output", kind: "log" };
          events.push({ ...base, kind: "artifact", title: artifact.label, body: artifact.path, metadata: { artifact } });
        }
        if (ev.blocked) events.push({
          kind: "approval_required",
          sessionId: ev.sessionId,
          timestamp: now,
          title: "Command blocked by guard",
          body: ev.reason ? redact(ev.reason) : "Blocked by policy guard; human approval required.",
          needsAttention: true,
          metadata: { callId: ev.callId, turn: ev.turn },
        });
        await Promise.all(events.map(emit));
      } else if (ev.type === "transcript_edit") {
        const summary = redact(ev.record.summary);
        await emit({
          kind: "context_pruned",
          sessionId: ev.sessionId,
          timestamp: now,
          title: "Context self-pruned",
          body: summary,
          needsAttention: false,
          metadata: { ...ev.record, summary },
        });
      } else if (ev.type === "turn_end" && ev.stopReason === "stop") {
        await emit({
          kind: "final",
          sessionId: ev.sessionId,
          timestamp: now,
          title: "Task completed",
          body: redact(ev.text) || "(completed with no text output)",
          needsAttention: false,
          metadata: {
            turn: ev.turn,
            model: ev.model,
            providerId: ev.providerId,
            usage: ev.usage,
            toolCalls: toolCount,
          },
        });
      } else if (liveProgress && ev.type === "turn_end") {
        await emit({ kind: "progress", sessionId: ev.sessionId, timestamp: now, title: "Working", body: redact(ev.text),
          needsAttention: false, metadata: { turn: ev.turn, model: ev.model, usage: ev.usage } });
      } else if (ev.type === "error") {
        await emit({
          kind: "error",
          sessionId: ev.sessionId,
          timestamp: now,
          title: "Execution error",
          body: redact(ev.message),
          needsAttention: true,
        });
      }
    },
  };
}

export function formatForChatBridge(event: IMEvent): ChatBridgePayload {
  const isFinal = event.kind === "final" || event.kind === "error";
  const prefix = event.needsAttention ? "⚠️ " : event.kind === "final" ? "✅ " : "";
  const markdown =
    event.kind === "final"
      ? event.body
      : `${prefix}**${event.title}**\n${event.body}`;
  return {
    responseKind: isFinal ? "final" : "progress",
    attention: event.needsAttention,
    markdown,
  };
}
