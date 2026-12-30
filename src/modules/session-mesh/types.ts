import type { OnlyLoopsKernel, RunResult } from "../../core/kernel.js";
import type { SandboxMode } from "../sandbox-guard/sandbox.js";

export interface SessionSpec {
  cwd: string;
  name?: string;
  model?: string;
  providerId?: string;
  sandboxMode?: SandboxMode;
  parentSessionId?: string;
}

export interface SessionRegistration extends Pick<SessionSpec, "name" | "cwd" | "sandboxMode"> {
  sessionId: string;
  sessionDir: string;
  kernel: Pick<OnlyLoopsKernel, "run" | "abort"> & Partial<Pick<OnlyLoopsKernel, "steer" | "subscribe" | "close">>;
  onRegistered?: () => void;
  /** When true, the caller drives turns on `kernel.run()` directly; the mesh will not start wake turns. */
  external?: boolean;
  onWake?: (item: WakeItem) => void;
  parentId?: string;
  reportBack?: boolean;
}

export interface SessionRegistrationOptions {
  replaceExternal?: boolean;
}

export interface SessionSummary extends Omit<SessionRegistration, "kernel" | "onRegistered" | "onWake"> {
  status: "idle" | "working" | "done" | "error" | "exited";
  createdAt: string;
  updatedAt: string;
  turns: number;
  lastError?: string;
}

export interface WakeItem {
  sourceSessionId: string;
  sourceName?: string;
  kind: "peer_reply" | "consult_reply" | "child_report" | "child_question";
  text: string;
  createdAt: string;
}

export interface SessionMeshOptions {
  createSession?: (spec: SessionSpec) => SessionRegistration;
  dispatchTurn?: (sessionId: string, prompt: string, meta: { kind: "wake"; items: readonly WakeItem[] }) => Promise<RunResult>;
  onSessionExit?: (sessionId: string) => void;
  maxQueueSize?: number;
  maxWakeBufferSize?: number;
  onError?: (error: unknown, context: { sessionId: string; kind: "wake" | "consult" | "spawn" }) => void;
  consultsPerHour?: number;
  spawnsPerHour?: number;
}

export interface AskSessionInput {
  fromSessionId: string;
  to: string;
  question: string;
  urgent?: boolean;
  waitMs?: number;
}

export type AskSessionResult = { consultId: string; targetSessionId: string } & (
  { status: "queued" | "steered" | "timeout" } | { status: "answered"; answer: string }
);

export interface SteerSessionInput {
  fromSessionId?: string;
  to: string;
  message: string;
}

export interface SteerSessionResult {
  targetSessionId: string;
  steered: boolean;
  active: boolean;
}

export interface StopSessionInput {
  fromSessionId?: string;
  to: string;
}

export interface StopSessionResult {
  targetSessionId: string;
  status: "exited";
  aborted: boolean;
  droppedQueued: number;
}

export interface WaitSessionInput {
  viewerSessionId?: string;
  to: string;
  waitMs?: number;
  signal?: AbortSignal;
}

export interface WaitSessionResult {
  session: SessionSummary;
  status: "settled" | "timeout";
  active: boolean;
  turns: SessionTurn[];
  lastError?: string;
}

export interface SpawnSessionInput extends Partial<SessionSpec> {
  parentSessionId: string;
  prompt: string;
  reportBack?: boolean;
}

export interface SessionTurn { prompt: string; answer: string }
