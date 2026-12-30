import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseFeishuArgs } from "../src/feishu-cli.js";
import { encodeQrMatrix, renderTerminalQr } from "../src/modules/protocol-im/qr-terminal.js";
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

describe("PR #49 review regressions", () => {
  it("strips Cookie: prefix, rejects CR/LF, and normalizes Set-Cookie domain case", () => {
    const parsed = parseCookieString("Cookie: session=ok; passport_web_did=d1\n", "feishu");
    expect(parsed[0]).toEqual({ name: "session", value: "ok", domain: ".feishu.cn", path: "/" });
    expect(parseCookieString("session=ok; a=1\r\n", "feishu")[0]?.value).toBe("ok");
    expect(() => parseCookieString("session=ok\r\nx-evil=1", "feishu")).toThrow(/CR\/LF/);
    expect(() => parseCookieString("session=ok\na=1", "feishu")).toThrow(/CR\/LF/);
    const set = parseSetCookieHeaders(["session=v; Domain=.FEISHU.CN; Path=/"], ".feishu.cn");
    expect(set[0]?.domain).toBe(".feishu.cn");
  });

  it("rejects missing x-flow-key, non-200 polls, code=4402, and intermediate next_step without session", async () => {
    const noFlow = vi.fn(async () =>
      new Response(JSON.stringify({ code: 0, data: { step_info: { token: "t1" } } }), { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(initQrLogin({ region: "feishu", fetchImpl: noFlow })).rejects.toThrow(/x-flow-key/);

    const session = { region: "feishu" as const, flowKey: "fk", token: "t1", qrContent: '{"qrlogin":{"token":"t1"}}', cookies: [] };
    const code4402 = vi.fn(async () =>
      new Response(JSON.stringify({ code: 4402, message: "invalid flow" }), { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(pollQrLogin({ session, intervalMs: 1, timeoutMs: 200, fetchImpl: code4402 })).rejects.toThrow(/code=4402/);

    const html502 = vi.fn(async () => new Response("<html>Bad Gateway</html>", { status: 502 })) as unknown as typeof fetch;
    await expect(pollQrLogin({ session, intervalMs: 1, timeoutMs: 200, fetchImpl: html502 })).rejects.toThrow(/HTTP 502/);

    const step2fa = vi.fn(async () =>
      new Response(JSON.stringify({ code: 0, data: { next_step: "verify_2fa", step_info: { status: 0 } } }), { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(pollQrLogin({ session, intervalMs: 1, timeoutMs: 200, fetchImpl: step2fa })).rejects.toThrow(/verify_2fa/);
  });

  it("encodes valid QR matrix (V4-L for 58-byte login payload) and renders half-block terminal output", () => {
    const payload = '{"qrlogin":{"token":"12345678-1234-1234-1234-1234567890ab"}}';
    const matrix = encodeQrMatrix(payload);
    expect(matrix.length).toBe(33); // Version 4 = 33x33
    // Verify top-left finder pattern border & center.
    expect(matrix[0]!.slice(0, 7)).toEqual([true, true, true, true, true, true, true]);
    expect(matrix[3]![3]).toBe(true);
    expect(matrix[1]![1]).toBe(false);
    // Verify timing pattern alternation.
    expect(matrix[6]!.slice(8, 13)).toEqual([true, false, true, false, true]);
    const rendered = renderTerminalQr(payload);
    expect(rendered).toContain("▀");
    expect(rendered).toContain("▄");
    expect(rendered).toContain("█");
  });

  it("keeps polling alive when event loop has no other ref'd handle (no timer.unref)", async () => {
    const { spawnSync } = await import("node:child_process");
    const script = [
      'import { pollQrLogin } from "./dist/index.js";',
      'let calls = 0;',
      'const fetchImpl = async () => {',
      '  calls++;',
      '  if (calls < 2) return new Response(JSON.stringify({ code: 0, data: { next_step: "qr_login_polling", step_info: { status: 1 } } }), { status: 200 });',
      '  return new Response(JSON.stringify({ code: 0, data: { next_step: "done", step_info: { status: 0 } } }), { status: 200, headers: { "set-cookie": "session=ok; Domain=.feishu.cn; Path=/" } });',
      '};',
      'const cookies = await pollQrLogin({ session: { region: "feishu", flowKey: "fk", token: "t", qrContent: "q", cookies: [] }, intervalMs: 50, timeoutMs: 2000, fetchImpl });',
      'if (calls !== 2 || !cookies.some(c => c.name === "session")) process.exit(2);',
      'console.log("POLLED_OK:" + calls);',
    ].join("\n");
    const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), encoding: "utf8", timeout: 5000 });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("POLLED_OK:2");
  });

  it("runs personal-login --cookie-stdin without lark-cli on PATH and reports CliError on failure", async () => {
    const { spawnSync } = await import("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-no-lark-"));
    dirs.push(dir);
    const res = spawnSync(
      process.execPath,
      ["dist/cli.js", "feishu", "personal-login", "--cookie-stdin", "--out", path.join(dir, "c.json"), "--json"],
      {
        cwd: process.cwd(),
        input: "foo=bar\n",
        encoding: "utf8",
        env: { ...process.env, PATH: path.dirname(process.execPath), ONLYLOOPS_HOME: dir },
        timeout: 5000,
      },
    );
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout.trim());
    expect(parsed.error?.code ?? parsed.code).toBe("personal_login_failed");
    expect(JSON.stringify(parsed)).toContain("missing required 'session' cookie");
  });
});
