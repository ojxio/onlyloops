import type { RunResult } from "../../core/kernel.js";
import type { KernelEvent, ReasoningEffort, UserPromptInput } from "../../core/types.js";

export interface FeishuSessionHost {
  run(input: UserPromptInput): Promise<Pick<RunResult, "text" | "stopReason">>;
  subscribe(listener: (event: KernelEvent) => void): () => void;
  abort(): void;
  steer?(input: UserPromptInput): void;
  setRequestedModel?(model: string): void;
  setReasoningEffort?(effort: ReasoningEffort | undefined): void;
}

export type TurnMessage = {
  input: UserPromptInput;
  displayTitle: string;
  textSummary: string;
  messageId?: string;
  threadId?: string;
  reactionMessageId?: string;
  senderId?: string;
};
/** A null entry marks a fully delivered message. Partial entries track successful keys. */
export type ImageDeliveries = Map<string, Set<string> | null>;

export interface Conversation {
  id: string;
  chatId: string;
  chatType?: "group" | "p2p";
  threadId?: string;
  anchor?: string;
  host: FeishuSessionHost;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  stale?: boolean;
  offered: Set<string>;
  deliveredMessageIds: Set<string>;
  imageDeliveries: ImageDeliveries;
  queue: (TurnMessage & { resolve(): void; reject(error: unknown): void })[];
  busy: boolean;
  active?: {
    threadId?: string;
    senderId?: string;
    stop: boolean;
    executing: boolean;
    phase: "inference" | "tool";
    activeTools: Set<string>;
    unkeyedTools: number;
    refresh?: () => void;
  };
}
