import http from "node:http";

export type DaemonRpcTarget =
  | { kind: "unix"; socketPath: string }
  | { kind: "url"; url: URL };

export function parseDaemonRpcTarget(endpoint: string): DaemonRpcTarget {
  const trimmed = endpoint.trim();
  if (trimmed.startsWith("unix://")) {
    const socketPath = trimmed.slice("unix://".length);
    if (!socketPath) throw new Error("Invalid unix:// daemon endpoint");
    return { kind: "unix", socketPath };
  }
  if (trimmed.startsWith("/")) {
    return { kind: "unix", socketPath: trimmed };
  }
  return { kind: "url", url: new URL("/rpc", trimmed) };
}

export interface DaemonRpcOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function postDaemonRpc(
  endpoint: string,
  token: string,
  method: string,
  params: object,
  options: DaemonRpcOptions = {},
): Promise<unknown> {
  const target = parseDaemonRpcTarget(endpoint);
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });

  if (target.kind === "url") {
    const controller = options.timeoutMs ? new AbortController() : undefined;
    const onAbort = () => controller?.abort(options.signal?.reason);
    if (controller && options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = controller && options.timeoutMs
      ? setTimeout(() => controller.abort(new Error(`Daemon RPC timed out after ${options.timeoutMs}ms`)), options.timeoutMs)
      : undefined;
    try {
      const response = await fetch(target.url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: payload,
        signal: controller?.signal ?? options.signal,
      });
      if (!response.ok) throw new Error(`Daemon returned HTTP ${response.status}`);
      const body = await response.json() as { result?: unknown; error?: { message?: string } };
      if (body.error) throw new Error(body.error.message ?? "Daemon RPC error");
      return body.result;
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  const headers: http.OutgoingHttpHeaders = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  };

  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: target.socketPath, path: "/rpc", method: "POST", headers, signal: options.signal }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on("error", reject);
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          reject(new Error(`Daemon returned HTTP ${status}`));
          return;
        }
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            result?: unknown;
            error?: { message?: string };
          };
          if (body.error) {
            reject(new Error(body.error.message ?? "Daemon RPC error"));
            return;
          }
          resolve(body.result);
        } catch (error) {
          reject(error);
        }
      });
    });

    let timer: NodeJS.Timeout | undefined;
    if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      timer = setTimeout(() => req.destroy(new Error(`Daemon RPC timed out after ${options.timeoutMs}ms`)), options.timeoutMs);
    }
    const clear = () => { if (timer) clearTimeout(timer); };
    req.once("close", clear);
    req.once("error", err => { clear(); reject(err); });
    req.end(payload);
  });
}
