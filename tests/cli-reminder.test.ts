import { workspace } from "./fixtures/workspace.js";
import { nodePty } from "./fixtures/pty.js";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { Terminal } from "@xterm/headless";
import { expect, it } from "vitest";

// util-linux script supplies a real PTY so readline emits its cursor movements.
it.runIf(process.platform === "linux")("keeps the update above one usable prompt after terminal redraw", async (t) => {
  const { cwd, env } = workspace(true);
  writeFileSync(path.join(env.ONLYLOOPS_HOME, "update-check.json"), JSON.stringify({ latest: "99.0.1", checkedAt: Date.now() }));
  const terminal = new Terminal({ cols: 100, rows: 24, allowProposedApi: true });
  t.onTestFinished(() => terminal.dispose());
  const pty = nodePty([path.resolve("dist/cli.js")], cwd, { ...env, OPENAI_API_KEY: "offline-test" });
  let beforeInput = "";
  pty.child.stdout.on("data", () => {
    if (!beforeInput && /Update available:.*onlyloops> /s.test(pty.output)) {
      beforeInput = pty.output;
      pty.child.stdin.write("/exit\r");
    }
  });
  const [code] = await pty.closed;
  const { output } = pty;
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
