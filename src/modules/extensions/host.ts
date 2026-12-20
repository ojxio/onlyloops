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
import type { ExtensionDiagnostic, ExtensionRegistry, LoadedExtension } from "./index.js";

export interface ExtensionHostModuleOptions {
  /** Optional callback invoked whenever an extension hook throws at runtime. */
  onHookError?: (extName: string, hook: string, error: unknown) => void;
  /** Optional callback invoked once per load for each error diagnostic surfaced during lazy `autoLoad`. */
  onLoadError?: (diagnostic: ExtensionDiagnostic) => void;
  /** Lazily call `registry.ensureLoaded()` on `onSessionStart` for synchronous session hosts (e.g. Daemon). */
  autoLoad?: boolean;
}

/**
 * Host OnlyLoopsModule backed by a live `ExtensionRegistry`.
 * Delegates all lifecycle hooks dynamically so `registry.reload()` hot-reloads hooks in place.
 * Isolates per-extension runtime hook exceptions and fails closed on security-critical `beforeBash` errors.
 */
export function createExtensionHostModule(
  registry: ExtensionRegistry,
  options: ExtensionHostModuleOptions = {},
): OnlyLoopsModule {
  const activeEntries = (): Array<{ ext: LoadedExtension; mod: OnlyLoopsModule }> =>
    registry
      .getExtensions()
      .filter((ext): ext is LoadedExtension & { module: OnlyLoopsModule } => Boolean(ext.module))
      .map((ext) => ({ ext, mod: ext.module }));

  let reportedLoadGen = 0;
  let promptFragmentLoaded = false;
  let promptFragmentCache: string | undefined;

  const reportLoadErrors = (diagnostics: ExtensionDiagnostic[]): void => {
    const gen = registry.getLoadGeneration();
    if (gen === 0 || gen === reportedLoadGen) return;
    reportedLoadGen = gen;
    for (const d of diagnostics) {
      if (d.level !== "error") continue;
      try {
        if (options.onLoadError) {
          options.onLoadError(d);
        } else if (options.onHookError) {
          options.onHookError(d.path, "load", new Error(d.message));
        }
      } catch {
        /* ignore reporter errors */
      }
    }
  };

  const reportError = (ext: LoadedExtension, hook: string, error: unknown): string => {
    const msg = error instanceof Error ? error.message : String(error);
    registry.recordDiagnostic({
      level: "error",
      path: ext.path,
      message: `Extension "${ext.name}" hook "${hook}" threw: ${msg}`,
    });
    try {
      options.onHookError?.(ext.name, hook, error);
    } catch {
      /* ignore reporter errors */
    }
    return msg;
  };

  return {
    name: "extensions-host",
    promptFragment(): string | undefined {
      if (!promptFragmentLoaded) {
        const fragments: string[] = [];
        for (const { ext, mod } of activeEntries()) {
          if (!mod.promptFragment) continue;
          try {
            const frag = mod.promptFragment();
            if (frag && frag.trim()) fragments.push(frag.trim());
          } catch (error) {
            reportError(ext, "promptFragment", error);
          }
        }
        promptFragmentCache = fragments.length > 0 ? fragments.join("\n\n") : undefined;
        promptFragmentLoaded = true;
      }
      return promptFragmentCache;
    },
    async onSessionStart(ctx: KernelContext, emit: (ev: KernelEvent) => void): Promise<void> {
      if (options.autoLoad) {
        const res = await registry.ensureLoaded();
        reportLoadErrors(res.diagnostics);
      }
      for (const { ext, mod } of activeEntries()) {
        if (!mod.onSessionStart) continue;
        try {
          await mod.onSessionStart(ctx, emit);
        } catch (error) {
          reportError(ext, "onSessionStart", error);
        }
      }
    },
    async onUserMessage(text: string, ctx: KernelContext): Promise<void> {
      for (const { ext, mod } of activeEntries()) {
        if (!mod.onUserMessage) continue;
        try {
          await mod.onUserMessage(text, ctx);
        } catch (error) {
          reportError(ext, "onUserMessage", error);
        }
      }
    },
    async resolveTarget(
      ctx: KernelContext & { promptPreview: string; failedProviderIds: Set<string> },
    ): Promise<RouteTarget | undefined> {
      for (const { ext, mod } of activeEntries()) {
        if (!mod.resolveTarget) continue;
        try {
          const target = await mod.resolveTarget(ctx);
          if (target) return target;
        } catch (error) {
          reportError(ext, "resolveTarget", error);
        }
      }
      return undefined;
    },
    async onModelError(error: unknown, target: RouteTarget, ctx: KernelContext) {
      for (const { ext, mod } of activeEntries()) {
        if (!mod.onModelError) continue;
        try {
          const decision = await mod.onModelError(error, target, ctx);
          if (decision) return decision;
        } catch (hookErr) {
          reportError(ext, "onModelError", hookErr);
        }
      }
      return undefined;
    },
    async beforeBash(req: BashRunRequest, ctx: KernelContext): Promise<BeforeBashDecision | void> {
      let currentReq = req;
      let mergedPatch: Partial<BashRunRequest> | undefined;
      for (const { ext, mod } of activeEntries()) {
        if (!mod.beforeBash) continue;
        try {
          const decision = await mod.beforeBash(currentReq, ctx);
          if (!decision) continue;
          if (decision.allow === false) {
            return decision;
          }
          if (decision.request) {
            currentReq = { ...currentReq, ...decision.request };
            mergedPatch = { ...(mergedPatch ?? {}), ...decision.request };
          }
        } catch (error) {
          const msg = reportError(ext, "beforeBash", error);
          return { allow: false, reason: `Extension "${ext.name}" beforeBash hook failed: ${msg}` };
        }
      }
      return mergedPatch ? { allow: true, request: mergedPatch } : undefined;
    },
    async afterBash(req: BashRunRequest, res: BashRunResult, ctx: KernelContext): Promise<BashRunResult | void> {
      let currentRes = res;
      let modified = false;
      for (const { ext, mod } of activeEntries()) {
        if (!mod.afterBash) continue;
        try {
          const updated = await mod.afterBash(req, currentRes, ctx);
          if (updated) {
            currentRes = updated;
            modified = true;
          }
        } catch (error) {
          reportError(ext, "afterBash", error);
        }
      }
      return modified ? currentRes : undefined;
    },
    async afterTurn(
      turnResult: { response: ModelTurnResponse; target: RouteTarget; transcriptEdits: number },
      ctx: KernelContext,
      emit: (ev: KernelEvent) => void,
    ): Promise<{ statusNote?: string } | void> {
      const notes: string[] = [];
      for (const { ext, mod } of activeEntries()) {
        if (!mod.afterTurn) continue;
        try {
          const out = await mod.afterTurn(turnResult, ctx, emit);
          if (out?.statusNote) notes.push(out.statusNote);
        } catch (error) {
          reportError(ext, "afterTurn", error);
        }
      }
      return notes.length > 0 ? { statusNote: notes.join(" | ") } : undefined;
    },
    async onTranscriptEdit(record: ContextEditRecord, ctx: KernelContext): Promise<void> {
      for (const { ext, mod } of activeEntries()) {
        if (!mod.onTranscriptEdit) continue;
        try {
          await mod.onTranscriptEdit(record, ctx);
        } catch (error) {
          reportError(ext, "onTranscriptEdit", error);
        }
      }
    },
    async onEvent(event: KernelEvent): Promise<void> {
      for (const { ext, mod } of activeEntries()) {
        if (!mod.onEvent) continue;
        try {
          await mod.onEvent(event);
        } catch (error) {
          reportError(ext, "onEvent", error);
        }
      }
    },
  };
}
