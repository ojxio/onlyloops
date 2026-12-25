import { normalizeModelList } from "./models.js";
import { setSessionTitle, type SessionTitles } from "./title.js";
import { version } from "../../version.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { OnlyLoopsKernel } from "../../core/kernel.js";
import type { KernelEvent, UserPromptInput } from "../../core/types.js";
import { normalizeAcpMcpServers, type McpServerConfig } from "../mcp-bridge/index.js";
import { forkSessionStorage, SessionForkError } from "./fork.js";
import { extractPromptInput, toAcpContentBlocks } from "./content.js";

export const ACP_REASONING_EFFORTS = ["low", "medium", "high"] as const;
export type AcpReasoningEffort = (typeof ACP_REASONING_EFFORTS)[number];

export interface AcpModelInfo {
  modelId: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOptionValue {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: "select";
  currentValue: string;
  options: AcpConfigOptionValue[];
}

export interface AcpSessionModelsState {
  currentModelId: string;
  availableModels: AcpModelInfo[];
}

export type AcpCreatedSession =
  | OnlyLoopsKernel
  | {
      kernel: OnlyLoopsKernel;
      titles?: SessionTitles;
      availableModels?: Array<string | AcpModelInfo>;
    };

export interface AcpSessionFactory {
  /** Opt into session/set_title. Also supply titles on each live session. */
  openStoredTitles?(dir: string, id: string): SessionTitles;
  createSession(params: {
    sessionId: string;
    cwd: string;
    sessionDir: string;
    mcpServers?: McpServerConfig[];
    appendSystemPrompt?: string;
  }): AcpCreatedSession | Promise<AcpCreatedSession>;
}

export interface AcpServerOptions {
  sessionsRoot: string;
  factory: AcpSessionFactory;
  input?: Readable;
  output?: Writable;
  version?: string;
  availableModels?: () => Array<string | AcpModelInfo>;
  onClose?: () => void | Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface PersistedSessionConfig {
  model?: string | null;
  reasoningEffort?: AcpReasoningEffort | null;
}

interface SessionMetaFile {
  sessionId?: string;
  cwd?: string;
  createdAt?: string;
  forkedFrom?: string;
  appendSystemPrompt?: string;
  sessionConfig?: PersistedSessionConfig;
}

interface SessionRecord {
  titles?: SessionTitles;
  kernel: OnlyLoopsKernel;
  cwd: string;
  sessionDir: string;
  availableModels?: AcpModelInfo[];
  lastResolvedModel?: string;
  appendSystemPrompt?: string;
}

/**
 * ACP v1 JSON-RPC 2.0 server over NDJSON stdio (or custom streams).
 * Supports initialize, session/new, session/load, session/prompt, session/steer,
 * session/cancel, session/set_model, and session/set_config_option
 * so editors & workbenches (Zed, JetBrains, Orca, BotMux) can drive OnlyLoops directly.
 */
export class AcpServer {
  private readonly sessionsRoot: string;
  private readonly factory: AcpSessionFactory;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly version: string;
  private readonly availableModelsProvider?: () => Array<string | AcpModelInfo>;
  private readonly onClose?: () => void | Promise<void>;
  private readonly sessions = new Map<string, SessionRecord>();
  private closing?: Promise<void>;
  private readonly activePrompts = new Set<string>();
  private readonly pendingSteers = new Map<string, UserPromptInput[]>();

  constructor(options: AcpServerOptions) {
    this.sessionsRoot = path.resolve(options.sessionsRoot);
    this.factory = options.factory;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.version = options.version ?? version;
    this.availableModelsProvider = options.availableModels;
    this.onClose = options.onClose;
    fs.mkdirSync(this.sessionsRoot, { recursive: true });
  }

  start(): () => void {
    const rl = readline.createInterface({ input: this.input, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void this.handleLine(trimmed);
    });
    rl.once("close", () => { void this.close(); });
    return () => rl.close();
  }

  close(): Promise<void> {
    return this.closing ??= Promise.allSettled([
      ...Array.from(this.sessions.values(), rec => rec.kernel.close()),
      this.onClose?.(),
    ]).then(() => undefined);
  }

  async handleMessage(msg: JsonRpcRequest): Promise<void> {
    if (this.closing) return;
    const id = msg.id;
    const method = msg.method;
    const params = msg.params ?? {};

    if (!method || typeof method !== "string") {
      if (id !== undefined) this.sendError(id, -32600, "Invalid Request: missing method");
      return;
    }

    try {
      if (method === "initialize") {
        this.sendResult(id, {
          protocolVersion: 1,
          agentInfo: { name: "onlyloops", version: this.version },
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { fork: {}, ...(this.factory.openStoredTitles ? { title: {} } : {}) },
            mcpCapabilities: { http: true, sse: false },
            promptCapabilities: { image: true, audio: false, embeddedContext: true },
            _meta: { steer: true, setModel: true, setConfigOption: true, thoughtChunk: true, fork: true, appendSystemPrompt: true },
          },
        });
        return;
      }

      if (method === "session/new") {
        const cwd = requireAbsoluteDir(params.cwd);
        const meta = (params._meta as Record<string, unknown> | undefined) ?? {};
        const hostPrompt = extractAppendSystemPrompt(meta);
        const customId =
          typeof meta.sessionId === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(meta.sessionId)
            ? meta.sessionId
            : undefined;
        const sessionId = customId ?? `fl_${crypto.randomBytes(6).toString("hex")}`;
        const sessionDir = path.join(this.sessionsRoot, sessionId);
        fs.mkdirSync(sessionDir, { recursive: true });
        const mcpServers = normalizeAcpMcpServers(params.mcpServers);
        const created = await this.factory.createSession({
          sessionId,
          cwd,
          sessionDir,
          ...(mcpServers.length > 0 ? { mcpServers } : {}),
          ...(hostPrompt.provided ? { appendSystemPrompt: hostPrompt.value } : {}),
        });
        writeSessionMeta(sessionDir, {
          sessionId,
          cwd,
          createdAt: new Date().toISOString(),
          ...(hostPrompt.provided ? { appendSystemPrompt: hostPrompt.value } : {}),
        });
        const record = this.makeSessionRecord(created, cwd, sessionDir, hostPrompt.provided ? hostPrompt.value : undefined);
        const previous = this.sessions.get(sessionId);
        this.sessions.set(sessionId, record);
        if (previous && previous.kernel !== record.kernel) await previous.kernel.close();
        this.sendResult(id, {
          sessionId,
          models: this.buildSessionModels(record),
          configOptions: this.buildConfigOptions(record),
        });
        return;
      }

      if (method === "session/load") {
        const sessionId = requireNonEmptyString(params.sessionId, "sessionId");
        const cwd = requireAbsoluteDir(params.cwd);
        const hostPrompt = extractAppendSystemPrompt((params._meta as Record<string, unknown> | undefined) ?? {});
        const sessionDir = path.join(this.sessionsRoot, sessionId);
        const metaPath = path.join(sessionDir, "meta.json");
        if (!fs.existsSync(metaPath)) {
          this.sendError(id, -32004, `Session not found: ${sessionId}`);
          return;
        }
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as SessionMetaFile;
        if (meta.cwd && path.resolve(meta.cwd) !== path.resolve(cwd)) {
          this.sendError(id, -32602, `cwd mismatch: expected ${meta.cwd}`);
          return;
        }
        let record = this.sessions.get(sessionId);
        const promptChanged = hostPrompt.provided && record !== undefined && hostPrompt.value !== record.appendSystemPrompt;
        if (promptChanged && this.activePrompts.has(sessionId)) {
          this.sendError(id, -32009, `Cannot update appendSystemPrompt while a prompt is in progress: ${sessionId}`);
          return;
        }
        if (!record || promptChanged) {
          const mcpServers = normalizeAcpMcpServers(params.mcpServers);
          const effectiveAppend = hostPrompt.provided
            ? hostPrompt.value
            : typeof meta.appendSystemPrompt === "string"
              ? meta.appendSystemPrompt.trim()
              : undefined;
          const created = await this.factory.createSession({
            sessionId,
            cwd,
            sessionDir,
            ...(mcpServers.length > 0 ? { mcpServers } : {}),
            ...(effectiveAppend !== undefined ? { appendSystemPrompt: effectiveAppend } : {}),
          });
          const nextRecord = this.makeSessionRecord(created, cwd, sessionDir, effectiveAppend);
          if (promptChanged && this.activePrompts.has(sessionId)) {
            await nextRecord.kernel.close();
            this.sendError(id, -32009, `Cannot update appendSystemPrompt while a prompt is in progress: ${sessionId}`);
            return;
          }
          this.restorePersistedConfig(nextRecord, meta.sessionConfig);
          if (hostPrompt.provided) {
            writeSessionMeta(sessionDir, { ...meta, appendSystemPrompt: hostPrompt.value });
          }
          const previous = this.sessions.get(sessionId);
          this.sessions.set(sessionId, nextRecord);
          if (previous && previous.kernel !== nextRecord.kernel) await previous.kernel.close();
          record = nextRecord;
        }
        // Replay existing user/assistant history (including multimodal image blocks)
        for (const item of record.kernel.transcript.getItems()) {
          if (item.type === "message" && (item.role === "user" || item.role === "assistant")) {
            const sessionUpdate = item.role === "assistant" ? "agent_message_chunk" : "user_message_chunk";
            for (const block of toAcpContentBlocks(item.content)) {
              this.sendNotification("session/update", {
                sessionId,
                update: { sessionUpdate, content: block },
              });
            }
          }
        }
        this.sendResult(id, {
          sessionId,
          loaded: true,
          ...(record.titles?.getName() ? { title: record.titles.getName() } : {}),
          models: this.buildSessionModels(record),
          configOptions: this.buildConfigOptions(record),
        });
        return;
      }

      if (method === "session/fork") {
        const sourceSessionId = requireNonEmptyString(params.sessionId, "sessionId");
        if (this.activePrompts.has(sourceSessionId)) {
          this.sendError(id, -32009, `Cannot fork session while a prompt is in progress: ${sourceSessionId}`);
          return;
        }
        const meta = (params._meta as Record<string, unknown> | undefined) ?? {};
        const hostPrompt = extractAppendSystemPrompt(meta);
        const requestedSessionId = typeof meta.sessionId === "string" ? meta.sessionId : undefined;
        const requestedCwd = typeof params.cwd === "string" && params.cwd.trim() ? requireAbsoluteDir(params.cwd) : undefined;
        const entryId = typeof params.entryId === "string" && params.entryId.trim() ? params.entryId.trim() : undefined;
        const mcpServers = normalizeAcpMcpServers(params.mcpServers);
        const forked = forkSessionStorage({
          sessionsRoot: this.sessionsRoot,
          sourceSessionId,
          requestedSessionId,
          requestedCwd,
          entryId,
          ...(hostPrompt.provided ? { appendSystemPrompt: hostPrompt.value } : {}),
        });
        let created: AcpCreatedSession;
        try {
          created = await this.factory.createSession({
            sessionId: forked.sessionId,
            cwd: forked.cwd,
            sessionDir: forked.sessionDir,
            ...(mcpServers.length > 0 ? { mcpServers } : {}),
            ...(forked.appendSystemPrompt !== undefined ? { appendSystemPrompt: forked.appendSystemPrompt } : {}),
          });
        } catch (err) {
          try { fs.rmSync(forked.sessionDir, { recursive: true, force: true }); } catch { /* ignore */ }
          throw err;
        }
        const record = this.makeSessionRecord(created, forked.cwd, forked.sessionDir, forked.appendSystemPrompt);
        this.restorePersistedConfig(record, forked.sessionConfig as PersistedSessionConfig | undefined);
        this.sessions.set(forked.sessionId, record);
        this.sendResult(id, {
          sessionId: forked.sessionId,
          forkedFrom: forked.forkedFrom,
          models: this.buildSessionModels(record),
          configOptions: this.buildConfigOptions(record),
        });
        return;
      }

      if (method === "session/set_title" && this.factory.openStoredTitles) {
        const sessionId = requireNonEmptyString(params.sessionId, "sessionId");
        const result = setSessionTitle(this.sessionsRoot, sessionId, params.title, this.sessions.get(sessionId), this.factory);
        if ("code" in result) this.sendError(id, result.code, result.message);
        else this.sendResult(id, result);
        return;
      }

      if (method === "session/set_model") {
        const sessionId = requireNonEmptyString(params.sessionId, "sessionId");
        const rec = this.sessions.get(sessionId);
        if (!rec) {
          this.sendError(id, -32004, `Unknown sessionId: ${sessionId}`);
          return;
        }
        const rawModel = requireValidModelId(params.modelId ?? params.model);
        if (!this.isModelAllowed(rec, rawModel)) {
          this.sendError(id, -32602, `Unsupported model: ${rawModel}`);
          return;
        }
        this.applyModelSelection(rec, rawModel);
        this.persistSessionConfig(rec, { model: rec.kernel.getRequestedModel() ?? null });
        const models = this.buildSessionModels(rec);
        const configOptions = this.buildConfigOptions(rec);
        this.emitConfigUpdate(sessionId, configOptions);
        this.sendResult(id, {
          modelId: models.currentModelId,
          models,
          configOptions,
        });
        return;
      }

      if (method === "session/set_config_option") {
        const sessionId = requireNonEmptyString(params.sessionId, "sessionId");
        const rec = this.sessions.get(sessionId);
        if (!rec) {
          this.sendError(id, -32004, `Unknown sessionId: ${sessionId}`);
          return;
        }
        const configId = requireNonEmptyString(params.configId, "configId");
        if (typeof params.value !== "string") {
          throw new Error("value must be a string");
        }
        if (configId === "model") {
          const rawModel = requireValidModelId(params.value);
          if (!this.isModelAllowed(rec, rawModel)) {
            this.sendError(id, -32602, `Unsupported model: ${rawModel}`);
            return;
          }
          this.applyModelSelection(rec, rawModel);
          this.persistSessionConfig(rec, { model: rec.kernel.getRequestedModel() ?? null });
        } else if (configId === "reasoning_effort" || configId === "thought_level") {
          const normalized = params.value.trim().toLowerCase();
          if (normalized === "" || normalized === "default") {
            rec.kernel.setReasoningEffort(undefined);
            this.persistSessionConfig(rec, { reasoningEffort: null });
          } else if (isAcpReasoningEffort(normalized)) {
            rec.kernel.setReasoningEffort(normalized);
            this.persistSessionConfig(rec, { reasoningEffort: normalized });
          } else {
            this.sendError(
              id,
              -32602,
              `Invalid reasoning_effort: ${params.value} (expected default, ${ACP_REASONING_EFFORTS.join(", ")})`,
            );
            return;
          }
        } else {
          this.sendError(id, -32602, `Unsupported configId: ${configId}`);
          return;
        }
        const models = this.buildSessionModels(rec);
        const configOptions = this.buildConfigOptions(rec);
        this.emitConfigUpdate(sessionId, configOptions);
        this.sendResult(id, { configOptions, models });
        return;
      }

      if (method === "session/cancel") {
        const sessionId = requireNonEmptyString(params.sessionId, "sessionId");
        const rec = this.sessions.get(sessionId);
        rec?.kernel.abort();
        if (id !== undefined) this.sendResult(id, { cancelled: Boolean(rec) });
        return;
      }

      if (method === "session/steer") {
        const sessionId = requireNonEmptyString(params.sessionId, "sessionId");
        const rec = this.sessions.get(sessionId);
        if (!rec) {
          this.sendError(id, -32004, `Unknown sessionId: ${sessionId}`);
          return;
        }
        const steerInput = extractSteerInput(params, rec.cwd);
        if (!this.activePrompts.has(sessionId)) {
          this.sendResult(id, { steered: false, active: false });
          return;
        }
        rec.kernel.steer(steerInput);
        let list = this.pendingSteers.get(sessionId);
        if (!list) {
          list = [];
          this.pendingSteers.set(sessionId, list);
        }
        list.push(steerInput);
        this.sendResult(id, { steered: true, active: true });
        return;
      }

      if (method === "session/prompt") {
        const sessionId = requireNonEmptyString(params.sessionId, "sessionId");
        const rec = this.sessions.get(sessionId);
        if (!rec) {
          this.sendError(id, -32004, `Unknown sessionId: ${sessionId}`);
          return;
        }
        if (this.activePrompts.has(sessionId)) {
          this.sendError(id, -32009, `Session prompt already in progress: ${sessionId}`);
          return;
        }
        const promptInput = extractPromptInput(params.prompt, rec.cwd);
        const usageTotal = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
        this.activePrompts.add(sessionId);
        const unsubscribe = rec.kernel.subscribe((ev) => {
          if (ev.type === "turn_start") {
            if (ev.model && ev.model !== rec.lastResolvedModel) {
              rec.lastResolvedModel = ev.model;
              this.emitConfigUpdate(sessionId, this.buildConfigOptions(rec), {
                resolvedModel: ev.model,
                providerId: ev.providerId,
              });
            }
            const drained = this.pendingSteers.get(sessionId);
            if (drained && drained.length > 0) {
              this.pendingSteers.delete(sessionId);
              for (const steered of drained) {
                for (const block of toAcpContentBlocks(steered)) {
                  this.sendNotification("session/update", {
                    sessionId,
                    update: {
                      sessionUpdate: "user_message_chunk",
                      content: block,
                    },
                  });
                }
              }
            }
          }
          if (ev.type === "turn_end") {
            usageTotal.inputTokens += ev.usage.inputTokens;
            usageTotal.cachedInputTokens += ev.usage.cachedInputTokens;
            usageTotal.cacheWriteTokens += ev.usage.cacheWriteTokens;
            usageTotal.outputTokens += ev.usage.outputTokens;
          }
          this.forwardEvent(sessionId, ev);
        });
        try {
          const runRes = await rec.kernel.run(promptInput);
          this.sendResult(id, {
            stopReason: runRes.stopReason === "cancelled" ? "cancelled" : "end_turn",
            _meta: { usage: usageTotal, turns: runRes.turns },
          });
        } finally {
          this.activePrompts.delete(sessionId);
          this.pendingSteers.delete(sessionId);
          unsubscribe();
        }
        return;
      }

      if (id !== undefined) this.sendError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      if (id !== undefined) {
        const code = err instanceof SessionForkError ? err.code : -32602;
        this.sendError(id, code, err instanceof Error ? err.message : String(err));
      }
    }
  }

  private makeSessionRecord(created: AcpCreatedSession, cwd: string, sessionDir: string, appendSystemPrompt?: string): SessionRecord {
    const isWrapper = created && typeof created === "object" && "kernel" in created;
    const kernel = isWrapper ? created.kernel : created;
    const rawModels = isWrapper ? created.availableModels : this.availableModelsProvider?.();
    const availableModels = rawModels ? normalizeModelList(rawModels) : undefined;
    return { kernel, cwd, sessionDir, availableModels, titles: isWrapper ? created.titles : undefined, appendSystemPrompt };
  }

  private applyModelSelection(rec: SessionRecord, rawModel: string): void {
    const lower = rawModel.toLowerCase();
    const pinnedProvider = rec.kernel.getRequestedProviderId();
    if (lower === "auto" || lower === "default") {
      rec.kernel.setRequestedModel(undefined, pinnedProvider);
    } else {
      rec.kernel.setRequestedModel(rawModel, pinnedProvider);
    }
    rec.lastResolvedModel = undefined;
  }

  private isModelAllowed(rec: SessionRecord, rawModel: string): boolean {
    const lower = rawModel.toLowerCase();
    if (lower === "auto" || lower === "default") return true;
    const catalog = rec.availableModels;
    if (!catalog || catalog.length === 0) return true;
    if (catalog.some((m) => m.modelId === rawModel)) return true;
    // Always allow re-selecting the session's active/startup model even if custom/unlisted.
    if (rec.kernel.getRequestedModel() === rawModel) return true;
    return false;
  }

  private persistSessionConfig(rec: SessionRecord, patch: PersistedSessionConfig): void {
    const metaPath = path.join(rec.sessionDir, "meta.json");
    let meta: SessionMetaFile = { sessionId: rec.kernel.sessionId, cwd: rec.cwd };
    try {
      if (fs.existsSync(metaPath)) {
        meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as SessionMetaFile;
      }
    } catch { /* rewrite clean meta */ }
    meta.sessionConfig = {
      ...(meta.sessionConfig ?? {}),
      ...patch,
    };
    writeSessionMeta(rec.sessionDir, meta);
  }

  private restorePersistedConfig(rec: SessionRecord, saved?: PersistedSessionConfig): void {
    if (!saved || typeof saved !== "object") return;
    const pinnedProvider = rec.kernel.getRequestedProviderId();
    if (saved.model === null) {
      rec.kernel.setRequestedModel(undefined, pinnedProvider);
    } else if (typeof saved.model === "string" && saved.model.trim()) {
      rec.kernel.setRequestedModel(saved.model.trim(), pinnedProvider);
    }
    if (saved.reasoningEffort === null) {
      rec.kernel.setReasoningEffort(undefined);
    } else if (typeof saved.reasoningEffort === "string" && isAcpReasoningEffort(saved.reasoningEffort)) {
      rec.kernel.setReasoningEffort(saved.reasoningEffort);
    }
  }

  private collectAvailableModels(rec: SessionRecord): AcpModelInfo[] {
    const seen = new Set<string>();
    const models: AcpModelInfo[] = [];
    const add = (info: AcpModelInfo) => {
      const id = info.modelId.trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      models.push({ modelId: id, name: info.name?.trim() || id, ...(info.description ? { description: info.description } : {}) });
    };
    add({ modelId: "auto", name: "Auto" });
    if (rec.availableModels) {
      for (const entry of rec.availableModels) add(entry);
    }
    const requested = rec.kernel.getRequestedModel();
    if (requested) add({ modelId: requested, name: requested });
    return models;
  }

  private buildSessionModels(rec: SessionRecord): AcpSessionModelsState {
    // Keep configured selection ("auto" when auto-routed); concrete resolved model is reported in _meta.resolvedModel.
    const currentModelId = rec.kernel.getRequestedModel() ?? "auto";
    return {
      currentModelId,
      availableModels: this.collectAvailableModels(rec),
    };
  }

  private buildConfigOptions(rec: SessionRecord): AcpConfigOption[] {
    const availableModels = this.collectAvailableModels(rec);
    const currentModel = rec.kernel.getRequestedModel() ?? "auto";
    const modelOptions: AcpConfigOptionValue[] = availableModels.map((m) => ({
      value: m.modelId,
      name: m.name ?? m.modelId,
      ...(m.description ? { description: m.description } : {}),
    }));
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModel,
        options: modelOptions,
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        type: "select",
        currentValue: rec.kernel.getReasoningEffort() ?? "default",
        options: [
          { value: "default", name: "Default" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];
  }

  private emitConfigUpdate(
    sessionId: string,
    configOptions: AcpConfigOption[],
    meta?: Record<string, unknown>,
  ): void {
    this.sendNotification("session/update", {
      sessionId,
      update: {
        sessionUpdate: "config_option_update",
        configOptions,
        ...(meta ? { _meta: meta } : {}),
      },
    });
  }

  private forwardEvent(sessionId: string, ev: KernelEvent): void {
    if (ev.type === "reasoning_delta") {
      if (!ev.delta) return;
      this.sendNotification("session/update", {
        sessionId,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: ev.delta } },
      });
    } else if (ev.type === "text_delta") {
      this.sendNotification("session/update", {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ev.delta } },
      });
    } else if (ev.type === "tool_start") {
      this.sendNotification("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: ev.callId,
          title: ev.description || ev.command,
          kind: "execute",
          status: "in_progress",
          rawInput: { command: ev.command },
        },
      });
    } else if (ev.type === "tool_delta") {
      this.sendNotification("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: ev.callId,
          status: "in_progress",
          content: [{ type: "content", content: { type: "text", text: ev.chunk } }],
        },
      });
    } else if (ev.type === "tool_end") {
      this.sendNotification("session/update", {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: ev.callId,
          status: ev.blocked || (ev.result.exitCode ?? 0) !== 0 ? "failed" : "completed",
          rawOutput: {
            exitCode: ev.result.exitCode, output: ev.result.output,
            ...(ev.result.detached ? { detached: true, jobId: ev.result.jobId, pid: ev.result.pid, ...(ev.result.fullOutputPath ? { logPath: ev.result.fullOutputPath } : {}), ...(ev.result.jobStatusPath ? { statusPath: ev.result.jobStatusPath } : {}) } : {}),
            ...(ev.blocked ? { blocked: true, ...(ev.reason ? { reason: ev.reason } : {}) } : {}),
          },
        },
      });
    }
  }

  private async handleLine(line: string): Promise<void> {
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(line) as JsonRpcRequest;
    } catch {
      this.sendError(null, -32700, "Parse error");
      return;
    }
    await this.handleMessage(parsed);
  }

  private sendResult(id: string | number | null | undefined, result: unknown): void {
    if (id === undefined) return;
    this.writeJson({ jsonrpc: "2.0", id, result });
  }

  private sendError(id: string | number | null | undefined, code: number, message: string): void {
    if (id === undefined) return;
    this.writeJson({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private sendNotification(method: string, params: unknown): void {
    this.writeJson({ jsonrpc: "2.0", method, params });
  }

  private writeJson(payload: unknown): void {
    this.output.write(JSON.stringify(payload) + "\n");
  }
}

function extractAppendSystemPrompt(meta: Record<string, unknown>): { provided: false } | { provided: true; value: string } {
  if (!Object.prototype.hasOwnProperty.call(meta, "appendSystemPrompt") || meta.appendSystemPrompt === undefined) {
    return { provided: false };
  }
  if (meta.appendSystemPrompt === null) return { provided: true, value: "" };
  if (typeof meta.appendSystemPrompt !== "string") {
    throw new SessionForkError(-32602, "_meta.appendSystemPrompt must be a string or null");
  }
  return { provided: true, value: meta.appendSystemPrompt.trim() };
}

function writeSessionMeta(sessionDir: string, meta: SessionMetaFile): void {
  const target = path.join(sessionDir, "meta.json");
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, target);
}

function isAcpReasoningEffort(value: string): value is AcpReasoningEffort {
  return (ACP_REASONING_EFFORTS as readonly string[]).includes(value);
}

function requireNonEmptyString(val: unknown, field: string): string {
  if (typeof val !== "string" || !val.trim()) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return val.trim();
}

function requireValidModelId(val: unknown): string {
  const modelId = requireNonEmptyString(val, "modelId");
  if (modelId.length > 256 || /[\r\n\0]/.test(modelId)) {
    throw new Error("modelId contains invalid characters or exceeds length limit");
  }
  return modelId;
}

function requireAbsoluteDir(val: unknown): string {
  const dir = requireNonEmptyString(val, "cwd");
  if (!path.isAbsolute(dir) || !fs.existsSync(dir)) {
    throw new Error(`cwd must be an existing absolute directory: ${dir}`);
  }
  return dir;
}

function extractSteerInput(params: Record<string, unknown>, cwd: string): UserPromptInput {
  const input =
    params.prompt !== undefined
      ? extractPromptInput(params.prompt, cwd)
      : requireNonEmptyString(params.message, "message");
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) throw new Error("steer message must be non-empty");
    return trimmed;
  }
  if (input.length === 0) throw new Error("steer message must be non-empty");
  return input;
}
