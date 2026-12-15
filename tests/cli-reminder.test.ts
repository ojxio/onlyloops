import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { Terminal } from "@xterm/headless";
import { expect, it } from "vitest";

// util-linux script supplies a real PTY so readline emits its cursor movements.
it.runIf(process.platform === "linux")("keeps the update above one usable prompt after terminal redraw", async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "fl-reminder-"));
  t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(path.join(home, "update-check.json"), JSON.stringify({ latest: "99.0.1", checkedAt: Date.now() }));
  const terminal = new Terminal({ cols: 100, rows: 24, allowProposedApi: true });
  t.onTestFinished(() => terminal.dispose());
  const child = spawn("script", ["-qec", "stty cols 100 rows 24; exec node --import tsx src/cli.ts", "/dev/null"], {
    env: { PATH: process.env.PATH, HOME: home, ONLYLOOPS_HOME: home, OPENAI_API_KEY: "offline-test", TERM: "xterm" },
    timeout: 7000,
  });
  t.onTestFinished(() => { child.kill(); });
  let output = "";
  let beforeInput = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
    if (!beforeInput && /Update available:.*onlyloops> /s.test(output)) {
      beforeInput = output;
      child.stdin.write("/exit\r");
    }
  });
  const [code] = await once(child, "close");
  expect(code, output).toBe(0);
  await new Promise<void>(resolve => terminal.write(beforeInput, resolve));
  const screen = terminal.buffer.active;
  const lines = Array.from({ length: terminal.rows }, (_, row) => screen.getLine(screen.viewportY + row)?.translateToString(true));
  expect(lines.filter(Boolean).slice(-2)).toEqual([
    expect.stringMatching(/^Update available: .* -> 99\.0\.1\. Run onlyloops upgrade\.$/),
    "onlyloops> ",
  ]);
  expect(lines.filter(line => line?.includes("onlyloops>"))).toHaveLength(1);
  expect(lines[screen.cursorY]).toBe("onlyloops> ");
  expect(screen.cursorX).toBe("onlyloops> ".length);
  expect(output.slice(beforeInput.length)).toContain("/exit");
});
