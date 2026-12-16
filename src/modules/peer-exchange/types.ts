export interface PeerEntry {
  name: string;
  kind: "bot" | "agent" | "person";
  chatId: string;
  mentionId?: string;
  matchSenderIds: string[];
  mention?: boolean;
  knows?: string;
  channel?: "bot" | "personal" | "auto";
  askPolicy?: "auto" | "confirm";
}
export interface PeerInboundMessage {
  chatType?: "p2p" | "group";
  messageId: string;
  chatId: string;
  threadId?: string;
  rootId?: string;
  replyTo?: string;
  senderId: string;
  messageType?: string;
  senderType?: "user" | "app" | "bot";
  text: string;
  isProgress?: boolean;
  isCard?: boolean;
  isFinalCard?: boolean;
  createdAtMs: number;
}
export interface PeerReplySource {
  subscribe(onMessage: (msg: PeerInboundMessage) => void): () => void;
  fetchHistory?(chatId: string, opts: { threadId?: string; rootId?: string; sinceMs?: number }): Promise<PeerInboundMessage[]>;
  readMessage?(messageId: string): Promise<PeerInboundMessage | undefined>;
}
export interface PeerContext {
  sessionId: string;
  chatId?: string;
  ownerActorId?: string;
  confirmChatId?: string;
  confirmThreadId?: string;
  confirmReplyToMessageId?: string;
  signal?: AbortSignal;
}
export interface PeerSendRequest {
  chatId: string;
  text: string;
  mentions?: { id: string; name?: string }[];
  replyTo?: string;
  replyInThread?: boolean;
}
export interface PeerReceipt { messageId?: string; rootId?: string; threadId?: string }
export interface PeerOutboundTransport {
  sendAsBot?(req: PeerSendRequest): Promise<PeerReceipt>;
  isBotInChat?(chatId: string): Promise<boolean>;
  sendAsPersonal?(req: PeerSendRequest & PeerContext & { requireConfirmation: boolean }): Promise<PeerReceipt>;
  confirmBot?(req: PeerSendRequest & PeerContext): Promise<boolean>;
}
export interface WatchOptions { waitFor?: "all" | "any"; waitMs?: number; signal?: AbortSignal }
export interface PeerTargets extends PeerContext { peers?: string | string[]; exchangeId?: string }
export interface PeerReply {
  messageId: string;
  source: "target_peer" | "other_peer" | "participant" | "owner";
  peer?: string;
  text: string;
}
export interface PeerExchangeOptions {
  /** Optional peer metadata / routing overrides. Not an allowlist: any participant in the active chat can be addressed. */
  peers?: PeerEntry[];
  /** Default chat ID used when a session context does not specify `chatId`. */
  defaultChatId?: string;
  /** Optional dynamic lookup for peers in a chat (e.g. live group members). */
  resolvePeers?(chatId: string): PeerEntry[] | Promise<PeerEntry[]>;
  transport: PeerOutboundTransport;
  replySource: PeerReplySource;
  knownSecrets?: string[];
  maxExchanges?: number;
  maxReplies?: number;
  maxSeenIds?: number;
  maxOutboundIds?: number;
  botMembershipTtlMs?: number;
  maxThreadMessagesPerHour?: number;
  maxAsksPerSession?: number;
  settleDebounceMs?: number;
  maxReplyBytes?: number;
  maxWakeBytes?: number;
  onPeerWake?(sessionId: string, item: { kind: "peer_reply"; sourceSessionId: string; text: string }): void;
  onError?(error: unknown): void;
}
