import type { OnlyLoopsKernel, RunResult } from "../../core/kernel.js";
import type { SandboxMode } from "../sandbox-guard/sandbox.js";

export interface SessionSpec {
  cwd: string;
  name?: string;
  model?: string;
  providerId?: string;
  sandboxMode?: SandboxMode;
}

export interface SessionRegistration extends Pick<SessionSpec, "name" | "cwd" | "sandboxMode"> {
  sessionId: string;
  sessionDir: string;
  kernel: Pick<OnlyLoopsKernel, "run" | "abort"> & Partial<Pick<OnlyLoopsKernel, "steer" | "subscribe">>;
  onRegistered?: () => void;
  parentId?: string;
  reportBack?: boolean;
}

export interface SessionSummary extends Omit<SessionRegistration, "kernel" | "onRegistered"> {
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

export interface SpawnSessionInput extends Partial<SessionSpec> {
  parentSessionId: string;
  prompt: string;
  reportBack?: boolean;
}

export interface SessionTurn { prompt: string; answer: string }
