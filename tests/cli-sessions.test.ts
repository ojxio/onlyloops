import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, it } from "vitest";

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-page-")); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function run(args: string[], exit = 0) {
  const result = spawnSync(process.execPath, [path.resolve("dist/cli.js"), ...args, ...(args.includes("--json") ? [] : ["--json"])], {
    cwd: home, encoding: "utf8", timeout: 5000, env: { ...process.env, HOME: home, ONLYLOOPS_HOME: home },
  });
  expect(result.status, result.stderr + result.stdout).toBe(exit);
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  const envelope = JSON.parse(result.stdout);
  expect(envelope).toMatchObject({ event: "result", schema_version: 1, ok: !exit, exit_code: exit });
  return envelope;
}

function fixture(root: string, id: string, cwd = home) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const rows = [{ id: "a", type: "session_meta", data: { cwd } },
    { id: "b", type: "user_message", data: { text: "你好\n\n" + "🙂".repeat(1000) + "tail" } }];
  fs.writeFileSync(path.join(dir, "session.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));
  return dir;
}

it("paginates filtered sessions with bounded Unicode previews and opt-in full records", () => {
  const root = path.join(home, "sessions");
  for (let i = 0; i < 11; i++) fixture(root, `s${i}`);
  fixture(root, "different", "/elsewhere");
  const args = ["sessions", "--cwd", home];
  const first = run(args);
  expect(first.data).toMatchObject({ sessions_dir: root, total: 11, next_cursor: "c10" });
  expect(first.data.items).toHaveLength(10);
  const item = first.data.items[0];
  expect(item.preview).toEqual("你好 " + "🙂".repeat(117));
  expect(item.session_file).toBe(`${item.session_id}/session.jsonl`);
  expect(item.transcript_file).toBe(`${item.session_id}/transcript.json`);
  expect(JSON.stringify(first)).not.toContain("tail");
  expect(first.next_commands[0]).toContain("--cwd");
  const last = run([...args, "--cursor", first.data.next_cursor]).data;
  expect(last.next_cursor).toBeNull();
  expect(last.items).toHaveLength(1);
  expect(first.data.items).not.toContainEqual(last.items[0]);
  expect(run([...args, "--limit", "1", "--full"]).data.items[0].firstPrompt).toContain("tail");
});

it("uses a single configured or explicit root without following links or writing metadata", () => {
  const root = path.join(home, "feishu", "cli_bot", "sessions");
  const outside = fixture(path.join(home, "sessions"), "personal");
  const inside = fixture(root, "bot");
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ sessionsDir: root }));
  fs.symlinkSync(outside, path.join(root, "link"));
  fs.mkdirSync(path.join(root, "linked-file"));
  fs.symlinkSync(path.join(outside, "session.jsonl"), path.join(root, "linked-file", "session.jsonl"));
  expect(run(["sessions"]).data).toMatchObject({ sessions_dir: root, total: 1, items: [{ session_id: "bot" }] });
  expect(fs.readdirSync(inside)).toEqual(["session.jsonl"]);
  expect(run(["sessions", "--sessions-dir", "empty"]).data.total).toBe(0);
});

it.each([["--limit", "0"], ["--limit", "101"], ["--limit"], ["--cursor", "oops"], ["--cwd"], ["--sessions-dir"]])(
  "rejects invalid pagination or scope %s %s", (...args) => {
    expect(run(["sessions", ...args], 2)).toMatchObject({ state: "usage", code: "usage_error", next_commands: ["onlyloops sessions --help"] });
  });

it("discovers commands without starting setup", () => {
  for (const command of [[], ["init"], ["login"], ["feishu"], ["sessions"]]) {
    const { data } = run([...command, "--help"]);
    expect(data.exit_codes[6]).toBe("conflict");
    if (command[0] === "feishu") expect(data.flags[0]).toBe("--app-id");
    if (command[0] === "sessions") expect(data.flags).toEqual(["--limit", "--cursor", "--cwd", "--sessions-dir", "--json", "--full"]);
  }
  expect(fs.readdirSync(home)).toEqual([]);
});

it("filters the invocation project's store even when the target cwd configures another store", () => {
  const other = path.join(home, "B");
  const root = path.join(home, "history");
  for (const project of [home, other]) {
    fs.mkdirSync(path.join(project, ".onlyloops"), { recursive: true });
    fs.writeFileSync(path.join(project, ".onlyloops", "settings.json"), JSON.stringify({ sessionsDir: path.join(project, "history") }));
  }
  for (let i = 0; i < 13; i++) fixture(root, `local-${i}`, other);
  fixture(root, "filtered-out");
  fixture(path.join(other, "history"), "foreign", other);
  for (const mode of [[], ["--full"]]) {
    const args = ["sessions", "--cwd", "B", ...mode];
    const first = run(args);
    expect(first.data).toMatchObject({ sessions_dir: root, total: 13, next_cursor: "c10" });
    expect(first.data.items).toHaveLength(10);
    expect(first.data.search).toContain(`'${root}'`);
    expect(first.next_commands[0]).toContain(`--sessions-dir '${root}' --cwd '${fs.realpathSync(other)}'`);
    expect(first.next_commands[0].includes("--full")).toBe(!!mode.length);
    expect(run([...args, "--cursor", first.data.next_cursor]).data.items).toHaveLength(3);
  }
});

it.each(["-m", "-s", "-p", "--image", "--extension", "-i", "-e"])("rejects %s regardless of JSON flag order", flag => {
  for (const args of [["sessions", "--json", flag], ["sessions", flag, "--json"], ["--json", "sessions", flag]]) {
    expect(run(args, 2)).toMatchObject({ state: "usage", code: "usage_error", next_commands: ["onlyloops sessions --help"] });
  }
});

it("matches cwd aliases, physical paths and dot without changing the saved cwd", () => {
  const alias = path.join(home, "alias");
  fs.symlinkSync(home, alias, "dir");
  const root = path.join(home, "sessions");
  fixture(root, "via-alias", alias);
  const physical = fs.realpathSync(home);
  fixture(root, "via-real", physical);
  for (const cwd of [alias, physical, "."]) {
    const { data } = run(["sessions", "--cwd", cwd]);
    expect(data.total).toBe(2);
    expect(data.items.map((item: { cwd: string }) => item.cwd).sort()).toEqual([alias, physical].sort());
  }
  fs.unlinkSync(alias);
  expect(run(["sessions", "--cwd", alias, "--full"]).data).toMatchObject({
    total: 1, items: [{ sessionId: "via-alias", cwd: alias }],
  });
});
