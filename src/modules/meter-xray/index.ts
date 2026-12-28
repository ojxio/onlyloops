import fs from "node:fs";
import path from "node:path";
import type { ContextEditRecord, OnlyLoopsModule, ModelCostSpec, TranscriptItem, TurnProjection, UsageMetrics } from "../../core/types.js";
import { ContextMeter, estimateItemTokens } from "./context.js";

export interface MeterSnapshot {
  turn: number;
  contextTokens: number;
  contextWindow?: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalCacheWriteTokens: number;
  totalOutputTokens: number;
  cacheHitRate: number;
  costUsd: number;
  elapsedSeconds: number;
  transcriptEdits: number;
  transcriptBytes?: number;
  estimatedContextTokens?: number;
  contextHint?: string;
}

export interface MeterStatusLineOptions {
  transcriptPath?: string;
  softContextRatio?: number;
  softTranscriptBytes?: number;
}

export interface MeterXRayOptions {
  sessionDir: string;
  contextWindow?: number;
  /** Soft context ratio (0..1) above which [meter] appends a cache-aware batch-fold hint (default: 0.7). */
  softContextRatio?: number;
  /** Soft transcript.json byte threshold above which [meter] appends a cold-replay size hint (default: 2.5 MiB). */
  softTranscriptBytes?: number;
  /** Enable reactive onModelError overflow tail-retention recovery (default: true). */
  overflowRecovery?: boolean;
  /** Fraction of the smaller of the current size and the limit to retain (default 0.93). */
  overflowRetainRatio?: number;
}

export interface OverflowRecoveryResult {
  trimmed: boolean;
  droppedItems: number;
  keptItems: number;
  bytesBefore: number;
  bytesAfter: number;
  backupPath?: string;
}

export const DEFAULT_SOFT_CONTEXT_RATIO = 0.7;
export const DEFAULT_SOFT_TRANSCRIPT_BYTES = Math.round(2.5 * 1024 * 1024);
export const DEFAULT_OVERFLOW_RETAIN_RATIO = 0.93;
export const DEFAULT_OVERFLOW_WINDOW_TOKENS = 512_000;
export const DEFAULT_OVERFLOW_BYTE_LIMIT = 4 * 1024 * 1024;

const NON_OVERFLOW_EXCLUSION_RE =
  /\b429\b|rate[_\s-]?limit|quota|monthly\s+limit|image[^\n]{0,40}(?:too\s+large|exceeds)/i;

const CONTEXT_OVERFLOW_RE =
  /context_length_exceeded|maximum context length|context window|too many tokens|prompt is too long|input is too long|request too large|payload too large|request entity too large|\b413\b|replay[^\n]{0,40}limit|does not fit[^\n]{0,40}session|(?:context|prompt|input|payload|request|body|history|replay)[^\n]{0,40}exceeds[^\n]{0,40}(?:limit|maximum|window|bytes|mib|mb)|4\s*mib|4194304|重放[^\n]{0,20}(?:上限|超过)/i;

const BYTE_OVERFLOW_RE =
  /payload too large|request entity too large|request too large|\b413\b|replay[^\n]{0,40}limit|does not fit[^\n]{0,40}session|\d\s*(?:mib|mb|bytes?|b)\b|\bbytes?\b|字节|4194304/i;

export function isContextOverflowError(error: unknown): boolean {
  if (error && typeof error === "object" && (error as { status?: unknown }).status === 429) {
    return false;
  }
  const msg = error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error ?? "");
  if (NON_OVERFLOW_EXCLUSION_RE.test(msg)) return false;
  return CONTEXT_OVERFLOW_RE.test(msg);
}

export function parseOverflowByteLimit(error: unknown): number | undefined {
  const msg = error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error ?? "");
  if (!BYTE_OVERFLOW_RE.test(msg)) return undefined;
  // Generic request-size diagnostics also describe token windows.
  if (/\d\s*tokens?\b/i.test(msg) && !/\d\s*(?:mib|mb|bytes?|b)\b|字节/i.test(msg)) return undefined;
  const sessionBytesMatch = /session\s*\(\s*([\d,]+)\s*bytes?\s*\)/i.exec(msg);
  if (sessionBytesMatch) {
    const val = Number(sessionBytesMatch[1]!.replace(/,/g, ""));
    if (Number.isFinite(val) && val >= 65_536) return val;
  }
  const candidates: number[] = [];
  for (const m of msg.matchAll(/(\d+(?:\.\d+)?)\s*(mib|mb)\b/gi)) {
    const val = Math.floor(Number(m[1]) * 1024 * 1024);
    if (Number.isFinite(val) && val >= 65_536) candidates.push(val);
  }
  for (const m of msg.matchAll(/(?:limit|max(?:imum)?|上限)[^\d]{0,20}([\d,]{6,})\s*(?:bytes?|字节|b\b)/gi)) {
    const val = Number(m[1]!.replace(/,/g, ""));
    if (Number.isFinite(val) && val >= 65_536) candidates.push(val);
  }
  if (/4194304/.test(msg)) candidates.push(4_194_304);
  if (candidates.length > 0) return Math.min(...candidates);
  return DEFAULT_OVERFLOW_BYTE_LIMIT;
}

function groupAtomicItems(items: TranscriptItem[]): TranscriptItem[][] {
  const groups: TranscriptItem[][] = [];
  let current: TranscriptItem[] = [];
  const pendingCalls = new Set<string>();

  for (const item of items) {
    if (item.type === "reasoning" && pendingCalls.size === 0) {
      // Keep leading reasoning attached to the immediately following tool-call block (if any).
      if (current.length > 0 && current.some((it) => it.type !== "reasoning")) {
        groups.push(current);
        current = [];
      }
      current.push(item);
    } else if (item.type === "function_call") {
      if (pendingCalls.size === 0 && current.length > 0 && current.some((it) => it.type !== "reasoning")) {
        groups.push(current);
        current = [];
      }
      pendingCalls.add(item.call_id);
      current.push(item);
    } else if (item.type === "function_call_output") {
      current.push(item);
      pendingCalls.delete(item.call_id);
      if (pendingCalls.size === 0) {
        groups.push(current);
        current = [];
      }
    } else if (pendingCalls.size > 0) {
      current.push(item);
    } else {
      if (current.length > 0) {
        groups.push(current);
        current = [];
      }
      groups.push([item]);
    }
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** Retain the newest complete groups within the applicable budget, always keeping the last group. */
export function trimTranscriptForOverflowRecovery(options: {
  transcriptPath: string;
  sessionDir: string;
  turn: number;
  error: unknown;
  contextWindow?: number;
  retainRatio?: number;
}): OverflowRecoveryResult {
  const { transcriptPath, sessionDir, turn, error } = options;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { trimmed: false, droppedItems: 0, keptItems: 0, bytesBefore: 0, bytesAfter: 0 };
  }
  const raw = fs.readFileSync(transcriptPath, "utf-8");
  const bytesBefore = Buffer.byteLength(raw, "utf-8");
  const parsed = JSON.parse(raw) as { items?: TranscriptItem[] } | TranscriptItem[];
  const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
  if (items.length <= 1) {
    return { trimmed: false, droppedItems: 0, keptItems: items.length, bytesBefore, bytesAfter: bytesBefore };
  }

  const retainRatio = Math.min(0.95, Math.max(0.35, options.retainRatio ?? DEFAULT_OVERFLOW_RETAIN_RATIO));
  const windowTokens = options.contextWindow && options.contextWindow > 0 ? options.contextWindow : DEFAULT_OVERFLOW_WINDOW_TOKENS;
  const byteLimit = parseOverflowByteLimit(error);
  const groups = groupAtomicItems(items);
  if (groups.length <= 1) {
    return { trimmed: false, droppedItems: 0, keptItems: items.length, bytesBefore, bytesAfter: bytesBefore };
  }

  // Only a payload limit should charge inline image encoding. Reserve room for the recovery note.
  const sizes = groups.map((group) => byteLimit
    ? Buffer.byteLength(JSON.stringify({ items: group }, null, 2)) - 18
    : group.reduce((tokens, item) => tokens + estimateItemTokens(item), 0));
  const current = byteLimit ? bytesBefore : sizes.reduce((sum, size) => sum + size, 0);
  const budget = Math.floor(Math.min(current, byteLimit ?? windowTokens) * retainRatio);
  const effectiveBudget = Math.max(0, budget - (byteLimit ? 640 : 160));
  const keptGroups: TranscriptItem[][] = [];
  let retained = 0;

  for (let i = groups.length - 1; i >= 0; i--) {
    const g = groups[i]!;
    const sz = sizes[i]!;
    const mustKeep = keptGroups.length === 0;
    if (mustKeep || retained + sz <= effectiveBudget) {
      keptGroups.push(g);
      retained += sz;
    } else {
      break;
    }
  }
  keptGroups.reverse();
  const kept = keptGroups.flat();
  const droppedItems = items.length - kept.length;
  if (droppedItems <= 0) {
    return { trimmed: false, droppedItems: 0, keptItems: items.length, bytesBefore, bytesAfter: bytesBefore };
  }

  // Backup full transcript before trimming (preserve original full backup if a second recovery runs in the same turn).
  let backupPath: string | undefined;
  try {
    const stateDir = path.join(sessionDir, ".state");
    fs.mkdirSync(stateDir, { recursive: true });
    backupPath = path.join(stateDir, `overflow-backup-turn-${turn}.json`);
    if (!fs.existsSync(backupPath)) {
      fs.writeFileSync(backupPath, raw, "utf-8");
    }
  } catch {
    backupPath = undefined;
  }

  const errMsg = (error instanceof Error ? error.message : String(error ?? "")).replace(/\s+/g, " ").slice(0, 220);
  const backupNote = backupPath ? ` Full pre-trim backup saved at ${backupPath}.` : "";
  const hintItem: TranscriptItem = {
    type: "message",
    role: "developer",
    content:
      `[onlyloops:overflow-recovery] Previous model call hit a context/payload limit (${errMsg}). ` +
      `Trimmed the oldest ${droppedItems} item(s) and retained the newest ${kept.length} item(s) ` +
      `(~${fmtBytes(Buffer.byteLength(JSON.stringify({ items: kept }, null, 2)))}, preserving the latest tail).${backupNote} ` +
      `Please prune/fold spent tool outputs in ${transcriptPath} now so subsequent turns stay safely under the limit.`,
  };

  const nextItems = [hintItem, ...kept];
  const nextRaw = JSON.stringify({ items: nextItems }, null, 2) + "\n";
  const tmp = `${transcriptPath}.recovery.tmp`;
  fs.writeFileSync(tmp, nextRaw, "utf-8");
  fs.renameSync(tmp, transcriptPath);

  return {
    trimmed: true,
    droppedItems,
    keptItems: nextItems.length,
    bytesBefore,
    bytesAfter: Buffer.byteLength(nextRaw, "utf-8"),
    backupPath,
  };
}

interface Pricing {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
}

const BUILTIN_PRICING: Array<{ pattern: RegExp; pricing: Pricing }> = [
  { pattern: /claude-opus/i, pricing: { input: 15, cachedInput: 1.5, cacheWrite: 18.75, output: 75 } },
  { pattern: /claude-sonnet/i, pricing: { input: 3, cachedInput: 0.3, cacheWrite: 3.75, output: 15 } },
  { pattern: /claude-haiku/i, pricing: { input: 0.8, cachedInput: 0.08, cacheWrite: 1.0, output: 4 } },
  { pattern: /gpt-5|o3|codex/i, pricing: { input: 2.5, cachedInput: 0.25, cacheWrite: 2.5, output: 10 } },
  { pattern: /gemini-2\.5|gemini-3/i, pricing: { input: 1.25, cachedInput: 0.31, cacheWrite: 1.25, output: 10 } },
];

const BUILTIN_CONTEXT_WINDOWS: Array<{ pattern: RegExp; tokens: number }> = [
  { pattern: /claude-(?:opus|sonnet|haiku)/i, tokens: 200_000 },
  { pattern: /gemini-2\.5|gemini-3/i, tokens: 1_000_000 },
];

export function inferContextWindow(model: string): number | undefined {
  return BUILTIN_CONTEXT_WINDOWS.find((entry) => entry.pattern.test(model))?.tokens;
}

export class SessionMeter {
  private readonly startMs = Date.now();
  private turn = 0;
  private readonly context = new ContextMeter();
  private contextTokens = 0;
  private contextWindow?: number;
  private totalInput = 0;
  private totalCachedInput = 0;
  private totalCacheWrite = 0;
  private totalOutput = 0;
  private totalCostUsd = 0;
  private transcriptEdits = 0;
  private transcriptBytes?: number;

  constructor(contextWindow?: number) {
    this.contextWindow = contextWindow;
  }

  setContextWindowIfUnset(contextWindow?: number): void {
    if (!this.contextWindow && contextWindow && contextWindow > 0) {
      this.contextWindow = contextWindow;
    }
  }

  recordTurn(
    usage: UsageMetrics,
    model: string,
    transcriptEdits: number,
    contextWindow: number | null | undefined = this.contextWindow,
    extra?: {
      transcriptBytes?: number;
      /** @deprecated Pass a structured projection to estimate unmeasured messages. */
      turnDeltaBytes?: number;
      projection?: TurnProjection;
      cost?: ModelCostSpec;
    },
  ): MeterSnapshot {
    this.contextWindow = contextWindow ?? undefined;
    this.turn += 1;
    const measured = this.context.measure(usage, model, extra?.projection);
    if (measured > 0 || extra?.projection || transcriptEdits !== this.transcriptEdits) this.contextTokens = measured;
    this.transcriptBytes = extra?.transcriptBytes;
    this.totalInput += usage.inputTokens;
    this.totalCachedInput += usage.cachedInputTokens;
    this.totalCacheWrite += usage.cacheWriteTokens;
    this.totalOutput += usage.outputTokens;
    this.totalCostUsd += estimateCostUsd(usage, model, extra?.cost);
    this.transcriptEdits = transcriptEdits;
    return this.snapshot();
  }

  snapshot(): MeterSnapshot {
    const denom = this.totalInput + this.totalCachedInput + this.totalCacheWrite;
    return {
      turn: this.turn,
      contextTokens: this.contextTokens,
      contextWindow: this.contextWindow,
      totalInputTokens: this.totalInput,
      totalCachedInputTokens: this.totalCachedInput,
      totalCacheWriteTokens: this.totalCacheWrite,
      totalOutputTokens: this.totalOutput,
      cacheHitRate: denom > 0 ? this.totalCachedInput / denom : 0,
      costUsd: Number(this.totalCostUsd.toFixed(6)),
      elapsedSeconds: Number(((Date.now() - this.startMs) / 1000).toFixed(1)),
      transcriptEdits: this.transcriptEdits,
      ...(this.transcriptBytes !== undefined ? { transcriptBytes: this.transcriptBytes } : {}),
      estimatedContextTokens: this.contextTokens,
    };
  }

  buildContextHint(options?: MeterStatusLineOptions): string | undefined {
    const s = this.snapshot();
    const ratioThreshold = options?.softContextRatio ?? DEFAULT_SOFT_CONTEXT_RATIO;
    const bytesThreshold = options?.softTranscriptBytes ?? DEFAULT_SOFT_TRANSCRIPT_BYTES;
    const ratio = s.contextWindow && s.contextWindow > 0 ? s.contextTokens / s.contextWindow : 0;
    const ratioExceeded = ratioThreshold > 0 && s.contextWindow !== undefined && s.contextWindow > 0 && ratio >= ratioThreshold;
    const bytesExceeded = bytesThreshold > 0 && s.transcriptBytes !== undefined && s.transcriptBytes >= bytesThreshold;
    if (!ratioExceeded && !bytesExceeded) return undefined;

    const reasons: string[] = [];
    if (bytesExceeded && s.transcriptBytes !== undefined) {
      reasons.push(`transcript is ${fmtBytes(s.transcriptBytes)} (cold-replay risk near 4 MiB gateway limits)`);
    }
    if (ratioExceeded && s.contextWindow) {
      reasons.push(`estimated context ${fmtK(s.contextTokens)}/${fmtK(s.contextWindow)} (${Math.round(ratio * 100)}%)`);
    }
    const target = options?.transcriptPath ? ` (${options.transcriptPath})` : "";
    return `[context-hint] ${reasons.join("; ")}. At a phase boundary, batch-fold spent tool outputs/logs in transcript.json${target} to reduce overhead and avoid cold-replay failures while preserving prompt cache (keep tool_call/output pairs intact).`;
  }

  formatStatusLine(options?: MeterStatusLineOptions): string {
    const s = this.snapshot();
    const totalPrompt = s.totalInputTokens + s.totalCachedInputTokens + s.totalCacheWriteTokens;
    const ctx = s.contextWindow ? `${fmtK(s.contextTokens)}/${fmtK(s.contextWindow)}` : fmtK(s.contextTokens);
    const cachePct = `${Math.round(s.cacheHitRate * 100)}%`;
    const cacheDetail = s.totalCacheWriteTokens > 0
      ? `cached ${cachePct}, cacheWrite ${fmtK(s.totalCacheWriteTokens)}`
      : `cached ${cachePct}`;
    const cost = s.costUsd > 0 ? ` | cost $${s.costUsd.toFixed(4)}` : "";
    const transcript = s.transcriptBytes !== undefined ? ` | transcript ${fmtBytes(s.transcriptBytes)}` : "";
    const edits = s.transcriptEdits > 0 ? ` | ctx_edits ${s.transcriptEdits}` : "";
    const base = `[meter] turn ${s.turn} | ctx ${ctx}${transcript} | in ${fmtK(totalPrompt)} (${cacheDetail}) | out ${fmtK(s.totalOutputTokens)}${cost} | ${s.elapsedSeconds}s${edits}`;
    const hint = this.buildContextHint(options);
    return hint ? `${base}\n${hint}` : base;
  }
}

export function createMeterXRayModule(options?: MeterXRayOptions): OnlyLoopsModule & { meter: SessionMeter; readEditHistory: () => ContextEditRecord[] } {
  const meter = new SessionMeter(options?.contextWindow);
  const editLogPath = options?.sessionDir
    ? path.join(options.sessionDir, "log", "context-edits.jsonl")
    : undefined;
  const meterLogPath = options?.sessionDir
    ? path.join(options.sessionDir, "log", "meter.jsonl")
    : undefined;
  if (editLogPath) fs.mkdirSync(path.dirname(editLogPath), { recursive: true });
  let overflowRecoveriesThisTurn = 0;
  let lastRecoveryTurn = -1;

  const readEditHistory = (): ContextEditRecord[] => {
    if (!editLogPath || !fs.existsSync(editLogPath)) return [];
    const out: ContextEditRecord[] = [];
    for (const line of fs.readFileSync(editLogPath, "utf-8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line) as ContextEditRecord); } catch { /* ignore */ }
    }
    return out;
  };

  return {
    name: "meter-xray",
    meter,
    readEditHistory,
    onTranscriptEdit(record) {
      if (editLogPath) {
        fs.appendFileSync(editLogPath, JSON.stringify(record) + "\n", "utf-8");
      }
    },
    onModelError(error, target, ctx) {
      if (options?.overflowRecovery === false) return;
      if (!isContextOverflowError(error)) return;
      if (ctx.turn !== lastRecoveryTurn) {
        lastRecoveryTurn = ctx.turn;
        overflowRecoveriesThisTurn = 0;
      }
      if (overflowRecoveriesThisTurn >= 2) return;
      const modelSpecWindow = target.provider.models.find((m) => m.id === target.model)?.contextWindow;
      const window = options?.contextWindow ?? modelSpecWindow ?? inferContextWindow(target.model);
      const baseRatio = options?.overflowRetainRatio ?? DEFAULT_OVERFLOW_RETAIN_RATIO;
      const effectiveRatio = overflowRecoveriesThisTurn === 0 ? baseRatio : Math.min(baseRatio, 0.55);
      const res = trimTranscriptForOverflowRecovery({
        transcriptPath: ctx.transcriptPath,
        sessionDir: ctx.sessionDir,
        turn: ctx.turn,
        error,
        contextWindow: window,
        retainRatio: effectiveRatio,
      });
      if (!res.trimmed) return;
      overflowRecoveriesThisTurn += 1;
      return {
        retry: true,
        sameProvider: true,
        reason: `overflow recovery trimmed ${res.droppedItems} oldest items (${fmtBytes(res.bytesBefore)} -> ${fmtBytes(res.bytesAfter)})`,
      };
    },
    afterTurn({ response, target, transcriptEdits, projection }, ctx, emit) {
      overflowRecoveriesThisTurn = 0;
      // Keep the cold-replay byte budget independent of model context usage.
      const transcriptBytes = projection
        ? Buffer.byteLength(JSON.stringify({ items: projection.items }, null, 2)) + 1
        : fs.statSync(ctx.transcriptPath, { throwIfNoEntry: false })?.size;
      const matchedModel = target.provider.models.find((m) => m.id === target.model);
      const modelSpecWindow = matchedModel?.contextWindow;
      const window = options?.contextWindow ?? modelSpecWindow ?? inferContextWindow(target.model);
      const snap = meter.recordTurn(response.usage, target.model, transcriptEdits, window ?? null, {
        transcriptBytes,
        projection,
        cost: matchedModel?.cost,
      });
      const statusOpts: MeterStatusLineOptions = {
        transcriptPath: ctx.transcriptPath,
        softContextRatio: options?.softContextRatio,
        softTranscriptBytes: options?.softTranscriptBytes,
      };
      const contextHint = meter.buildContextHint(statusOpts);
      const line = meter.formatStatusLine(statusOpts);
      if (meterLogPath) {
        fs.appendFileSync(
          meterLogPath,
          JSON.stringify({
            timestamp: new Date().toISOString(),
            sessionId: ctx.sessionId,
            model: target.model,
            providerId: target.provider.id,
            toolCalls: response.toolCalls.length,
            usage: response.usage,
            ...snap,
            line,
          }) + "\n",
          "utf-8",
        );
      }
      emit({
        type: "module_event",
        sessionId: ctx.sessionId,
        module: "meter-xray",
        name: "meter",
        payload: { ...snap, ...(contextHint ? { contextHint } : {}), line },
      });
      return { statusNote: line };
    },
  };
}

export function estimateCostUsd(usage: UsageMetrics, model: string, costOverride?: ModelCostSpec): number {
  const pricing = costOverride
    ? {
        input: costOverride.input,
        cachedInput: costOverride.cacheRead ?? costOverride.input * 0.1,
        cacheWrite: costOverride.cacheWrite ?? costOverride.input,
        output: costOverride.output,
      }
    : BUILTIN_PRICING.find((p) => p.pattern.test(model))?.pricing ?? {
        input: 2.0, cachedInput: 0.2, cacheWrite: 2.0, output: 8.0,
      };
  return (
    (Math.max(0, usage.inputTokens) * pricing.input +
      usage.cachedInputTokens * pricing.cachedInput +
      usage.cacheWriteTokens * pricing.cacheWrite +
      usage.outputTokens * pricing.output) /
    1_000_000
  );
}

export function formatXRayReport(options: {
  sessionId: string;
  edits: ContextEditRecord[];
  treeText: string;
  transcriptBytes: number;
  transcriptItemCount: number;
}): string {
  const totalSaved = options.edits.reduce((s, e) => s + e.bytesSaved, 0);
  const lines = [
    `=== OnlyLoops Context X-Ray: ${options.sessionId} ===`,
    `Current transcript: ${options.transcriptItemCount} items (${options.transcriptBytes} bytes)`,
    `Self-edits recorded: ${options.edits.length} (net saved: ${totalSaved} bytes)`,
    "",
  ];
  if (options.edits.length === 0) {
    lines.push("No model-initiated transcript.json edits recorded yet.");
  } else {
    lines.push("Context Edit Timeline:");
    for (const e of options.edits) {
      const removed = e.removedCallIds.length > 0 ? ` removed=[${e.removedCallIds.join(",")}]` : "";
      lines.push(`  - turn ${e.turn} (${e.when}): ${e.summary}${removed}`);
    }
  }
  lines.push("", "Session Tree:", options.treeText || "(empty)");
  return lines.join("\n");
}

function fmtK(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}
