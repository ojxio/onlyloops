import { ProviderRequestError } from "./wire-format.js";

/** A response body failure, distinct from exceptions thrown by consumer callbacks. */
export class StreamFailure extends ProviderRequestError {}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const seconds = Number(headerVal.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return undefined;
}

function sleepAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function fetchChecked(
  url: string, init: RequestInit, providerId: string, maxRetries: number, retryBaseDelayMs: number,
): Promise<Response> {
  return fetchWithRetries(url, init, providerId, maxRetries, retryBaseDelayMs, res => res);
}

// One budget covers connection, HTTP and stream failures for this serialized request.
export async function fetchWithRetries<T>(
  url: string, init: RequestInit, providerId: string, maxRetries: number, retryBaseDelayMs: number,
  consume: (res: Response) => T | Promise<T>,
  send: typeof fetch = fetch,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    init.signal?.throwIfAborted();
    let res: Response | undefined;
    try {
      res = await send(url, init).catch((err: unknown) => {
        throw new ProviderRequestError(`Network error calling ${url}: ${err instanceof Error ? err.message : String(err)}`, {
          retryable: !init.signal?.aborted && !(err instanceof Error && err.name === "AbortError"), providerId,
        });
      });
      if (res.ok) return await consume(res);
      const bodyText = await res.text().catch(() => "");
      throw new ProviderRequestError(`HTTP ${res.status} from ${providerId}: ${bodyText.slice(0, 400)}`, {
        status: res.status, retryable: res.status === 429 || res.status >= 500 || res.status === 408, providerId,
      });
    } catch (err) {
      if (res?.ok && !(err instanceof StreamFailure)) throw err;
      if (!(err instanceof ProviderRequestError) || !err.retryable || attempt >= maxRetries || init.signal?.aborted) throw err;
      const retryAfter = res && parseRetryAfterMs(res.headers.get("retry-after"));
      if (retryAfter !== undefined && retryAfter > 5_000) throw err;
      const backoff = Math.min(5_000, retryBaseDelayMs * Math.pow(3, attempt));
      await sleepAbortable(Math.max(retryAfter ?? 0, backoff), init.signal);
    }
  }
}
