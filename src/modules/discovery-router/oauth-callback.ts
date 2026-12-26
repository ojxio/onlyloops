import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { LoginInteraction } from "./login.js";

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function parseAuthorizationInput(input: string): { code?: string; state?: string } {
  const value = input.trim();
  if (!value) return {};
  try {
    const url = new URL(value);
    return {
      code: url.searchParams.get("code") ?? undefined,
      state: url.searchParams.get("state") ?? undefined,
    };
  } catch {
    /* not a full URL */
  }
  if (value.includes("#")) {
    const [code, state] = value.split("#", 2);
    return { code: code?.trim() || undefined, state: state?.trim() || undefined };
  }
  if (value.includes("code=")) {
    const params = new URLSearchParams(value);
    return {
      code: params.get("code") ?? undefined,
      state: params.get("state") ?? undefined,
    };
  }
  return { code: value };
}

export function extractCopilotBaseUrlFromToken(token: string, enterpriseDomain?: string): string {
  const match = token.match(/proxy-ep=([^;]+)/);
  if (match?.[1]) {
    const apiHost = match[1].trim().replace(/^proxy\./, "api.");
    return `https://${apiHost}`;
  }
  if (enterpriseDomain) return `https://copilot-api.${enterpriseDomain}`;
  return "https://api.individual.githubcopilot.com";
}

export function decodeJwtAccountId(token: string): string | undefined {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return undefined;
    const json = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf-8")) as Record<string, unknown>;
    const claim = json["https://api.openai.com/auth"] as Record<string, unknown> | undefined;
    return typeof claim?.chatgpt_account_id === "string" ? claim.chatgpt_account_id : undefined;
  } catch {
    return undefined;
  }
}

export async function openUrlInBrowser(url: string): Promise<boolean> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  } catch {
    return false;
  }
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
  const cmd =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.unref();
    // Some openers remain attached to the browser. Never wait for the browser to close.
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), 500);
      const finish = (ok: boolean) => { clearTimeout(timer); resolve(ok); };
      child.once("error", () => finish(false));
      child.once("exit", code => finish(code === 0));
    });
  } catch {
    return false;
  }
}

export async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("Login cancelled");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Login cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface CallbackResult {
  code?: string;
  state?: string;
  error?: string;
}

export interface LoopbackCallbackHandle {
  redirectUri: string;
  waitForCallback: (signal?: AbortSignal) => Promise<CallbackResult>;
  close: () => Promise<void>;
}

export async function startLoopbackCallbackServer(opts: {
  host: string;
  preferredPort: number;
  allowEphemeralFallback: boolean;
  callbackPath: string;
  timeoutMs: number;
}): Promise<LoopbackCallbackHandle | undefined> {
  let resolveWait: ((res: CallbackResult) => void) | undefined;
  let rejectWait: ((err: Error) => void) | undefined;
  let settled = false;
  const callbackPromise = new Promise<CallbackResult>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });

  const server = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", "http://localhost");
      if (reqUrl.pathname !== opts.callbackPath) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not Found");
        return;
      }
      const code = reqUrl.searchParams.get("code") ?? undefined;
      const state = reqUrl.searchParams.get("state") ?? undefined;
      const error = reqUrl.searchParams.get("error_description") ?? reqUrl.searchParams.get("error") ?? undefined;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        error
          ? `<html><body><h3>Authentication failed</h3><p>${error.replace(/[<>&]/g, "")}</p><p>You may close this tab.</p></body></html>`
          : "<html><body><h3>OnlyLoops authentication complete</h3><p>You may close this tab and return to your terminal.</p></body></html>",
      );
      if (!settled) {
        settled = true;
        resolveWait?.({ code, state, error });
      }
    } catch (err) {
      res.writeHead(400);
      res.end("Bad Request");
      if (!settled) {
        settled = true;
        rejectWait?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });

  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListen);
        reject(err);
      };
      const onListen = () => {
        server.off("error", onError);
        const addr = server.address() as AddressInfo | null;
        resolve(addr?.port ?? port);
      };
      server.once("error", onError);
      server.once("listening", onListen);
      server.listen(port, opts.host);
    });

  let boundPort: number;
  try {
    boundPort = await listen(opts.preferredPort);
  } catch {
    if (!opts.allowEphemeralFallback || opts.preferredPort === 0) {
      try { server.close(); } catch { /* ignore */ }
      return undefined;
    }
    try {
      boundPort = await listen(0);
    } catch {
      try { server.close(); } catch { /* ignore */ }
      return undefined;
    }
  }

  const redirectUri = `http://localhost:${boundPort}${opts.callbackPath}`;
  const activeDisposers = new Set<() => void>();

  const close = () => {
    for (const dispose of [...activeDisposers]) {
      dispose();
    }
    activeDisposers.clear();
    return new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
        (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      } catch {
        resolve();
      }
    });
  };

  const waitForCallback = (signal?: AbortSignal): Promise<CallbackResult> =>
    new Promise<CallbackResult>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("Login cancelled"));
        return;
      }
      let waiterSettled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        activeDisposers.delete(disposeWaiter);
      };
      const settleResolve = (val: CallbackResult) => {
        if (waiterSettled) return;
        waiterSettled = true;
        cleanup();
        resolve(val);
      };
      const settleReject = (err: Error) => {
        if (waiterSettled) return;
        waiterSettled = true;
        cleanup();
        reject(err);
      };
      const disposeWaiter = () => {
        if (!settled) settled = true;
        settleReject(new Error("OAuth callback wait cancelled"));
      };
      const onAbort = () => {
        if (!settled) settled = true;
        settleReject(new Error("Login cancelled"));
      };
      const timer = setTimeout(() => {
        if (!settled) settled = true;
        settleReject(new Error("Timed out waiting for OAuth callback"));
      }, opts.timeoutMs);
      activeDisposers.add(disposeWaiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      callbackPromise.then(
        (val) => settleResolve(val),
        (err) => settleReject(err instanceof Error ? err : new Error(String(err))),
      );
    });

  return { redirectUri, waitForCallback, close };
}

export async function waitForCallbackOrManual(
  server: LoopbackCallbackHandle | undefined,
  interaction: LoginInteraction,
  signal?: AbortSignal,
): Promise<{ code: string; state?: string }> {
  const manualAc = new AbortController();
  const callbackAc = new AbortController();
  const forwardAbort = () => {
    manualAc.abort();
    callbackAc.abort();
  };
  signal?.addEventListener("abort", forwardAbort, { once: true });

  const manualPromise = interaction
    .prompt("Paste the redirect URL or authorization code (or wait for browser callback): ", {
      signal: manualAc.signal,
    })
    .then((raw) => {
      const parsed = parseAuthorizationInput(raw);
      if (!parsed.code) throw new Error("No authorization code found in pasted input");
      return { code: parsed.code, state: parsed.state };
    });

  try {
    if (!server) {
      return await manualPromise;
    }
    const cbPromise = server.waitForCallback(callbackAc.signal).then((cb) => {
      if (cb.error) throw new Error(`OAuth callback returned error: ${cb.error}`);
      if (!cb.code) throw new Error("OAuth callback did not include an authorization code");
      return { code: cb.code, state: cb.state };
    });
    // Prevent unhandled rejection from whichever branch loses or is aborted during cleanup
    manualPromise.catch(() => {});
    cbPromise.catch(() => {});
    const winner = await Promise.race([cbPromise, manualPromise]);
    manualAc.abort();
    callbackAc.abort();
    return winner;
  } finally {
    signal?.removeEventListener("abort", forwardAbort);
    manualAc.abort();
    callbackAc.abort();
    await server?.close();
  }
}
