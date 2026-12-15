import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { SessionTree, findSessionToResume, listSavedSessions } from "../src/modules/tree-session/index.js";

const dirs: string[] = [];
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tree-transaction-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("never publishes a failed rename to another reader or loses a same-size replacement", () => {
  const dir = fixture();
  const a = new SessionTree(dir);
  const base = a.setName("base");
  const b = new SessionTree(dir);
  const seen: unknown[] = [];
  vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
    seen.push(b.getName(), new SessionTree(dir).getName());
    throw new Error("head failure");
  });
  expect(() => a.setName("ghost")).toThrow("head failure");
  const valid = a.setName("valid");
  seen.push(b.getName());
  const next = b.append("user_message", { text: "hello" });
  expect(seen).toEqual(["base", "base", "valid"]);
  expect(new SessionTree(dir).getBranch()).toEqual([base, valid, next]);
});

it.each(["before", "partial", "after", "staged", "committed"])("survives SIGKILL at %s without losing a branch", stage => {
  const dir = fixture();
  const tree = new SessionTree(dir);
  const base = tree.setName("base");
  const sibling = tree.append("assistant_message", { text: "保留分支" });
  tree.checkout(base.id);
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import fs from 'node:fs';
    import {SessionTree} from './src/modules/tree-session/index.ts';
    const tree = new SessionTree(process.argv[1]);
    const stage = process.argv[2];
    const kill = () => process.kill(process.pid, 'SIGKILL');
    const append = fs.appendFileSync;
    fs.appendFileSync = (file, line, ...args) => {
      if (stage === 'before') kill();
      append(file, stage === 'partial' ? line.slice(0, 15) : line, ...args);
      if (stage === 'partial' || stage === 'after') kill();
    };
    const rename = fs.renameSync;
    fs.renameSync = (...args) => {
      if (stage === 'staged') kill();
      rename(...args);
      kill();
    };
    tree.setName('next');
  `, dir, stage], { encoding: "utf8", timeout: 10000 });
  expect(child.signal, child.stderr).toBe("SIGKILL");
  const reader = new SessionTree(dir);
  const name = reader.getName();
  const next = reader.append("user_message", { text: "hello" });
  const saved = new SessionTree(dir);
  expect(name).toBe(stage === "committed" ? "next" : "base");
  expect(saved.getEntry(sibling.id)).toEqual(sibling);
  if (stage === "committed") {
    expect(saved.getBranch()).toEqual([base, expect.objectContaining({ id: next.parentId, data: { name: "next" } }), next]);
  } else expect(saved.getBranch()).toEqual([base, next]);
  expect(saved.allEntries()).toHaveLength(stage === "committed" ? 4 : 3);
  for (const line of fs.readFileSync(tree.filePath, "utf8").trim().split("\n")) JSON.parse(line);
});

it("keeps readers on the committed head and rejects a live competing writer", () => {
  const dir = fixture();
  const tree = new SessionTree(dir);
  tree.setName("base");
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import {SessionTree} from './src/modules/tree-session/index.ts';
      import assert from 'node:assert/strict';
      const other = new SessionTree(process.argv[1]);
      assert.equal(other.getName(), 'base');
      assert.throws(() => other.setName('concurrent'), /write in progress/);
    `, dir], { encoding: "utf8", timeout: 10000 });
    expect(child.status, child.stderr).toBe(0);
    rename(from, to);
  });
  const committed = tree.setName("valid");
  const reopened = new SessionTree(dir);
  expect(reopened.getName()).toBe("valid");
  expect(reopened.append("user_message", { text: "next" }).parentId).toBe(committed.id);
});

it("refreshes an unknown head even when the committed log size matches", () => {
  const dir = fixture();
  const tree = new SessionTree(dir);
  const old = tree.setName("first");
  const replacement = { ...old, id: "e_deadbeef", data: { name: "other" } };
  fs.writeFileSync(tree.filePath, JSON.stringify(replacement) + "\n");
  const head = JSON.parse(fs.readFileSync(tree.headPath, "utf8"));
  fs.writeFileSync(tree.headPath, JSON.stringify({ ...head, headId: replacement.id }));
  expect(tree.getName()).toBe("other");
  expect(tree.append("user_message", { text: "hello" }).parentId).toBe(replacement.id);
});

it("migrates a legacy checkout without counting sibling branches as abandoned writes", () => {
  const dir = fixture();
  const tree = new SessionTree(dir);
  const parent = tree.setName("original");
  const sibling = tree.append("user_message", { text: "other" });
  fs.writeFileSync(tree.headPath, JSON.stringify({ sessionId: tree.sessionId, headId: parent.id }));
  const live = new SessionTree(dir);
  const title = live.setName("renamed");
  expect(title.parentId).toBe(parent.id);
  expect(new SessionTree(dir).allEntries()).toEqual([parent, sibling, title]);
});

it.each(["", '\n{"id":"e_'])("separates a legacy last row from the first append (%j)", tail => {
  const dir = fixture();
  const a = new SessionTree(dir);
  const base = a.setName("基础");
  const sibling = a.append("user_message", { text: "sibling" });
  fs.writeFileSync(a.headPath, JSON.stringify({ headId: base.id }));
  fs.writeFileSync(a.filePath, fs.readFileSync(a.filePath, "utf8").trimEnd() + tail);
  const title = new SessionTree(dir).setName("新标题");
  const reopened = new SessionTree(dir);
  expect(reopened.getName()).toBe("新标题");
  expect(reopened.getEntry(sibling.id)).toEqual(sibling);
  const next = reopened.append("user_message", { text: "ok" });
  expect(new SessionTree(dir).getBranch()).toEqual([base, title, next]);
  expect(JSON.parse(fs.readFileSync(a.headPath, "utf8")).committedBytes).toBe(fs.statSync(a.filePath).size);
});

it("isolates a torn head when listing and resuming other sessions", () => {
  const root = fixture();
  const old = new SessionTree(path.join(root, "old"));
  old.setName("old");
  fs.writeFileSync(old.headPath, "");
  new SessionTree(path.join(root, "good")).setName("healthy");
  expect(findSessionToResume(root, { query: "good" })?.name).toBe("healthy");
  expect(listSavedSessions(root).map(s => s.sessionId)).toEqual(["good"]);
  expect(() => new SessionTree(old.sessionDir)).toThrow();
});
