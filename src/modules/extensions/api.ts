import type {
  BashRunRequest,
  BashRunResult,
  BeforeBashDecision,
  ContextEditRecord,
  OnlyLoopsModule,
  KernelContext,
  KernelEvent,
  ModelTurnResponse,
  RouteTarget,
} from "../../core/types.js";
import type { ExtensionCommand, ExtensionFactoryContext } from "./index.js";

export type BeforeBashHookResult =
  | BeforeBashDecision
  | { block: true; reason?: string }
  | { block?: false; request?: Partial<BashRunRequest> }
  | void;

export interface ExtensionHookEventMap {
  session_start: (
    event: { ctx: KernelContext; emit: (ev: KernelEvent) => void },
    ctx: KernelContext,
  ) => Promise<void> | void;
  user_message: (event: { text: string }, ctx: KernelContext) => Promise<void> | void;
  input: (event: { text: string }, ctx: KernelContext) => Promise<void> | void;
  prompt_fragment: () => string | undefined | void;
  resolve_target: (
    ctx: KernelContext & { promptPreview: string; failedProviderIds: Set<string> },
  ) => Promise<RouteTarget | undefined | void> | RouteTarget | undefined | void;
  model_error: (
    event: { error: unknown; target: RouteTarget },
    ctx: KernelContext,
  ) => Promise<{ retry: boolean; sameProvider?: boolean; reason?: string } | void> | { retry: boolean; sameProvider?: boolean; reason?: string } | void;
  before_bash: (
    event: BashRunRequest,
    ctx: KernelContext,
  ) => Promise<BeforeBashHookResult> | BeforeBashHookResult;
  tool_call: (
    event: BashRunRequest,
    ctx: KernelContext,
  ) => Promise<BeforeBashHookResult> | BeforeBashHookResult;
  after_bash: (
    event: { request: BashRunRequest; result: BashRunResult },
    ctx: KernelContext,
  ) => Promise<BashRunResult | void> | BashRunResult | void;
  tool_result: (
    event: { request: BashRunRequest; result: BashRunResult },
    ctx: KernelContext,
  ) => Promise<BashRunResult | void> | BashRunResult | void;
  after_turn: (
    event: { response: ModelTurnResponse; target: RouteTarget; transcriptEdits: number; emit: (ev: KernelEvent) => void },
    ctx: KernelContext,
  ) => Promise<{ statusNote?: string } | void> | { statusNote?: string } | void;
  turn_end: (
    event: { response: ModelTurnResponse; target: RouteTarget; transcriptEdits: number; emit: (ev: KernelEvent) => void },
    ctx: KernelContext,
  ) => Promise<{ statusNote?: string } | void> | { statusNote?: string } | void;
  transcript_edit: (event: { record: ContextEditRecord }, ctx: KernelContext) => Promise<void> | void;
  event: (event: KernelEvent) => Promise<void> | void;
}

export type ExtensionHookName = keyof ExtensionHookEventMap;

/**
 * Pi-aligned extension authoring API passed to every extension factory function.
 * Supports declarative `api.on(...)` event subscriptions, `api.registerCommand(...)`,
 * and `api.onDispose(...)` while remaining 100% compatible with factories returning
 * an explicit `ExtensionDefinition` or `OnlyLoopsModule`.
 */
export interface ExtensionAPI extends ExtensionFactoryContext {
  on<K extends ExtensionHookName>(event: K, handler: ExtensionHookEventMap[K]): void;
  registerCommand(
    name: string,
    command: Omit<ExtensionCommand, "name"> | ExtensionCommand["run"],
  ): void;
  onDispose(fn: () => Promise<void> | void): void;
}

export interface BuiltExtensionRegistrations {
  module?: OnlyLoopsModule;
  commands: ExtensionCommand[];
  dispose?: () => Promise<void>;
}

function normalizeBeforeBashResult(raw: BeforeBashHookResult): BeforeBashDecision | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if ("block" in raw && raw.block === true) {
    return { allow: false, reason: raw.reason };
  }
  return raw as BeforeBashDecision;
}

export function createExtensionApiBuilder(
  baseCtx: ExtensionFactoryContext,
  fallbackName: string,
): { api: ExtensionAPI; build: (name?: string) => BuiltExtensionRegistrations } {
  const handlers: { [K in ExtensionHookName]: Array<ExtensionHookEventMap[K]> } = {
    session_start: [],
    user_message: [],
    input: [],
    prompt_fragment: [],
    resolve_target: [],
    model_error: [],
    before_bash: [],
    tool_call: [],
    after_bash: [],
    tool_result: [],
    after_turn: [],
    turn_end: [],
    transcript_edit: [],
    event: [],
  };
  const commands: ExtensionCommand[] = [];
  const disposers: Array<() => Promise<void> | void> = [];

  const api: ExtensionAPI = {
    ...baseCtx,
    on(event, handler) {
      const bucket = handlers[event] as Array<typeof handler> | undefined;
      if (bucket && typeof handler === "function") {
        bucket.push(handler);
      }
    },
    registerCommand(name, command) {
      const cleanName = name.trim().replace(/^\/+/, "");
      if (!cleanName) return;
      if (typeof command === "function") {
        commands.push({ name: cleanName, run: command });
      } else if (command && typeof command.run === "function") {
        commands.push({ name: cleanName, description: command.description, run: command.run });
      }
    },
    onDispose(fn) {
      if (typeof fn === "function") disposers.push(fn);
    },
  };

  const build = (name = fallbackName): BuiltExtensionRegistrations => {
    const mod: OnlyLoopsModule = { name };
    let hasHook = false;

    if (handlers.prompt_fragment.length > 0) {
      hasHook = true;
      const parts: string[] = [];
      for (const fn of handlers.prompt_fragment) {
        const out = fn();
        if (typeof out === "string" && out.trim()) parts.push(out.trim());
      }
      const promptFragment = parts.length > 0 ? parts.join("\n\n") : undefined;
      mod.promptFragment = () => promptFragment;
    }

    if (handlers.session_start.length > 0) {
      hasHook = true;
      mod.onSessionStart = async (ctx, emit) => {
        for (const fn of handlers.session_start) await fn({ ctx, emit }, ctx);
      };
    }

    const userMsgHandlers = [...handlers.user_message, ...handlers.input];
    if (userMsgHandlers.length > 0) {
      hasHook = true;
      mod.onUserMessage = async (text, ctx) => {
        for (const fn of userMsgHandlers) await fn({ text }, ctx);
      };
    }

    if (handlers.resolve_target.length > 0) {
      hasHook = true;
      mod.resolveTarget = async (ctx) => {
        for (const fn of handlers.resolve_target) {
          const target = await fn(ctx);
          if (target) return target;
        }
        return undefined;
      };
    }

    if (handlers.model_error.length > 0) {
      hasHook = true;
      mod.onModelError = async (error, target, ctx) => {
        for (const fn of handlers.model_error) {
          const decision = await fn({ error, target }, ctx);
          if (decision) return decision;
        }
        return undefined;
      };
    }

    const beforeBashHandlers = [...handlers.before_bash, ...handlers.tool_call];
    if (beforeBashHandlers.length > 0) {
      hasHook = true;
      mod.beforeBash = async (req, ctx) => {
        let currentReq = req;
        let mergedPatch: Partial<BashRunRequest> | undefined;
        for (const fn of beforeBashHandlers) {
          const decision = normalizeBeforeBashResult(await fn(currentReq, ctx));
          if (!decision) continue;
          if (decision.allow === false) return decision;
          if (decision.request) {
            currentReq = { ...currentReq, ...decision.request };
            mergedPatch = { ...(mergedPatch ?? {}), ...decision.request };
          }
        }
        return mergedPatch ? { allow: true, request: mergedPatch } : undefined;
      };
    }

    const afterBashHandlers = [...handlers.after_bash, ...handlers.tool_result];
    if (afterBashHandlers.length > 0) {
      hasHook = true;
      mod.afterBash = async (req, res, ctx) => {
        let currentRes = res;
        let modified = false;
        for (const fn of afterBashHandlers) {
          const updated = await fn({ request: req, result: currentRes }, ctx);
          if (updated) {
            currentRes = updated;
            modified = true;
          }
        }
        return modified ? currentRes : undefined;
      };
    }

    const afterTurnHandlers = [...handlers.after_turn, ...handlers.turn_end];
    if (afterTurnHandlers.length > 0) {
      hasHook = true;
      mod.afterTurn = async (turnResult, ctx, emit) => {
        const notes: string[] = [];
        for (const fn of afterTurnHandlers) {
          const out = await fn({ ...turnResult, emit }, ctx);
          if (out?.statusNote) notes.push(out.statusNote);
        }
        return notes.length > 0 ? { statusNote: notes.join(" | ") } : undefined;
      };
    }

    if (handlers.transcript_edit.length > 0) {
      hasHook = true;
      mod.onTranscriptEdit = async (record, ctx) => {
        for (const fn of handlers.transcript_edit) await fn({ record }, ctx);
      };
    }

    if (handlers.event.length > 0) {
      hasHook = true;
      mod.onEvent = async (ev) => {
        for (const fn of handlers.event) await fn(ev);
      };
    }

    const dispose =
      disposers.length > 0
        ? async () => {
            for (const fn of disposers) {
              try {
                await fn();
              } catch {
                /* isolate individual disposers */
              }
            }
          }
        : undefined;

    return {
      module: hasHook ? mod : undefined,
      commands,
      dispose,
    };
  };

  return { api, build };
}

/**
 * Compose two `OnlyLoopsModule` instances belonging to the same extension (e.g., when a factory
 * both calls `api.on(...)` AND returns an explicit `module`).
 */
export function composeExtensionModules(
  name: string,
  first?: OnlyLoopsModule,
  second?: OnlyLoopsModule,
): OnlyLoopsModule | undefined {
  if (!first) return second ? { ...second, name } : undefined;
  if (!second) return { ...first, name };
  const mods = [first, second];
  const promptParts = mods.map((m) => m.promptFragment?.()?.trim()).filter((v): v is string => Boolean(v));
  const promptFragment = promptParts.length > 0 ? promptParts.join("\n\n") : undefined;
  return {
    name,
    promptFragment() {
      return promptFragment;
    },
    async onSessionStart(ctx, emit) {
      for (const m of mods) await m.onSessionStart?.(ctx, emit);
    },
    async onUserMessage(text, ctx) {
      for (const m of mods) await m.onUserMessage?.(text, ctx);
    },
    async resolveTarget(ctx) {
      for (const m of mods) {
        const t = await m.resolveTarget?.(ctx);
        if (t) return t;
      }
      return undefined;
    },
    async onModelError(error, target, ctx) {
      for (const m of mods) {
        const d = await m.onModelError?.(error, target, ctx);
        if (d) return d;
      }
      return undefined;
    },
    async beforeBash(req, ctx) {
      let cur = req;
      let patch: Partial<BashRunRequest> | undefined;
      for (const m of mods) {
        const d = await m.beforeBash?.(cur, ctx);
        if (!d) continue;
        if (d.allow === false) return d;
        if (d.request) {
          cur = { ...cur, ...d.request };
          patch = { ...(patch ?? {}), ...d.request };
        }
      }
      return patch ? { allow: true, request: patch } : undefined;
    },
    async afterBash(req, res, ctx) {
      let cur = res;
      let modified = false;
      for (const m of mods) {
        const u = await m.afterBash?.(req, cur, ctx);
        if (u) {
          cur = u;
          modified = true;
        }
      }
      return modified ? cur : undefined;
    },
    async afterTurn(turnResult, ctx, emit) {
      const notes: string[] = [];
      for (const m of mods) {
        const o = await m.afterTurn?.(turnResult, ctx, emit);
        if (o?.statusNote) notes.push(o.statusNote);
      }
      return notes.length > 0 ? { statusNote: notes.join(" | ") } : undefined;
    },
    async onTranscriptEdit(record, ctx) {
      for (const m of mods) await m.onTranscriptEdit?.(record, ctx);
    },
    async onEvent(ev) {
      for (const m of mods) await m.onEvent?.(ev);
    },
  };
}
