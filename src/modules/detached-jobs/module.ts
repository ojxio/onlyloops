import type { OnlyLoopsModule } from "../../core/types.js";

/** Per-session policy. Idle sessions never make a model request just to report an exit. */
export function createDetachedJobsModule(foregroundMs = 10_000): OnlyLoopsModule {
  const shutdown = new AbortController();
  const pending = new Set<Promise<void>>();
  const notices: string[] = [];
  return {
    name: "detached-jobs",
    async onSessionClose() {
      shutdown.abort();
      await Promise.all(pending);
    },
    beforeBash(req) {
      const wait = req.yieldSeconds;
      const maxYieldSeconds = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
      return { request: {
        signal: req.signal ? AbortSignal.any([req.signal, shutdown.signal]) : shutdown.signal,
        foregroundMs: wait !== undefined && Number.isSafeInteger(wait) && wait >= 0 && wait <= maxYieldSeconds ? wait * 1000 : foregroundMs,
        trackAutoJob(finished) {
          if (shutdown.signal.aborted || pending.size >= 128) return false;
          pending.add(finished);
          void finished.then(() => pending.delete(finished));
          return true;
        },
        onJobExit(id, code, signal, timedOut, aborted) {
          const result = timedOut ? "timed out" : aborted ? "cancelled" : signal ?? `exit ${code}`;
          if (notices.length >= 32) notices.shift();
          notices.push(`[job ${id} finished: ${result}]`);
        },
      } };
    },
    afterTurn({ response }) {
      if (response.toolCalls.length && notices.length) return { statusNote: notices.splice(0).join("\n") };
    },
  };
}
