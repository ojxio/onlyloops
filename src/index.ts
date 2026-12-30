// Closed-to-change microkernel exports
export { OnlyLoopsKernel, runBashProcess, type OnlyLoopsKernelOptions, type RunResult } from "./core/kernel.js";
export { buildSystemPrompt, buildBashToolSpecs } from "./core/prompt.js";
export { TranscriptStore, parseAndValidateTranscript, type TranscriptAdoptionResult } from "./core/transcript.js";
export type {
  ProviderApi,
  ModelCostSpec,
  ModelCompatSpec,
  ModelSpec,
  ProviderConfig,
  ToolSpec,
  BashToolCall,
  MessageContentPart,
  UserPromptInput,
  ReasoningTranscriptItem,
  TranscriptItem,
  TurnProjection,
  UsageMetrics,
  ModelTurnRequest,
  ModelTurnResponse,
  ModelTransport,
  RouteTarget,
  ContextEditRecord,
  BashRunRequest,
  BashRunResult,
  KernelContext,
  KernelEvent,
  BeforeBashDecision,
  OnlyLoopsModule,
  ReasoningEffort,
} from "./core/types.js";

// Standard HTTP/SSE transport
export { HttpModelTransport, ProviderRequestError, ProviderOAuthManager, type HttpModelTransportOptions } from "./providers/http-transport.js";
export { buildGeminiRequestBody, parseGeminiResponseObject } from "./providers/gemini.js";
export { type ProviderOAuthManagerOptions, type StoredOAuthToken } from "./providers/oauth-refresh.js";

// Pluggable modules (all attach via OnlyLoopsModule without editing src/core)
export * from "./modules/discovery-router/index.js";

export {
  createSandboxGuardModule,
  detectSandboxCapabilities,
  buildSandboxSpawn,
  filterShellEnv,
  maskSecrets,
  evaluateStaticGuard,
  type SandboxMode,
  type SandboxGuardOptions,
  type ShellEnvPolicy,
  type GuardDecision,
  type CommandGuardian,
} from "./modules/sandbox-guard/index.js";

export {
  createTreeSessionModule,
  findSessionToResume,
  listSavedSessions,
  SessionTree,
  type SavedSessionInfo,
  type SessionEntryType,
  type SessionTreeEntry,
} from "./modules/tree-session/index.js";

export {
  createMeterXRayModule,
  SessionMeter,
  estimateCostUsd,
  formatXRayReport,
  isContextOverflowError,
  parseOverflowByteLimit,
  trimTranscriptForOverflowRecovery,
  DEFAULT_SOFT_CONTEXT_RATIO,
  DEFAULT_SOFT_TRANSCRIPT_BYTES,
  DEFAULT_OVERFLOW_RETAIN_RATIO,
  type MeterSnapshot,
  type MeterStatusLineOptions,
  type MeterXRayOptions,
  type OverflowRecoveryResult,
} from "./modules/meter-xray/index.js";

export { AcpServer, type AcpServerOptions, type AcpSessionFactory } from "./modules/protocol-acp/index.js";

export {
  OnlyLoopsDaemon,
  createLocalMeshHost,
  type OnlyLoopsDaemonOptions,
  type ManagedSessionSummary,
  type ManagedSessionStatus,
  type DaemonSessionFactory,
  type ExternalSessionRegistration,
  type LocalMeshHost,
  type LocalMeshHostOptions,
  type PreparedExternalSession,
} from "./modules/protocol-daemon/index.js";

export * from "./modules/protocol-im/index.js";

export * from "./modules/session-mesh/index.js";
export * from "./modules/peer-exchange/index.js";
export * from "./modules/mcp-bridge/index.js";
export * from "./modules/user-instructions/index.js";
export * from "./modules/multimodal/index.js";
export * from "./modules/skills/index.js";
export * from "./modules/extensions/index.js";
export * from "./modules/workspace/index.js";
export * from "./modules/memory-search/index.js";
export * from "./runtime.js";

export {
  isValidJobId,
  resolveJobsDir,
  resolveJobCursorPath,
  isPidAlive,
  createDetachedJobsModule,
  readDetachedJob,
  listDetachedJobs,
  pollDetachedJob,
  killDetachedJob,
  type DetachedJobRecord,
  type DetachedJobView,
  type PollDetachedJobOptions,
  type PollDetachedJobResult,
  type KillDetachedJobResult,
} from "./modules/detached-jobs/index.js";
