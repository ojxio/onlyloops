import { StreamFailure } from "./http-retry.js";

const EVENT_IDLE_MS = 120_000;
const heartbeat = /^(ping|heartbeat|keep[-_ ]?alive)$/i;

// All supported model protocols send JSON objects. Still forward other frames
// so individual parsers retain their existing error and terminal semantics.
function isProgress(event: string | undefined, data: string): boolean {
  if (!data || heartbeat.test(event ?? "")) return false;
  try {
    const value = JSON.parse(data);
    return value !== null && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length > 0 && !heartbeat.test(value.type ?? "");
  } catch { return false; }
}

export async function* iterateSse(stream: ReadableStream<Uint8Array>, providerId: string, retryReadErrors = false): AsyncGenerator<{ event?: string; data: string }> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  // Cancelling the reader settles a pending read even if upstream cleanup never resolves.
  let expired = false;
  const deadline = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, EVENT_IDLE_MS);
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read().catch((err: unknown) => {
        if (!retryReadErrors || (err instanceof Error && err.name === "AbortError")) throw err;
        throw new StreamFailure(`Responses stream interrupted: ${String(err)}`, { retryable: true, providerId });
      });
      if (expired) throw new StreamFailure(`SSE stream idle for ${EVENT_IDLE_MS / 1000}s without a model event`, {
        retryable: true, providerId,
      });
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          if (dataLines.length > 0 || currentEvent === "error") {
            const data = dataLines.join("\n");
            if (isProgress(currentEvent, data)) deadline.refresh();
            yield { event: currentEvent, data };
            dataLines = [];
          }
          currentEvent = undefined;
          continue;
        }
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) currentEvent = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0 || currentEvent === "error") yield { event: currentEvent, data: dataLines.join("\n") };
  } finally {
    clearTimeout(deadline);
    // A terminal event or early failure may leave an HTTP body open.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
