import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSearchQuery,
  loadSqliteModule,
  buildSnippet,
  getSearchStatus,
  listSessions,
  INDEX_TOOL_RESULT_HEAD_BYTES,
  INDEX_TOOL_RESULT_TAIL_BYTES,
  parseSinceMs,
  resolveCurrentSessionId,
  resolveSearchDbPath,
  searchSessions,
  segmentCjk,
  showSessionContext,
  syncSessionIndex,
  truncateHeadTailUtf8,
} from "../src/modules/memory-search/index.js";
import { SessionTree } from "../src/modules/tree-session/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "ol-mem-search-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createSession(root: string, id: string, cwd: string, opts: { name?: string; scopeKey?: string } = {}): SessionTree {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const tree = new SessionTree(dir, id);
  tree.append("session_meta", {
    cwd,
    sessionId: id,
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.scopeKey ? { scopeKey: opts.scopeKey } : {}),
  });
  return tree;
}

describe("memory-search fts-core helpers", () => {
  it("segments Han runs into overlapping bigrams plus trailing char while keeping code identifiers intact", () => {
    expect(segmentCjk("历史记忆 ol-trace-v1 foo_bar")).toBe(" 历史 史记 记忆 忆  ol-trace-v1 foo_bar");
    expect(segmentCjk("锁")).toBe(" 锁 ");
    expect(segmentCjk("飞书bot")).toBe(" 飞书 书 bot");
  });

  it("compiles OR branches, regex cleanup, single-level groups, CJK 3-tier queries, and relaxed fallback", () => {
    expect(buildSearchQuery("记忆")?.ftsQuery).toBe('"记忆"');
    expect(buildSearchQuery("记忆")?.andFtsQuery).toBeUndefined();
    expect(buildSearchQuery("记忆")?.relaxedFtsQuery).toBeUndefined();
    expect(buildSearchQuery("锁")?.ftsQuery).toBe('"锁"*');
    expect(buildSearchQuery("数据库")?.ftsQuery).toBe('"数据 据库"');
    expect(buildSearchQuery("数据库")?.andFtsQuery).toBeUndefined();
    expect(buildSearchQuery("数据库")?.relaxedFtsQuery).toBeUndefined();

    const cjkAnd = buildSearchQuery("飞书卡片怎么锁定");
    expect(cjkAnd?.ftsQuery).toBe('"飞书 书卡 卡片 片怎 怎么 么锁 锁定"');
    expect(cjkAnd?.andFtsQuery).toBe('"飞书" "卡片" "锁定"');
    expect(cjkAnd?.relaxedFtsQuery).toBe('"飞书" OR "卡片" OR "锁定"');

    const cjkLongSingles = buildSearchQuery("飞书云盘后端");
    expect(cjkLongSingles?.andFtsQuery).toBeUndefined();
    expect(cjkLongSingles?.relaxedFtsQuery).toBe('"飞书" OR "书云" OR "云盘" OR "盘后" OR "后端"');

    const cjkGluedStop = buildSearchQuery("数据库里存的是中文消息");
    expect(cjkGluedStop?.andFtsQuery).toBe('"数据" "中文" "消息"');
    expect(cjkGluedStop?.relaxedFtsQuery).toBe('"数据" OR "中文" OR "消息"');

    const mixedAnd = buildSearchQuery("OnlyLoops 怎么压缩系统提示词");
    expect(mixedAnd?.andFtsQuery).toBe('"OnlyLoops" "压缩" "系统" "提示"');
    expect(mixedAnd?.relaxedFtsQuery).toBe('"OnlyLoops" OR "压缩" OR "系统" OR "提示"');

    const partialEntity = buildSearchQuery("加格达奇宾馆有哪些");
    expect(partialEntity?.andFtsQuery).toBeUndefined();
    expect(partialEntity?.relaxedFtsQuery).toBe('"加格" OR "格达" OR "达奇" OR "宾馆"');

    const mixedLongSingles = buildSearchQuery("OnlyLoops 飞书云盘后端");
    expect(mixedLongSingles?.andFtsQuery).toBeUndefined();
    expect(mixedLongSingles?.relaxedFtsQuery).toBe('"OnlyLoops" OR "飞书" OR "书云" OR "云盘" OR "盘后" OR "后端"');

    expect(buildSearchQuery("飞书卡片怎么锁定|无关词")?.andFtsQuery).toBeUndefined();
    expect(buildSearchQuery("飞书卡片怎么锁定|无关词")?.relaxedFtsQuery).toBeUndefined();

    // P2: spaced multi-token queries strip short Han stopwords/glued stops in Tier 2/3 while keeping Tier 1 verbatim
    const spacedQ1 = buildSearchQuery("什么 是 记忆方案");
    expect(spacedQ1?.ftsQuery).toBe('"什么" "是"* "记忆 忆方 方案"');
    expect(spacedQ1?.andFtsQuery).toBe('"记忆" "方案"');
    expect(spacedQ1?.relaxedFtsQuery).toBe('"记忆" OR "方案"');

    const spacedQ2 = buildSearchQuery("飞书 怎么 锁定");
    expect(spacedQ2?.andFtsQuery).toBe('"飞书" "锁定"');
    expect(spacedQ2?.relaxedFtsQuery).toBe('"飞书" OR "锁定"');

    const spacedQ3 = buildSearchQuery("的 飞书");
    expect(spacedQ3?.ftsQuery).toBe('"的"* "飞书"');
    expect(spacedQ3?.andFtsQuery).toBe('"飞书"');
    expect(spacedQ3?.relaxedFtsQuery).toBeUndefined();

    const spacedGlued = buildSearchQuery("的是 记忆");
    expect(spacedGlued?.andFtsQuery).toBe('"记忆"');
    expect(spacedGlued?.relaxedFtsQuery).toBeUndefined();

    const spacedAllStops = buildSearchQuery("什么 是 的");
    expect(spacedAllStops?.andFtsQuery).toBeUndefined();
    expect(spacedAllStops?.relaxedFtsQuery).toBe('"什么" OR "是"* OR "的"*');

    expect(buildSearchQuery("的")?.ftsQuery).toBe('"的"*');
    expect(buildSearchQuery("的")?.andFtsQuery).toBeUndefined();
    expect(buildSearchQuery("的")?.relaxedFtsQuery).toBeUndefined();
    expect(buildSearchQuery("ol-trace-v1")?.ftsQuery).toBe('"ol trace v1"');
    expect(buildSearchQuery("--contract")?.ftsQuery).toBe('"contract"');

    const andQuery = buildSearchQuery("SSE stream idle");
    expect(andQuery?.ftsQuery).toBe('"SSE" "stream" "idle"');
    expect(andQuery?.relaxedFtsQuery).toBe('"SSE" OR "stream" OR "idle"');
    expect(andQuery?.hasExplicitOr).toBe(false);

    expect(buildSearchQuery("magpie|liberty OR quota")?.ftsQuery).toBe('"magpie" OR "liberty" OR "quota"');
    expect(buildSearchQuery("magpie|liberty OR quota")?.relaxedFtsQuery).toBeUndefined();
    expect(buildSearchQuery("foo.*(bar|baz)")?.ftsQuery).toBe('"foo" "bar" OR "foo" "baz"');
    expect(buildSearchQuery("^\\bsrc/cli.ts:10!$|a.{1,4}b")?.ftsQuery).toBe('"src" "cli" "ts" "10" OR "a" "b"');
    expect(buildSearchQuery("CLI工具")?.ftsQuery).toBe('"CLI" "工具"');
    expect(buildSearchQuery("not found")?.ftsQuery).toBe('"not" "found"');
    expect(buildSearchQuery('""" ... !!!')).toBeNull();

    // Caps alternation at 24 branches
    const many = Array.from({ length: 30 }, (_, i) => `t${i}`).join("|");
    expect(buildSearchQuery(many)?.branches).toHaveLength(24);

    // Relaxed fallback works beyond 6 terms and strips English stopwords
    const longQ = buildSearchQuery("What was the name of the graduate program I finished in California?");
    expect(longQ?.relaxedFtsQuery).toBe('"name" OR "graduate" OR "program" OR "finished" OR "California"');
    expect(longQ?.relaxedTerms).toEqual(["name", "graduate", "program", "finished", "california"]);

    // All-stopword query retains tokens instead of producing an empty relaxed query
    const stopQ = buildSearchQuery("what is this that");
    expect(stopQ?.relaxedFtsQuery).toBe('"what" OR "is" OR "this" OR "that"');
  });

  it("truncates large UTF-8 text cleanly at head and tail without splitting code points", () => {
    const chunk = "中".repeat(2000);
    const input = `HEADER-${chunk}-MIDDLE-${chunk}-TAIL-${chunk}`;
    const res = truncateHeadTailUtf8(input);
    expect(res.truncated).toBe(true);
    expect(res.text).toContain("HEADER-");
    expect(res.text).toContain("TAIL-");
    expect(res.text).not.toContain("\ufffd");
    expect(Buffer.byteLength(res.text, "utf8")).toBeLessThan(
      INDEX_TOOL_RESULT_HEAD_BYTES + INDEX_TOOL_RESULT_TAIL_BYTES + 128,
    );
  });

  it("centers snippets around the matched term", () => {
    const prefix = "a".repeat(150);
    const suffix = "b".repeat(150);
    const snippet = buildSnippet(`${prefix} target_token ${suffix}`, ["target_token"], 80);
    expect(snippet).toContain("target_token");
    expect(Array.from(snippet).length).toBeLessThanOrEqual(80);
  });

  it("parses relative and ISO --since expressions", () => {
    const now = Date.parse("2026-12-24T12:00:00Z");
    expect(parseSinceMs("24h", now)).toBe(now - 24 * 3_600_000);
    expect(parseSinceMs("7d", now)).toBe(now - 7 * 86_400_000);
    expect(parseSinceMs("2026-12-20T00:00:00Z", now)).toBe(Date.parse("2026-12-20T00:00:00Z"));
    expect(() => parseSinceMs("yesterday", now)).toThrow();
  });
});

describe("memory-search indexing and retrieval", () => {
  it("indexes CJK, identifiers, labels, OR queries, Feishu envelopes, and strips OL user_instructions only", () => {
    const root = makeTempDir();
    const s1 = createSession(root, "s1", "/work/app", { name: "memory-design" });
    s1.append("user_message", {
      text: JSON.stringify({
        source: "Feishu",
        policy: "policy_noise_marker",
        operator_instruction: { text: "请设计历史记忆搜索 ol-trace-v1 方案" },
        quote: { text: "quoted_context_marker" },
      }),
    });
    s1.append("user_message", {
      text: '<user_instructions path="/home/u/.onlyloops/AGENTS.md">\nresident_noise_marker\n</user_instructions>\nkeep <div>html_sample</div>',
    });
    s1.append("assistant_message", { text: "We should use contentless FTS5 with CJK segmentation." });
    s1.append("tool_call", {
      callId: "c1",
      name: "bash",
      command: "node scripts/check-ai-coding-guard.mjs --contract unique_cmd_marker",
      arguments: JSON.stringify({ command: "echo duplicated_arg_only_marker" }),
    });
    s1.append("tool_result", {
      callId: "c1",
      exitCode: 0,
      output: `${"head_ok ".repeat(2000)}${"middle_dropped ".repeat(2000)}${"tail_pad ".repeat(800)}tail_boom_error_code_42`,
    });
    s1.setLabel("milestone_label_tag");

    const sync = syncSessionIndex(root);
    expect(sync.backend).toBe("sqlite-fts5");
    expect(sync.rebuilt).toBe(true);
    expect(sync.scanned).toBe(1);
    expect(sync.updated).toBe(1);
    expect(fs.statSync(resolveSearchDbPath(root)).mode & 0o777).toBe(0o600);

    // 2-char and 4-char CJK queries
    const cjk2 = searchSessions(root, { query: "记忆" });
    expect(cjk2.backend).toBe("sqlite-fts5");
    expect(cjk2.relaxed).toBe(false);
    expect(cjk2.total_sessions).toBe(1);
    expect(cjk2.items[0]?.session_id).toBe("s1");
    expect(cjk2.items[0]?.name).toBe("memory-design");
    expect(cjk2.items[0]?.top_match.snippet).toContain("历史记忆搜索");

    // Quoted part preserved; policy stripped; OL user_instructions stripped; user HTML kept
    expect(searchSessions(root, { query: "quoted_context_marker" }).items).toHaveLength(1);
    expect(searchSessions(root, { query: "policy_noise_marker" }).items).toHaveLength(0);
    expect(searchSessions(root, { query: "resident_noise_marker" }).items).toHaveLength(0);
    expect(searchSessions(root, { query: "html_sample" }).items).toHaveLength(1);

    // Identifier, label, regex-expanded OR, command-only dedup, head/tail truncation
    expect(searchSessions(root, { query: "ol-trace-v1" }).items[0]?.session_id).toBe("s1");
    expect(searchSessions(root, { query: "--contract" }).items[0]?.top_match.type).toBe("tool_call");
    expect(searchSessions(root, { query: "contract" }).items[0]?.top_match.type).toBe("tool_call");
    expect(searchSessions(root, { query: "ol-other-v1" }).items).toHaveLength(0);
    expect(searchSessions(root, { query: "milestone_label_tag" }).items[0]?.top_match.type).toBe("label");
    expect(searchSessions(root, { query: "head_ok.*(xyz|tail_boom_error_code_42)" }).items[0]?.top_match.type).toBe("tool_result");
    expect(searchSessions(root, { query: "missing.*(xyz|tail_boom_error_code_42)" }).items).toHaveLength(0);
    expect(searchSessions(root, { query: "missing|head_ok.*tail_boom_error_code_42" }).items[0]?.top_match.type).toBe("tool_result");
    expect(searchSessions(root, { query: "unique_cmd_marker" }).items).toHaveLength(1);
    expect(searchSessions(root, { query: "duplicated_arg_only_marker" }).items).toHaveLength(0);
    expect(searchSessions(root, { query: "head_ok" }).items).toHaveLength(1);
    expect(searchSessions(root, { query: "tail_boom_error_code_42" }).items).toHaveLength(1);
    expect(searchSessions(root, { query: "middle_dropped" }).items).toHaveLength(0);

    // Relaxed single-retry OR fallback for 2-6 term AND queries with 0 hits
    const relaxed = searchSessions(root, { query: "contentless nonexistent_term" });
    expect(relaxed.relaxed).toBe(true);
    expect(relaxed.fts_query).toBe('"contentless" OR "nonexistent_term"');
    expect(relaxed.items[0]?.session_id).toBe("s1");

    const status = getSearchStatus(root);
    expect(status.exists).toBe(true);
    expect(status.sessions).toBe(1);
    expect(status.entries).toBe(7);
  });

  it("aggregates hits per session, weights assistant above tool_result, and supports --flat", () => {
    const root = makeTempDir();
    const noisy = createSession(root, "noisy", "/work/other");
    for (let i = 0; i < 15; i++) {
      noisy.append("tool_result", { callId: `c${i}`, exitCode: 0, output: `quota_token line ${i}` });
    }
    const answer = createSession(root, "answer", "/work/app");
    answer.append("assistant_message", { text: "quota_token should be checked via reset card" });

    const res = searchSessions(root, { query: "quota_token", callerCwd: "/work/app", limit: 10 });
    expect(res.total_sessions).toBe(2);
    expect(res.items.map((item) => item.session_id)).toEqual(["answer", "noisy"]);
    expect(res.items[1]?.match_count).toBe(15);

    const flat = searchSessions(root, { query: "quota_token", callerCwd: "/work/app", flat: true, limit: 50 });
    expect(flat.items).toHaveLength(16);
    expect(flat.items.every((item) => item.match_count === 1)).toBe(true);
  });

  it("enforces scope_key hard-lock via runtime.json searchScope for search and show", () => {
    const root = makeTempDir();
    const chatA = createSession(root, "chat_a", "/work/app", { scopeKey: "feishu:chat:oc_a" });
    const aEntry = chatA.append("user_message", { text: "scoped_shared_token from alpha" });
    const chatB = createSession(root, "chat_b", "/work/app", { scopeKey: "feishu:chat:oc_b" });
    const bEntry = chatB.append("user_message", { text: "scoped_shared_token from beta" });
    syncSessionIndex(root);

    const callerDir = path.join(root, "chat_a_current");
    fs.mkdirSync(callerDir, { recursive: true });
    fs.writeFileSync(path.join(callerDir, "runtime.json"), JSON.stringify({ searchScope: "feishu:chat:oc_a" }));
    const lockedEnv = { ONLYLOOPS_SESSION: callerDir };
    const res = searchSessions(root, { query: "scoped_shared_token", env: lockedEnv });
    expect(res.items.map((item) => item.session_id)).toEqual(["chat_a"]);

    // Attempting --session or mismatched --scope cannot escape env lock
    expect(searchSessions(root, { query: "scoped_shared_token", session: "chat_b", env: lockedEnv }).items).toHaveLength(0);
    expect(() => searchSessions(root, { query: "scoped_shared_token", scope: "feishu:chat:oc_b", env: lockedEnv })).toThrow(/locked/i);
    expect(() => showSessionContext(root, "chat_b", { aroundEntryId: bEntry.id, env: lockedEnv })).toThrow(/scope/i);
    expect(showSessionContext(root, "chat_a", { aroundEntryId: aEntry.id, env: lockedEnv }).entries).toHaveLength(2);

    // Without env lock, global search works and optional --scope filters
    expect(searchSessions(root, { query: "scoped_shared_token", env: {} }).total_sessions).toBe(2);
    expect(searchSessions(root, { query: "scoped_shared_token", scope: "feishu:chat:oc_b", env: {} }).items.map((i) => i.session_id)).toEqual(["chat_b"]);
  });

  it("handles abandoned checkout branches, uncommitted bytes, deletion, and current-session exclusion", () => {
    const root = makeTempDir();
    const s = createSession(root, "branchy", "/work/repo");
    const rootEntry = s.append("user_message", { text: "keep_shared_root" });
    const abandoned = s.append("assistant_message", { text: "abandoned_branch_secret" });
    s.checkout(rootEntry.id);
    s.append("assistant_message", { text: "active_branch_winner" });

    expect(searchSessions(root, { query: "abandoned_branch_secret" }).items).toHaveLength(0);
    expect(searchSessions(root, { query: "abandoned_branch_secret", includeAbandoned: true }).items).toHaveLength(1);
    expect(searchSessions(root, { query: "active_branch_winner" }).items).toHaveLength(1);

    const abandonedCtx = showSessionContext(root, "branchy", { aroundEntryId: abandoned.id, context: 0 });
    expect(abandonedCtx.entries[0]?.is_active).toBe(false);



    // Current session exclusion via ONLYLOOPS_SESSION (realpath checked) and --include-current override
    expect(resolveCurrentSessionId(root, { ONLYLOOPS_SESSION: s.sessionDir })).toBe("branchy");
    expect(resolveCurrentSessionId(root, { ONLYLOOPS_SESSION: "/elsewhere/branchy" })).toBeUndefined();
    expect(searchSessions(root, { query: "active_branch_winner", env: { ONLYLOOPS_SESSION: s.sessionDir } }).items).toHaveLength(0);
    expect(searchSessions(root, { query: "active_branch_winner", includeCurrent: true, env: { ONLYLOOPS_SESSION: s.sessionDir } }).items).toHaveLength(1);

    // Append uncommitted trailing bytes past head.json's committedBytes
    fs.appendFileSync(
      s.filePath,
      JSON.stringify({
        id: "uncommitted_1",
        parentId: s.getHeadId(),
        type: "assistant_message",
        timestamp: new Date().toISOString(),
        data: { text: "torn_uncommitted_ghost" },
      }) + "\n",
    );
    expect(searchSessions(root, { query: "torn_uncommitted_ghost" }).items).toHaveLength(0);

    // Checkout without appending bytes after indexing: show must immediately reflect stale head_id
    const activeHead = s.getHeadId()!;
    syncSessionIndex(root);
    expect(showSessionContext(root, "branchy", { aroundEntryId: activeHead, context: 0 }).entries[0]?.is_active).toBe(true);
    s.checkout(rootEntry.id);
    expect(showSessionContext(root, "branchy", { aroundEntryId: activeHead, context: 0 }).entries[0]?.is_active).toBe(false);
    expect(showSessionContext(root, "branchy", { aroundEntryId: rootEntry.id, context: 0 }).entries[0]?.is_active).toBe(true);

    // Same committed_bytes & head_id with changed mtime_ms must also bypass stale cached index
    const rewritten = fs.readFileSync(s.filePath, "utf8").replace("keep_shared_root", "keep_shared_EDIT");
    fs.writeFileSync(s.filePath, rewritten, "utf8");
    const bumped = new Date(Date.now() + 60_000);
    fs.utimesSync(s.filePath, bumped, bumped);
    expect(showSessionContext(root, "branchy", { aroundEntryId: rootEntry.id, context: 0 }).entries[0]?.text).toBe("keep_shared_EDIT");

    // Delete session directory and verify incremental pruning
    fs.rmSync(s.sessionDir, { recursive: true, force: true });
    const pruned = syncSessionIndex(root);
    expect(pruned.removed).toBe(1);
    expect(getSearchStatus(root).sessions).toBe(0);
  });

  it("filters by cwd symlink equivalence, type, and since", () => {
    const root = makeTempDir();
    const realProject = makeTempDir("ol-proj-");
    const linkProject = path.join(makeTempDir("ol-link-"), "proj-link");
    fs.symlinkSync(realProject, linkProject);

    const other = createSession(root, "other", "/work/elsewhere");
    other.append("user_message", { text: "shared_filter_term" });

    const target = createSession(root, "target", linkProject);
    target.append("tool_call", { callId: "t1", name: "bash", command: "shared_filter_term" });

    const filtered = searchSessions(root, {
      query: "shared_filter_term",
      cwd: realProject,
      type: "tool_call",
    });
    expect(filtered.items.map((item) => item.session_id)).toEqual(["target"]);
    expect(searchSessions(root, { query: "shared_filter_term", since: "2099-01-01T00:00:00Z" }).items).toHaveLength(0);
  });

  it("shows bounded 4KB context around an entry via pread and respects --full", () => {
    const root = makeTempDir();
    const s = createSession(root, "ctx", "/work/repo");
    s.append("user_message", { text: "before_msg" });
    const target = s.append("tool_result", { callId: "c1", exitCode: 0, output: "X".repeat(8000) });
    s.append("assistant_message", { text: "after_msg" });
    syncSessionIndex(root);

    const compact = showSessionContext(root, "ctx", { aroundEntryId: target.id, context: 1 });
    expect(compact.window).toEqual({ before: 1, after: 1 });
    expect(compact.entries).toHaveLength(3);
    expect(compact.entries[0]?.text).toBe("before_msg");
    expect(compact.entries[0]?.truncated).toBe(false);
    expect(compact.entries[1]?.truncated).toBe(true);
    expect(compact.entries[1]?.text.length).toBeLessThan(4500);
    expect(compact.entries[2]?.text).toBe("after_msg");

    const full = showSessionContext(root, "ctx", { aroundEntryId: target.id, context: 1, full: true });
    expect(full.entries[1]?.truncated).toBe(false);
    expect(full.entries[1]?.text.length).toBe(8000);
    expect(() => showSessionContext(root, "../escape", { aroundEntryId: target.id })).toThrow(/Invalid session id/);
  });

  it("supports sqlite-fts5-readonly when DB exists and jsonl-fallback when DB is absent", () => {
    const root = makeTempDir();
    const real = createSession(root, "real", "/work/repo");
    real.append("user_message", { text: "fallback_needle_alpha" });

    const external = makeTempDir("ol-ext-");
    const extTree = new SessionTree(external, "linked");
    extTree.append("session_meta", { cwd: "/work/ext" });
    extTree.append("user_message", { text: "fallback_needle_alpha" });
    fs.symlinkSync(external, path.join(root, "linked"));

    const noDb = searchSessions(root, { query: "fallback_needle_alpha", readOnly: true });
    expect(noDb.backend).toBe("jsonl-fallback");
    expect(noDb.items.map((item) => item.session_id)).toEqual(["real"]);
    expect(fs.existsSync(resolveSearchDbPath(root))).toBe(false);

    syncSessionIndex(root);
    const ro = searchSessions(root, { query: "fallback_needle_alpha", readOnly: true });
    expect(ro.backend).toBe("sqlite-fts5-readonly");
    expect(ro.items.map((item) => item.session_id)).toEqual(["real"]);

    // Corrupt search.db must degrade gracefully in getSearchStatus instead of throwing
    fs.writeFileSync(resolveSearchDbPath(root), "not a sqlite database");
    const corruptStatus = getSearchStatus(root);
    expect(corruptStatus.exists).toBe(true);
    expect(corruptStatus.backend).toBe("jsonl-fallback");
    expect(corruptStatus.sessions).toBe(1);
  });

  it("stems English words with Porter, rebuilds schema v2 indexes, and lists sessions safely", () => {
    const root = makeTempDir("ol-opt-");
    const s1 = path.join(root, "s1");
    fs.mkdirSync(s1, { recursive: true });
    const t1 = new SessionTree(s1, "s1");
    t1.append("session_meta", { cwd: "/work/a", sessionId: "s1", scopeKey: "chat_a", name: "alpha" });
    t1.append("user_message", { text: "I am graduating from college and visiting doctors about foo_bar_baz 会话搜索" });

    const s2 = path.join(root, "s2");
    fs.mkdirSync(s2, { recursive: true });
    const t2 = new SessionTree(s2, "s2");
    t2.append("session_meta", { cwd: "/work/b", sessionId: "s2", scopeKey: "chat_b", name: "beta" });
    t2.append("user_message", { text: "completely unrelated beta record" });

    // Porter stemming matches inflections while keeping underscore identifiers and CJK exact
    const stemHit = searchSessions(root, { query: "graduated doctor", includeCurrent: true });
    expect(stemHit.items.map((i) => i.session_id)).toEqual(["s1"]);
    const idExact = searchSessions(root, { query: "foo_bar_baz", includeCurrent: true });
    expect(idExact.items.map((i) => i.session_id)).toEqual(["s1"]);
    expect(searchSessions(root, { query: "foo_bar", includeCurrent: true }).items).toEqual([]);
    expect(searchSessions(root, { query: "会话", includeCurrent: true }).items.map((i) => i.session_id)).toEqual(["s1"]);

    // >6-term natural question relaxes with stopwords stripped
    const longHit = searchSessions(root, {
      query: "What did I tell you about graduating from the college doctors?",
      includeCurrent: true,
    });
    expect(longHit.relaxed).toBe(true);
    expect(longHit.items[0]?.session_id).toBe("s1");

    // listSessions respects scope hard-lock and current-session exclusion
    const callerDir = path.join(root, "s1_current");
    fs.mkdirSync(callerDir, { recursive: true });
    fs.writeFileSync(path.join(callerDir, "runtime.json"), JSON.stringify({ searchScope: "chat_a" }));
    const scoped = listSessions(root, { env: { ONLYLOOPS_SESSION: callerDir } });
    expect(scoped.items.map((i) => i.session_id)).toEqual(["s1"]);
    const noCurrent = listSessions(root, { excludeSessionId: "s1", env: {} });
    expect(noCurrent.items.map((i) => i.session_id)).toEqual(["s2"]);

    // Real schema v2 (non-Porter unicode61) -> v3 auto-rebuild check
    const dbPath = resolveSearchDbPath(root);
    const sqlite = loadSqliteModule();
    expect(sqlite).not.toBeNull();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
    const v2 = new sqlite!.DatabaseSync(dbPath);
    v2.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta(key, value) VALUES ('schema_version', '2');
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY, session_dir TEXT NOT NULL, scope_key TEXT NOT NULL DEFAULT '',
        cwd TEXT, name TEXT, committed_bytes INTEGER NOT NULL, file_mtime_ms REAL NOT NULL,
        head_id TEXT, entry_count INTEGER NOT NULL, updated_at_ms REAL NOT NULL
      );
      CREATE TABLE entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, entry_id TEXT NOT NULL,
        parent_id TEXT, seq INTEGER NOT NULL, type TEXT NOT NULL, ts_ms REAL NOT NULL, cwd TEXT,
        is_active INTEGER NOT NULL, byte_offset INTEGER NOT NULL, byte_len INTEGER NOT NULL,
        UNIQUE(session_id, entry_id)
      );
      CREATE VIRTUAL TABLE entries_fts USING fts5(text, content='', contentless_delete=1, tokenize="unicode61 tokenchars '_'");
    `);
    v2.close();
    expect(getSearchStatus(root).schema_version).toBe("2");
    const rebuiltHit = searchSessions(root, { query: "graduated", includeCurrent: true });
    expect(rebuiltHit.items.map((i) => i.session_id)).toEqual(["s1"]);
    expect(getSearchStatus(root).schema_version).toBe("4");

    // jsonl-fallback relaxed OR scoring must ignore stripped English stopwords
    const fbRoot = makeTempDir("ol-fb-stop-");
    const fbGood = path.join(fbRoot, "good");
    fs.mkdirSync(fbGood, { recursive: true });
    const tGood = new SessionTree(fbGood, "good");
    tGood.append("session_meta", { cwd: "/work/a", sessionId: "good" });
    tGood.append("user_message", { text: "alpha_needle beta_needle" });
    const fbNoisy = path.join(fbRoot, "noisy");
    fs.mkdirSync(fbNoisy, { recursive: true });
    const tNoisy = new SessionTree(fbNoisy, "noisy");
    tNoisy.append("session_meta", { cwd: "/work/a", sessionId: "noisy" });
    tNoisy.append("user_message", { text: "what is the of in and for with to a alpha_needle" });
    const fbRes = searchSessions(fbRoot, {
      query: "what is the of in and for with to a alpha_needle beta_needle missing_gamma",
      readOnly: true,
      includeCurrent: true,
    });
    expect(fbRes.backend).toBe("jsonl-fallback");
    expect(fbRes.relaxed).toBe(true);
    expect(fbRes.items.map((i) => i.session_id)).toEqual(["good", "noisy"]);
  });

  it("supports v4 bigram+tail Chinese retrieval, single-char prefix, mixed queries, v3->v4 rebuild, and jsonl-fallback parity", () => {
    const root = makeTempDir("ol-search-cjk-v4-");
    const sCard = createSession(root, "card", "/work/ol");
    sCard.append("user_message", { text: "飞书的卡片需要在首次点击时原子锁定，支持解锁和解锁了状态检查。" });
    const sPlan = createSession(root, "plan", "/work/ol");
    sPlan.append("user_message", { text: "请设计历史记忆搜索方案，上次我们讨论记忆的持久化方案。" });
    const sDb = createSession(root, "db", "/work/ol");
    sDb.append("user_message", { text: "数据库系统里保存着中文消息和英文索引。" });
    const sDbSplit = createSession(root, "db_split", "/work/ol");
    sDbSplit.append("user_message", { text: "数据分析与入库是两个独立步骤。" });
    const sDrive = createSession(root, "drive", "/work/ol");
    sDrive.append("user_message", { text: "飞书云盘的后端实现已经拆出离线模块。" });
    const sNoise = createSession(root, "noise", "/work/ol");
    sNoise.append("user_message", { text: "OnlyLoops 只是普通配置项，不涉及任何提示词压缩。" });
    const sPrompt = createSession(root, "prompt", "/work/ol");
    sPrompt.append("user_message", { text: `${"无关前缀内容。".repeat(45)}OnlyLoops 应该把系统提示词压缩到 120 字符以内。` });

    // 1. Tier 2 AND on natural Chinese queries (relaxed stays false)
    const cardHit = searchSessions(root, { query: "飞书卡片怎么锁定", includeCurrent: true });
    expect(cardHit.backend).toBe("sqlite-fts5");
    expect(cardHit.relaxed).toBe(false);
    expect(cardHit.fts_query).toBe('"飞书" "卡片" "锁定"');
    expect(cardHit.items.map((i) => i.session_id)).toEqual(["card"]);

    const designHit = searchSessions(root, { query: "设计方案", includeCurrent: true });
    expect(designHit.relaxed).toBe(false);
    expect(designHit.items.map((i) => i.session_id)).toEqual(["plan"]);

    const memHit = searchSessions(root, { query: "上次讨论的记忆方案", includeCurrent: true });
    expect(memHit.relaxed).toBe(false);
    expect(memHit.items.map((i) => i.session_id)).toEqual(["plan"]);

    const gluedHit = searchSessions(root, { query: "数据库里存的是中文消息", includeCurrent: true });
    expect(gluedHit.relaxed).toBe(false);
    expect(gluedHit.items.map((i) => i.session_id)).toEqual(["db"]);

    // 2. 3-char atomic exact adjacency: matches contiguous term only
    const dbExact = searchSessions(root, { query: "数据库", includeCurrent: true });
    expect(dbExact.relaxed).toBe(false);
    expect(dbExact.items.map((i) => i.session_id)).toEqual(["db"]);

    // 3. Single-char prefix recall on bigram+tail index
    const singleChar = searchSessions(root, { query: "锁", includeCurrent: true });
    expect(singleChar.relaxed).toBe(false);
    expect(singleChar.items.map((i) => i.session_id)).toEqual(["card"]);

    // 4. >=3 consecutive single-char ICU split falls cleanly to Tier 3 overlapping bigram OR
    const driveHit = searchSessions(root, { query: "飞书云盘后端", includeCurrent: true });
    expect(driveHit.relaxed).toBe(true);
    expect(driveHit.items[0]?.session_id).toBe("drive");

    // 5. Mixed EN+CN query keeps identifier and centers snippet past 200 chars
    const mixedHit = searchSessions(root, { query: "OnlyLoops 怎么压缩系统提示词", includeCurrent: true });
    expect(mixedHit.relaxed).toBe(false);
    expect(mixedHit.items.map((i) => i.session_id)).toEqual(["prompt"]);
    expect(mixedHit.items[0]?.top_match.snippet).toContain("提示词压缩");

    // 6. Mixed query with >=3-char fragmented Han run must not match unrelated English-only doc via Tier 2
    const mixedDrive = searchSessions(root, { query: "OnlyLoops 飞书云盘后端", includeCurrent: true });
    expect(mixedDrive.relaxed).toBe(true);
    expect(mixedDrive.items[0]?.session_id).toBe("drive");

    // 7. jsonl-fallback parity for Tier 2, Tier 3, single-char, and snippet centering
    const fbRoot = makeTempDir("ol-search-cjk-fb-");
    const fbCard = createSession(fbRoot, "card", "/work/ol");
    fbCard.append("user_message", { text: "飞书的卡片需要在首次点击时原子锁定，支持解锁和解锁了。" });
    const fbDrive = createSession(fbRoot, "drive", "/work/ol");
    fbDrive.append("user_message", { text: "飞书云盘的后端实现已经拆出离线模块。" });
    const fbPrompt = createSession(fbRoot, "prompt", "/work/ol");
    fbPrompt.append("user_message", { text: `${"无关前缀内容。".repeat(45)}OnlyLoops 应该把系统提示词压缩到 120 字符以内。` });

    const fbCardHit = searchSessions(fbRoot, { query: "飞书卡片怎么锁定", readOnly: true, includeCurrent: true });
    expect(fbCardHit.backend).toBe("jsonl-fallback");
    expect(fbCardHit.relaxed).toBe(false);
    expect(fbCardHit.items.map((i) => i.session_id)).toEqual(["card"]);

    const fbDriveHit = searchSessions(fbRoot, { query: "飞书云盘后端", readOnly: true, includeCurrent: true });
    expect(fbDriveHit.relaxed).toBe(true);
    expect(fbDriveHit.items[0]?.session_id).toBe("drive");

    const fbLockHit = searchSessions(fbRoot, { query: "锁", readOnly: true, includeCurrent: true });
    expect(fbLockHit.relaxed).toBe(false);
    expect(fbLockHit.items.map((i) => i.session_id)).toEqual(["card"]);

    const fbPromptHit = searchSessions(fbRoot, { query: "OnlyLoops 怎么压缩系统提示词", readOnly: true, includeCurrent: true });
    expect(fbPromptHit.relaxed).toBe(false);
    expect(fbPromptHit.items[0]?.top_match.snippet).toContain("提示词压缩");

    // 8. Real schema v3 (unigram segmentCjk + Porter) -> v4 auto-rebuild check
    const dbPath = resolveSearchDbPath(root);
    const sqlite = loadSqliteModule();
    expect(sqlite).not.toBeNull();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
    const v3 = new sqlite!.DatabaseSync(dbPath);
    v3.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta(key, value) VALUES ('schema_version', '3');
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY, session_dir TEXT NOT NULL, scope_key TEXT NOT NULL DEFAULT '',
        cwd TEXT, name TEXT, committed_bytes INTEGER NOT NULL, file_mtime_ms REAL NOT NULL,
        head_id TEXT, entry_count INTEGER NOT NULL, updated_at_ms REAL NOT NULL
      );
      CREATE TABLE entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, entry_id TEXT NOT NULL,
        parent_id TEXT, seq INTEGER NOT NULL, type TEXT NOT NULL, ts_ms REAL NOT NULL, cwd TEXT,
        is_active INTEGER NOT NULL, byte_offset INTEGER NOT NULL, byte_len INTEGER NOT NULL,
        UNIQUE(session_id, entry_id)
      );
      CREATE VIRTUAL TABLE entries_fts USING fts5(text, content='', contentless_delete=1, tokenize="porter unicode61 tokenchars '_'");
    `);
    v3.close();
    expect(getSearchStatus(root).schema_version).toBe("3");
    const rebuilt = searchSessions(root, { query: "飞书卡片怎么锁定", includeCurrent: true });
    expect(rebuilt.backend).toBe("sqlite-fts5");
    expect(rebuilt.items.map((i) => i.session_id)).toEqual(["card"]);
    expect(getSearchStatus(root).schema_version).toBe("4");

    // 9. P1: readOnly search against a populated legacy v3 unigram DB must fall back to jsonl-fallback
    const roRoot = makeTempDir("ol-search-v3-ro-");
    const roSessDir = path.join(roRoot, "legacy_v3");
    fs.mkdirSync(roSessDir, { recursive: true });
    const roTree = new SessionTree(roSessDir, "legacy_v3");
    roTree.append("session_meta", { cwd: "/work/ol", sessionId: "legacy_v3" });
    roTree.append("user_message", { text: "飞书卡片需要在首次点击时锁定。" });
    const roDbPath = resolveSearchDbPath(roRoot);
    const roDb = new sqlite!.DatabaseSync(roDbPath);
    roDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta(key, value) VALUES ('schema_version', '3');
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY, session_dir TEXT NOT NULL, scope_key TEXT NOT NULL DEFAULT '',
        cwd TEXT, name TEXT, committed_bytes INTEGER NOT NULL, file_mtime_ms REAL NOT NULL,
        head_id TEXT, entry_count INTEGER NOT NULL, updated_at_ms REAL NOT NULL
      );
      CREATE TABLE entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, entry_id TEXT NOT NULL,
        parent_id TEXT, seq INTEGER NOT NULL, type TEXT NOT NULL, ts_ms REAL NOT NULL, cwd TEXT,
        is_active INTEGER NOT NULL, byte_offset INTEGER NOT NULL, byte_len INTEGER NOT NULL,
        UNIQUE(session_id, entry_id)
      );
      CREATE VIRTUAL TABLE entries_fts USING fts5(text, content='', contentless_delete=1, tokenize="porter unicode61 tokenchars '_'");
    `);
    const rawFile = path.join(roSessDir, "session.jsonl");
    const stat = fs.statSync(rawFile);
    roDb.prepare("INSERT INTO sessions VALUES (?, ?, '', '/work/ol', NULL, ?, ?, NULL, 2, ?)").run("legacy_v3", roSessDir, stat.size, stat.mtimeMs, stat.mtimeMs);
    roDb.prepare("INSERT INTO entries(id, session_id, entry_id, parent_id, seq, type, ts_ms, cwd, is_active, byte_offset, byte_len) VALUES (1, 'legacy_v3', 'e1', NULL, 1, 'user_message', ?, '/work/ol', 1, 0, ?)").run(stat.mtimeMs, stat.size);
    // Insert legacy v3 unigram-padded tokens (would silently return 0 hits under v4 bigram queries)
    roDb.prepare("INSERT INTO entries_fts(rowid, text) VALUES (1, ?)").run(" 飞  书  卡  片  需  要  在  首  次  点  击  时  锁  定 ");
    roDb.close();

    expect(getSearchStatus(roRoot).schema_version).toBe("3");
    const roHit = searchSessions(roRoot, { query: "飞书卡片", readOnly: true, includeCurrent: true });
    expect(roHit.backend).toBe("jsonl-fallback");
    expect(roHit.items.map((i) => i.session_id)).toEqual(["legacy_v3"]);
    expect(getSearchStatus(roRoot).schema_version).toBe("3");
  });
});
