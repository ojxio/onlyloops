import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseFeishuArgs } from "../src/feishu-cli.js";
import {
  initQrLogin,
  mergeCookies,
  parseCookieString,
  parseSetCookieHeaders,
  pollQrLogin,
  savePersonalCredentialsFile,
  validateAndHydrateCredentials,
} from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("personal-auth (pure TS QR login & cookie import)", () => {
  it("parses Cookie headers, requires session, and preserves '=' inside values", () => {
    expect(() => parseCookieString("foo=bar", "feishu")).toThrow(/session/);
    const cookies = parseCookieString("session=abc==; passport_web_did=did123; swp_csrf_token=csrf1", "feishu");
    expect(cookies).toEqual([
      { name: "session", value: "abc==", domain: ".feishu.cn", path: "/" },
      { name: "passport_web_did", value: "did123", domain: ".feishu.cn", path: "/" },
      { name: "swp_csrf_token", value: "csrf1", domain: ".feishu.cn", path: "/" },
    ]);
  });

  it("merges Set-Cookie headers cleanly", () => {
    const first = parseSetCookieHeaders(["session=old; Domain=.feishu.cn; Path=/", "a=1"], ".feishu.cn");
    const second = parseSetCookieHeaders(["session=new; Domain=.feishu.cn; Path=/", "b=2"], ".feishu.cn");
    const merged = mergeCookies(first, second);
    expect(merged.find((c) => c.name === "session")?.value).toBe("new");
    expect(merged.find((c) => c.name === "a")?.value).toBe("1");
    expect(merged.find((c) => c.name === "b")?.value).toBe("2");
  });

  it("validates ticket, hydrates user_id and app_key, and writes credentials with mode 0600", async () => {
    const cookies = parseCookieString("session=s1; passport_web_did=d1; swp_csrf_token=c1", "feishu");
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("frontier_ticket")) return new Response(JSON.stringify({ ticket: "tk-1" }), { status: 200 });
      if (url.includes("/accounts/web/user")) return new Response(JSON.stringify({ data: { user: { id: "7001001" } } }), { status: 200 });
      if (url.includes("/messenger/")) return new Response('<script>window.x={appKey: "ak-99"}</script>', { status: 200 });
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;

    const creds = await validateAndHydrateCredentials({ cookies, region: "feishu", fetchImpl });
    expect(creds).toMatchObject({ region: "feishu", user_id: "7001001", device_id: "d1", app_key: "ak-99" });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-pauth-"));
    dirs.push(dir);
    const out = path.join(dir, "nested", "creds.json");
    savePersonalCredentialsFile(out, creds);
    expect(fs.statSync(out).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(out, "utf8"))).toMatchObject({ user_id: "7001001" });

    const badFetch = vi.fn(async () => new Response(JSON.stringify({ message: "expired" }), { status: 200 })) as unknown as typeof fetch;
    await expect(validateAndHydrateCredentials({ cookies, region: "feishu", fetchImpl: badFetch })).rejects.toThrow(/expired/);
  });

  it("handles QR init -> waiting -> scanned -> success and cancelled/expired statuses", async () => {
    let pollCount = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/qrlogin/init")) {
        return new Response(JSON.stringify({ code: 0, data: { step_info: { token: "qr-tok-1" } } }), {
          status: 200,
          headers: { "x-flow-key": "fk-1" },
        });
      }
      pollCount++;
      if (pollCount === 1) {
        return new Response(JSON.stringify({ data: { next_step: "qr_login_polling", step_info: { status: 2 } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { next_step: "done", step_info: { status: 0 } } }), {
        status: 200,
        headers: { "set-cookie": "session=live-session; Domain=.feishu.cn; Path=/" },
      });
    }) as unknown as typeof fetch;

    const qr = await initQrLogin({ region: "feishu", fetchImpl });
    expect(qr).toMatchObject({ flowKey: "fk-1", token: "qr-tok-1", qrContent: '{"qrlogin":{"token":"qr-tok-1"}}' });
    const statuses: Array<number | undefined> = [];
    const cookies = await pollQrLogin({
      session: qr,
      intervalMs: 1,
      timeoutMs: 500,
      fetchImpl,
      onStatus: (s) => statuses.push(s),
    });
    expect(statuses).toEqual([2, 0]);
    expect(cookies.find((c) => c.name === "session")?.value).toBe("live-session");

    const expFetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: { next_step: "qr_login_polling", step_info: { status: 5 } } }), { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(pollQrLogin({ session: qr, intervalMs: 1, timeoutMs: 500, fetchImpl: expFetch })).rejects.toThrow(/expired/);
  });

  it("parses personal-login CLI flags and rejects misplaced flags", () => {
    expect(parseFeishuArgs(["personal-login", "--region", "lark", "--cookie-stdin", "--out", "/tmp/c.json", "--json"]))
      .toMatchObject({ command: "personal-login", region: "lark", "cookie-stdin": true, out: "/tmp/c.json", json: true });
    expect(() => parseFeishuArgs(["personal-login", "--region", "bad"])).toThrow(/--region feishu or lark/);
    expect(() => parseFeishuArgs(["groups", "--cookie-stdin"])).toThrow(/Personal login options require/);
  });
});
