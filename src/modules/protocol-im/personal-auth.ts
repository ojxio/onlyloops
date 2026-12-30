import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildCookieHeader, type PersonalCookieEntry, type PersonalGatewayCredentials } from "./personal-gateway-transport.js";

export type PersonalRegion = "feishu" | "lark";

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

export function regionDomain(region: PersonalRegion): string {
  return region === "lark" ? "larksuite.com" : "feishu.cn";
}

export function regionUrls(region: PersonalRegion) {
  const domain = regionDomain(region);
  const apiHost = `https://internal-api-lark-api.${domain}`;
  const webOrigin = `https://open-dev.${domain}`;
  const accountsOrigin = `https://accounts.${domain}`;
  return {
    domain,
    apiHost,
    webOrigin,
    accountsOrigin,
    ticketUrl: `https://login.${domain}/suite/passport/frontier_ticket/`,
    userInfoUrl: `${apiHost}/accounts/web/user`,
    messengerUrl: `${webOrigin}/messenger/`,
    qrRedirectUri: `${webOrigin}/next/messenger`,
    qrInitUrl: `${accountsOrigin}/accounts/qrlogin/init`,
    qrPollUrl: `${accountsOrigin}/accounts/qrlogin/polling`,
  };
}

/**
 * Parse a browser `Cookie` header string into domain-scoped cookie entries.
 * Requires the `session` cookie to be present; never echoes cookie values in errors.
 */
export function parseCookieString(raw: string, region: PersonalRegion): PersonalCookieEntry[] {
  const trimmed = raw.trim();
  if (trimmed.includes("\r") || trimmed.includes("\n")) {
    throw new Error("Cookie header must be a single line without CR/LF characters.");
  }
  const stripped = trimmed.replace(/^cookie:\s*/i, "");
  const domain = `.${regionDomain(region)}`;
  const byName = new Map<string, string>();
  for (const part of stripped.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && value) byName.set(name, value);
  }
  if (!byName.has("session")) {
    throw new Error("Cookie header is missing required 'session' cookie.");
  }
  return [...byName.entries()].map(([name, value]) => ({
    name,
    value,
    domain,
    path: "/",
  }));
}

export function parseSetCookieHeaders(
  setCookies: ReadonlyArray<string>,
  defaultDomain: string,
): PersonalCookieEntry[] {
  const out: PersonalCookieEntry[] = [];
  for (const header of setCookies) {
    const parts = header.split(";");
    const first = parts[0] ?? "";
    const eq = first.indexOf("=");
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name) continue;
    let domain = defaultDomain;
    let cookiePath = "/";
    for (const attr of parts.slice(1)) {
      const aEq = attr.indexOf("=");
      const key = (aEq >= 0 ? attr.slice(0, aEq) : attr).trim().toLowerCase();
      const val = aEq >= 0 ? attr.slice(aEq + 1).trim() : "";
      if (key === "domain" && val) domain = val.toLowerCase();
      else if (key === "path" && val) cookiePath = val;
    }
    out.push({ name, value, domain, path: cookiePath });
  }
  return out;
}

export function mergeCookies(
  existing: ReadonlyArray<PersonalCookieEntry>,
  incoming: ReadonlyArray<PersonalCookieEntry>,
): PersonalCookieEntry[] {
  const map = new Map<string, PersonalCookieEntry>();
  const keyOf = (c: PersonalCookieEntry) => `${c.name}\0${c.domain}\0${c.path ?? "/"}`;
  for (const c of existing) map.set(keyOf(c), c);
  for (const c of incoming) map.set(keyOf(c), c);
  return [...map.values()];
}

function cookiePairHeader(cookies: ReadonlyArray<PersonalCookieEntry>): string {
  const byName = new Map<string, string>();
  for (const c of cookies) byName.set(c.name, c.value);
  return [...byName.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function getSetCookies(res: Response): string[] {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function cookieValue(cookies: ReadonlyArray<PersonalCookieEntry>, name: string): string {
  return cookies.find((c) => c.name === name)?.value ?? "";
}

/**
 * Validate cookies via frontier_ticket, fetch numeric `user_id` from
 * `/accounts/web/user`, and opportunistically capture `appKey` from `/messenger/`.
 */
export async function validateAndHydrateCredentials(input: {
  cookies: PersonalCookieEntry[];
  region: PersonalRegion;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<PersonalGatewayCredentials> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 15_000;
  const urls = regionUrls(input.region);
  const deviceId = cookieValue(input.cookies, "passport_web_did");
  const csrf = cookieValue(input.cookies, "swp_csrf_token");
  const ticketUrl = `${urls.ticketUrl}?local_device_id=${encodeURIComponent(deviceId)}`;

  const ticketRes = await fetchImpl(
    ticketUrl,
    {
      method: "GET",
      headers: { "user-agent": DEFAULT_USER_AGENT, cookie: buildCookieHeader(input.cookies, ticketUrl) },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  if (!ticketRes.ok) {
    throw new Error(`Personal credential check failed (HTTP ${ticketRes.status}).`);
  }
  const ticketJson = (await ticketRes.json()) as { ticket?: unknown; message?: unknown };
  if (typeof ticketJson.ticket !== "string" || !ticketJson.ticket) {
    const reason = typeof ticketJson.message === "string" ? ticketJson.message : "missing ticket";
    throw new Error(`Personal session invalid or expired: ${reason}`);
  }

  const userUrl = `${urls.userInfoUrl}?app_id=12&_t=${Date.now()}`;
  const userRes = await fetchImpl(userUrl, {
    method: "GET",
    headers: {
      "user-agent": DEFAULT_USER_AGENT,
      cookie: buildCookieHeader(input.cookies, userUrl),
      "x-app-id": "12",
      "x-api-version": "1.0.8",
      "x-csrf-token": csrf,
      "x-device-info": "platform=websdk",
      "x-lgw-os-type": "1",
      "x-lgw-terminal-type": "2",
      origin: urls.webOrigin,
      referer: `${urls.webOrigin}/`,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!userRes.ok) {
    throw new Error(`Failed to fetch personal account profile (HTTP ${userRes.status}).`);
  }
  const userJson = (await userRes.json()) as { data?: { user?: { id?: unknown } } };
  const userId =
    userJson.data?.user?.id !== undefined ? String(userJson.data.user.id).trim() : "";
  if (!userId || !/^\d+$/.test(userId)) {
    throw new Error("Personal account profile did not return a numeric user_id.");
  }

  let appKey: string | undefined;
  try {
    const pageRes = await fetchImpl(urls.messengerUrl, {
      method: "GET",
      headers: { "user-agent": DEFAULT_USER_AGENT, cookie: buildCookieHeader(input.cookies, urls.messengerUrl) },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (pageRes.ok) {
      const html = await pageRes.text();
      const match = /appKey:\s*"([^"]+)"/.exec(html);
      if (match?.[1]) appKey = match[1];
    }
  } catch {
    // appKey is optional for HTTP gateway sends.
  }

  return {
    region: input.region,
    user_id: userId,
    ...(deviceId ? { device_id: deviceId } : {}),
    ...(appKey ? { app_key: appKey } : {}),
    cookies: [...input.cookies],
  };
}

/** Atomically persist personal credentials with mode `0600`. */
export function savePersonalCredentialsFile(
  filePath: string,
  creds: PersonalGatewayCredentials,
): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(creds, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Ignore unsupported filesystems.
    }
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Preserve original write error.
    }
    throw error;
  }
}

export interface QrLoginSession {
  region: PersonalRegion;
  flowKey: string;
  token: string;
  qrContent: string;
  cookies: PersonalCookieEntry[];
}

export async function initQrLogin(input: {
  region: PersonalRegion;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<QrLoginSession> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 15_000;
  const urls = regionUrls(input.region);
  const res = await fetchImpl(urls.qrInitUrl, {
    method: "POST",
    headers: {
      "user-agent": DEFAULT_USER_AGENT,
      "content-type": "application/json",
      "x-app-id": "1",
      "x-api-version": "1.0.8",
      "x-device-info": "platform=websdk",
      "x-terminal-type": "2",
      origin: urls.accountsOrigin,
      referer: `${urls.accountsOrigin}/accounts/page/login?app_id=1`,
    },
    body: JSON.stringify({ redirect_uri: urls.qrRedirectUri }),
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`QR login init failed (HTTP ${res.status}).`);
  }
  const json = (await res.json()) as {
    code?: number;
    data?: { step_info?: { token?: unknown } };
  };
  const token =
    typeof json.data?.step_info?.token === "string" ? json.data.step_info.token : "";
  if (json.code !== 0 || !token) {
    throw new Error(`QR login init rejected (code=${String(json.code)}).`);
  }
  const flowKey = (res.headers.get("x-flow-key") ?? "").trim();
  if (!flowKey) {
    throw new Error("QR login init response is missing x-flow-key.");
  }
  const cookies = parseSetCookieHeaders(getSetCookies(res), `.${urls.domain}`);
  return {
    region: input.region,
    flowKey,
    token,
    qrContent: JSON.stringify({ qrlogin: { token } }),
    cookies,
  };
}

export async function pollQrLogin(input: {
  session: QrLoginSession;
  timeoutMs?: number;
  intervalMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onStatus?: (status: number | undefined, nextStep: string | undefined) => void;
}): Promise<PersonalCookieEntry[]> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const urls = regionUrls(input.session.region);
  const deadline = Date.now() + (input.timeoutMs ?? 180_000);
  const intervalMs = input.intervalMs ?? 2_000;
  let cookies = [...input.session.cookies];
  let lastStatus: number | undefined;

  while (Date.now() < deadline) {
    input.signal?.throwIfAborted();
    const res = await fetchImpl(urls.qrPollUrl, {
      method: "POST",
      headers: {
        "user-agent": DEFAULT_USER_AGENT,
        "content-type": "application/json",
        "x-app-id": "1",
        "x-api-version": "1.0.8",
        "x-device-info": "platform=websdk",
        "x-terminal-type": "2",
        "x-flow-key": input.session.flowKey,
        cookie: cookiePairHeader(cookies),
        origin: urls.accountsOrigin,
        referer: `${urls.accountsOrigin}/accounts/page/login?app_id=1`,
      },
      body: "{}",
      redirect: "manual",
      signal: input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`QR login polling failed (HTTP ${res.status}).`);
    }
    const incoming = parseSetCookieHeaders(getSetCookies(res), `.${urls.domain}`);
    if (incoming.length) cookies = mergeCookies(cookies, incoming);

    const json = (await res.json()) as {
      code?: number;
      message?: string;
      data?: { next_step?: string; step_info?: { status?: number } };
    };
    if (json.code !== undefined && json.code !== 0) {
      const detail = typeof json.message === "string" && json.message ? `: ${json.message}` : "";
      throw new Error(`QR login polling failed (code=${json.code})${detail}`);
    }
    const nextStep = json.data?.next_step;
    const status = json.data?.step_info?.status;
    if (status !== lastStatus) {
      input.onStatus?.(status, nextStep);
      lastStatus = status;
    }
    if (status === 3) throw new Error("QR login cancelled on mobile.");
    if (status === 4) throw new Error("QR login failed on server.");
    if (status === 5) throw new Error("QR login expired.");
    if (cookieValue(cookies, "session")) {
      return cookies;
    }
    if (nextStep && nextStep !== "qr_login_polling") {
      throw new Error(
        `QR login stopped at step "${nextStep}" without a session cookie (for 2FA or multi-tenant selection, retry with --cookie-stdin).`,
      );
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(input.signal!.reason ?? new Error("Aborted"));
      };
      const timer = setTimeout(() => {
        input.signal?.removeEventListener("abort", onAbort);
        resolve();
      }, intervalMs);
      input.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  throw new Error("QR login timed out.");
}
