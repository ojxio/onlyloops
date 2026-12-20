export type ProviderApi = "openai-responses" | "openai-chat" | "anthropic-messages" | "google-gemini";
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface ModelCostSpec { input: number; output: number; cacheRead?: number; cacheWrite?: number; }
export interface ModelCompatSpec { forceAdaptiveThinking?: boolean; supportsTemperature?: boolean; allowEmptySignature?: boolean; }
export interface ModelSpec {
  id: string; name?: string; api?: ProviderApi; baseUrl?: string; reasoning?: boolean; input?: Array<"text" | "image">;
  contextWindow?: number; maxOutputTokens?: number; cost?: ModelCostSpec; headers?: Record<string, string>;
  headerConfigs?: Record<string, string>; forceAdaptiveThinking?: boolean; compat?: ModelCompatSpec;
  thinkingLevelMap?: Partial<Record<ReasoningEffort | "max", string | null>>;
}
export interface ProviderConfig {
  id: string; name: string; source: "onlyloops" | "env" | "custom";
  api: ProviderApi; baseUrl: string; apiKey?: string; apiKeyConfig?: string; authHeader?: boolean; authProviderId?: string; authEnv?: Record<string, string>;
  authMode: "api_key" | "oauth" | "none";
  oauth?: { refreshToken?: string; tokenUrl?: string; clientId?: string; expiresAtMs?: number; tokenEncoding?: "form" | "json"; enterpriseDomain?: string; accountId?: string; codexLoginFile?: string };
  models: ModelSpec[]; defaultModel?: string; headers?: Record<string, string>; headerConfigs?: Record<string, string>; priority: number;
}

export interface ToolSpec {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface BashToolCall {
  id: string;
  name: "bash";
  arguments: { command: string; description?: string; timeout_s?: number; yield_s?: number };
  rawArguments?: string;
}

export interface ReasoningTranscriptItem {
  type: "reasoning";
  summary?: Array<{ type: string; text: string }> | string;
  encrypted_content?: string;
  content?: unknown;
}

export type ImageDetail = "auto" | "low" | "high"; export type ImageUrlValue = string | { url: string; detail?: ImageDetail }; export type TranscriptContentPart = { type: string; text?: string; image_url?: ImageUrlValue; detail?: ImageDetail };
export type MessageContentPart =
  | { type: "input_text" | "text"; text: string }
  | { type: "input_image"; image_url: string; detail?: ImageDetail };
export type UserPromptInput = string | MessageContentPart[];

export type TranscriptItem =
  | { type: "message"; role: "user" | "assistant" | "developer"; content: string | TranscriptContentPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string }
  | ReasoningTranscriptItem;

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T;
export interface TurnProjection {
  readonly generation?: object;
  readonly items: Immutable<TranscriptItem[]>;
  /** Exclusive end of the model response, absent if a tool replaced its prefix. */
  readonly responseEnd?: number;
  readonly systemPrompt: string;
  readonly tools: Immutable<ToolSpec[]>;
}

export interface UsageMetrics {
  totalTokens?: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export interface ModelTurnRequest {
  systemPrompt: string;
  items: TranscriptItem[];
  tools: ToolSpec[];
  model: string;
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
  promptCacheKey?: string;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
}

export interface ModelTurnResponse {
  text: string;
  reasoning?: string;
  reasoningItems?: ReasoningTranscriptItem[];
  toolCalls: BashToolCall[];
  usage: UsageMetrics;
  stopReason: "stop" | "tool_calls" | "max_tokens" | "cancelled";
  providerId: string;
  model: string;
}

export interface ModelTransport {
  complete(provider: ProviderConfig, request: ModelTurnRequest): Promise<ModelTurnResponse>;
}

export interface RouteTarget {
  provider: ProviderConfig;
  model: string;
  reasoningEffort?: ReasoningEffort;
}

export interface ContextEditRecord {
  turn: number;
  timestamp: string;
  when: "before_call" | "after_tool" | "between_turns";
  itemsBefore: number;
  itemsAfter: number;
  bytesBefore: number;
  bytesAfter: number;
  bytesSaved: number;
  removedCallIds: string[];
  summary: string;
}

export interface BashRunRequest {
  callId: string;
  command: string;
  description?: string;
  cwd: string;
  sessionDir: string;
  timeoutSeconds: number;
  maxOutputChars: number;
  env: NodeJS.ProcessEnv;
  /** Exact host commands run after all beforeBash checks and still pass through afterBash. */
  runBuiltin?: (request: BashRunRequest) => Promise<BashRunResult>;
  spawnOverride?: { command: string; args: string[]; backend: string };
  signal?: AbortSignal;
  detachSignal?: AbortSignal;
  yieldSeconds?: number;
  foregroundMs?: number;
  trackAutoJob?: (finished: Promise<void>) => boolean;
  onJobExit?: (id: string, code: number | null, signal: string | null, timedOut: boolean, aborted: boolean) => void;
  onChunk?: (chunk: string) => void;
}

export interface BashRunResult {
  output: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean; detached?: boolean; jobId?: string; pid?: number; pgid?: number;
  truncated: boolean; fullOutputPath?: string; jobStatusPath?: string; outputOffset?: number;
  durationMs: number;
  backend: string;
}

export interface KernelContext {
  sessionId: string;
  sessionDir: string;
  transcriptPath: string;
  cwd: string;
  turn: number;
  requestedModel?: string;
  requestedProviderId?: string;
}

export type KernelEvent =
  | { type: "session_start"; sessionId: string; sessionDir: string; cwd: string }
  | { type: "turn_start"; sessionId: string; turn: number; providerId: string; model: string }
  | { type: "text_delta"; sessionId: string; turn: number; delta: string }
  | { type: "reasoning_delta"; sessionId: string; turn: number; delta: string }
  | { type: "tool_start"; sessionId: string; turn: number; callId: string; command: string; description?: string }
  | { type: "tool_delta"; sessionId: string; turn: number; callId: string; chunk: string }
  | { type: "tool_end"; sessionId: string; turn: number; callId: string; result: BashRunResult; blocked?: boolean; reason?: string }
  | { type: "transcript_edit"; sessionId: string; record: ContextEditRecord }
  | { type: "transcript_rollback"; sessionId: string; turn: number; reason: string }
  | { type: "turn_end"; sessionId: string; turn: number; stopReason: string; text: string; usage: UsageMetrics; providerId: string; model: string }
  | { type: "module_event"; sessionId: string; module: string; name: string; payload: Record<string, unknown> }
  | { type: "error"; sessionId: string; message: string };

export interface BeforeBashDecision {
  allow?: boolean;
  reason?: string;
  request?: Partial<BashRunRequest>;
}

/** Host capabilities attach to the kernel through these lifecycle hooks. */
export interface OnlyLoopsModule {
  readonly name: string;
  promptFragment?: (ctx: KernelContext) => string | undefined;
  onSessionClose?: () => Promise<void> | void;
  onSessionStart?: (ctx: KernelContext, emit: (ev: KernelEvent) => void) => Promise<void> | void;
  onUserMessage?: (text: string, ctx: KernelContext) => Promise<void> | void;
  resolveTarget?: (
    ctx: KernelContext & { promptPreview: string; failedProviderIds: Set<string> },
  ) => Promise<RouteTarget | undefined> | RouteTarget | undefined;
  onModelError?: (
    error: unknown,
    target: RouteTarget,
    ctx: KernelContext,
  ) => Promise<{ retry: boolean; sameProvider?: boolean; reason?: string } | void> | { retry: boolean; sameProvider?: boolean; reason?: string } | void;
  beforeBash?: (req: BashRunRequest, ctx: KernelContext) => Promise<BeforeBashDecision | void> | BeforeBashDecision | void;
  afterBash?: (
    req: BashRunRequest,
    res: BashRunResult,
    ctx: KernelContext,
  ) => Promise<BashRunResult | void> | BashRunResult | void;
  afterTurn?: (
    turnResult: { response: ModelTurnResponse; target: RouteTarget; transcriptEdits: number; projection?: TurnProjection },
    ctx: KernelContext,
    emit: (ev: KernelEvent) => void,
  ) => Promise<{ statusNote?: string } | void> | { statusNote?: string } | void;
  onTranscriptEdit?: (record: ContextEditRecord, ctx: KernelContext) => Promise<void> | void;
  onEvent?: (event: KernelEvent) => Promise<void> | void;
}
