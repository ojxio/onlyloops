import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TranscriptStore } from "../src/core/transcript.js";
import { SessionTree, findSessionToResume, listSavedSessions } from "../src/modules/tree-session/index.js";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("TranscriptStore self-edit & rollback", () => {
  it("adopts model edits to transcript.json while preserving mid-turn tail items", () => {
    const dir = tmpDir("onlyloops-tx-");
    const store = new TranscriptStore(dir);
    store.append({ type: "message", role: "user", content: "find bug" });
    store.append({ type: "function_call", call_id: "c1", name: "bash", arguments: '{"command":"ls"}' });
    store.append({ type: "function_call_output", call_id: "c1", output: "HUGE_OUTPUT".repeat(500) });
    store.save(true);

    // Mid-turn tail appended in memory before model edits transcript.json
    store.append({ type: "function_call", call_id: "c2", name: "bash", arguments: '{"command":"prune"}' });

    // Simulate model pruning c1 from transcript.json via bash
    fs.writeFileSync(
      store.transcriptPath,
      JSON.stringify({ items: [{ type: "message", role: "user", content: "find bug (summary: c1 pruned)" }] }, null, 2),
      "utf-8",
    );

    const adoption = store.adoptIfEdited(2, "after_tool");
    expect(adoption.changed).toBe(true);
    expect(adoption.adopted).toBe(true);
    expect(adoption.record?.itemsBefore).toBe(3);
    expect(adoption.record?.itemsAfter).toBe(1);
    expect(adoption.record?.bytesSaved).toBeGreaterThan(4000);
    expect(adoption.record?.removedCallIds).toEqual(["c1"]);
    // Mid-turn tail (c2) must still be preserved after edited items
    expect(store.getItems()).toHaveLength(2);
    expect(store.getItems()[1]?.type).toBe("function_call");
  });

  it("rejects malformed edits without crashing and supports rollback to last_good", () => {
    const dir = tmpDir("onlyloops-tx-rb-");
    const store = new TranscriptStore(dir);
    store.append({ type: "message", role: "user", content: "initial" });
    store.save(true);

    // Write invalid JSON
    fs.writeFileSync(store.transcriptPath, "{ broken json", "utf-8");
    const bad = store.adoptIfEdited(1, "before_call");
    expect(bad.changed).toBe(true);
    expect(bad.adopted).toBe(false);
    expect(bad.error).toContain("invalid");
    expect(store.getItems()).toHaveLength(1);

    // Write structurally valid edit that gets rejected by upstream API -> rollback
    fs.writeFileSync(
      store.transcriptPath,
      JSON.stringify({ items: [{ type: "message", role: "user", content: "edited prompt" }] }),
      "utf-8",
    );
    const adopted = store.adoptIfEdited(2, "before_call");
    expect(adopted.adopted).toBe(true);
    expect(store.isEditPending()).toBe(true);

    const rolledBack = store.rollbackToLastGood("400 invalid request");
    expect(rolledBack).toBe(true);
    expect(store.isEditPending()).toBe(false);
    expect(store.getItems()[0]).toEqual({ type: "message", role: "user", content: "initial" });
    expect(store.getItems()[1]?.type).toBe("message");
  });

  it("rejects unpaired function_call or function_call_output edits locally before API call", () => {
    const dir = tmpDir("onlyloops-tx-pair-");
    const store = new TranscriptStore(dir);
    store.append({ type: "message", role: "user", content: "check" });
    store.append({ type: "function_call", call_id: "c1", name: "bash", arguments: '{"command":"ls"}' });
    store.append({ type: "function_call_output", call_id: "c1", output: "ok" });
    store.save(true);

    // Orphan function_call_output (call removed, output left behind)
    fs.writeFileSync(
      store.transcriptPath,
      JSON.stringify({
        items: [
          { type: "message", role: "user", content: "check" },
          { type: "function_call_output", call_id: "c1", output: "ok" },
        ],
      }),
      "utf-8",
    );
    const orphanOut = store.adoptIfEdited(1, "before_call");
    expect(orphanOut.changed).toBe(true);
    expect(orphanOut.adopted).toBe(false);
    expect(orphanOut.error).toContain("unmatched function_call_output");
    expect(store.getItems()).toHaveLength(3);

    // Orphan function_call (output removed, call left behind)
    fs.writeFileSync(
      store.transcriptPath,
      JSON.stringify({
        items: [
          { type: "message", role: "user", content: "check" },
          { type: "function_call", call_id: "c1", name: "bash", arguments: '{"command":"ls"}' },
        ],
      }),
      "utf-8",
    );
    const orphanCall = store.adoptIfEdited(2, "before_call");
    expect(orphanCall.changed).toBe(true);
    expect(orphanCall.adopted).toBe(false);
    expect(orphanCall.error).toContain("missing function_call_output");
    expect(store.getItems()).toHaveLength(3);

    // Interleaved message splitting a call/output pair
    fs.writeFileSync(
      store.transcriptPath,
      JSON.stringify({
        items: [
          { type: "function_call", call_id: "c1", name: "bash", arguments: '{"command":"ls"}' },
          { type: "message", role: "assistant", content: "interleaved" },
          { type: "function_call_output", call_id: "c1", output: "ok" },
        ],
      }),
      "utf-8",
    );
    const splitPair = store.adoptIfEdited(3, "before_call");
    expect(splitPair.changed).toBe(true);
    expect(splitPair.adopted).toBe(false);
    expect(splitPair.error).toContain("appears before function_call_output");
    expect(store.getItems()).toHaveLength(3);

    // Multi-call paired batch is accepted
    fs.writeFileSync(
      store.transcriptPath,
      JSON.stringify({
        items: [
          { type: "message", role: "user", content: "check" },
          { type: "function_call", call_id: "c1", name: "bash", arguments: '{"command":"ls"}' },
          { type: "function_call", call_id: "c2", name: "bash", arguments: '{"command":"pwd"}' },
          { type: "function_call_output", call_id: "c2", output: "/tmp" },
          { type: "function_call_output", call_id: "c1", output: "ok" },
        ],
      }),
      "utf-8",
    );
    const paired = store.adoptIfEdited(4, "before_call");
    expect(paired.changed).toBe(true);
    expect(paired.adopted).toBe(true);
    expect(store.getItems()).toHaveLength(5);
  });
});

describe("SessionTree (Pi-style JSONL tree sessions)", () => {
  it("supports non-destructive branching via checkout() and isolated fork()", () => {
    const dir = tmpDir("onlyloops-tree-");
    const tree = new SessionTree(dir, "s1");

    const root = tree.append("user_message", { text: "solve task" });
    const branchA = tree.append("assistant_message", { text: "plan A" });
    tree.append("tool_call", { callId: "c1", name: "bash", arguments: '{"command":"echo A"}' });

    // Checkout root to explore branch B without losing branch A
    tree.checkout(root.id);
    const branchB = tree.append("assistant_message", { text: "plan B" });

    expect(tree.allEntries()).toHaveLength(4);
    expect(tree.getBranch(branchA.id).map((e) => e.id)).toEqual([root.id, branchA.id]);
    expect(tree.getBranch(branchB.id).map((e) => e.id)).toEqual([root.id, branchB.id]);

    const rebuilt = tree.rebuildTranscript();
    expect(rebuilt).toEqual([
      { type: "message", role: "user", content: "solve task" },
      { type: "message", role: "assistant", content: "plan B" },
    ]);

    const ascii = tree.renderTree();
    expect(ascii).toContain("*HEAD*");
    expect(ascii).toContain("plan A");
    expect(ascii).toContain("plan B");

    // Fork branch B into a brand new session directory
    const forkDir = tmpDir("onlyloops-fork-");
    const forked = tree.fork(forkDir);
    expect(forked.allEntries()).toHaveLength(2);
    expect(forked.rebuildTranscript()).toEqual(rebuilt);
  });

  it("supports session naming, labels, branch summaries on checkout, Markdown export, and -c/-r resume lookup", () => {
    const sessionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-resume-"));
    try {
      const s1Dir = path.join(sessionsRoot, "fl_alpha_001");
      const s2Dir = path.join(sessionsRoot, "fl_beta_002");
      const t1 = new SessionTree(s1Dir, "fl_alpha_001");
      t1.append("session_meta", { cwd: "/repo/one", sessionId: "fl_alpha_001" });
      const u1 = t1.append("user_message", { text: "Investigate auth timeout" });
      t1.append("assistant_message", { text: "Checked auth middleware.", model: "gpt-5" });
      t1.setName("Auth Debugging");
      t1.setLabel("checkpoint-1");
      t1.checkout(u1.id, "Abandoned middleware path; switching to token refresh.");
      const md = t1.exportMarkdown();
      expect(md).toContain("Auth Debugging");
      expect(md).toContain("Investigate auth timeout");
      expect(md).toContain("Abandoned middleware path");
      expect(t1.getLabels()).toHaveLength(1);
      expect(t1.getLabels()[0]?.label).toBe("checkpoint-1");

      const t2 = new SessionTree(s2Dir, "fl_beta_002");
      t2.append("session_meta", { cwd: "/repo/two", sessionId: "fl_beta_002" });
      t2.append("user_message", { text: "Refactor billing pipeline" });
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(path.join(s2Dir, "session.jsonl"), future, future);

      const saved = listSavedSessions(sessionsRoot);
      expect(saved.map((s) => s.sessionId)).toEqual(["fl_beta_002", "fl_alpha_001"]);
      expect(saved[1]?.name).toBe("Auth Debugging");
      expect(saved[1]?.cwd).toBe("/repo/one");

      expect(findSessionToResume(sessionsRoot, { cwd: "/repo/one", continueLatest: true })?.sessionId).toBe("fl_alpha_001");
      expect(findSessionToResume(sessionsRoot, { cwd: "/repo/unknown", continueLatest: true })).toBeUndefined();

      expect(findSessionToResume(sessionsRoot, { query: "fl_alpha" })?.sessionId).toBe("fl_alpha_001");
      expect(findSessionToResume(sessionsRoot, { query: "auth debug" })?.sessionId).toBe("fl_alpha_001");
      expect(findSessionToResume(sessionsRoot, { query: "billing" })?.sessionId).toBe("fl_beta_002");
      expect(findSessionToResume(sessionsRoot, { query: "nonexistent-xyz" })).toBeUndefined();

      const out = execFileSync(process.execPath, ["dist/cli.js", "sessions", "--sessions-dir", sessionsRoot, "--json"], {
        encoding: "utf-8",
      });
      const parsed = JSON.parse(out).data.items as Array<{ session_id: string; name?: string }>;
      expect(parsed.map((p) => p.session_id)).toEqual(["fl_beta_002", "fl_alpha_001"]);
      expect(parsed[1]?.name).toBe("Auth Debugging");

      const { spawnSync } = require("node:child_process");
      const missingContinue = spawnSync(
        process.execPath,
        ["dist/cli.js", "-c", "--cwd", "/repo/unknown", "--sessions-dir", sessionsRoot],
        { encoding: "utf-8" },
      );
      expect(missingContinue.status).not.toBe(0);
      expect(missingContinue.stderr).toContain("No saved session found for /repo/unknown");
    } finally {
      fs.rmSync(sessionsRoot, { recursive: true, force: true });
    }
  });
});
