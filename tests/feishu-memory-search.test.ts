import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderConfig } from "../src/core/types.js";
import { formatFeishuSearchScopeKey as cliFormatScopeKey, resolveFeishuMemorySearchParams as cliResolveSearchParams } from "../src/feishu-cli.js";
import {
  assembleKernel as indexAssembleKernel,
  createMemorySearchModule,
  formatFeishuSearchScopeKey,
  resolveFeishuMemorySearchParams,
} from "../src/index.js";
import { resolveSearchDbPath, syncSessionIndex } from "../src/modules/memory-search/index.js";
import { SessionTree } from "../src/modules/tree-session/index.js";
import { assembleKernel } from "../src/runtime.js";

const CLI = path.resolve(process.cwd(), "dist/cli.js");
const tempDirs: string[] = [];

function makeTempDir(prefix = "ol-feishu-search-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const mockProvider: ProviderConfig = {
  id: "mock",
  name: "Mock",
  source: "custom",
  api: "openai-responses",
  baseUrl: "http://127.0.0.1:1",
  authMode: "none",
  models: [{ id: "mock-model" }],
  defaultModel: "mock-model",
  priority: 1,
};

async function createAndRunSession(
  root: string,
  id: string,
  prompt: string,
  params: ReturnType<typeof resolveFeishuMemorySearchParams>,
): Promise<{ systemPrompt: string; entryId: string; dir: string }> {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  let systemPrompt = "";
  const { kernel } = assembleKernel({
    sessionId: id,
    sessionDir: dir,
    cwd: root,
    sandboxMode: "off",
    providers: [mockProvider],
    ...params,
    transport: {
      async complete(_provider, req) {
        systemPrompt = req.systemPrompt;
        return {
          text: `ack ${prompt}`,
          toolCalls: [],
          usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
          stopReason: "stop",
        };
      },
    },
  });
  await kernel.run(prompt);
  const tree = new SessionTree(dir, id);
  const userEntry = tree.allEntries().find((e) => e.type === "user_message");
  if (!userEntry) throw new Error(`Missing user_message entry in ${id}`);
  return { systemPrompt, entryId: userEntry.id, dir };
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

describe("Feishu memory-search scope isolation", () => {
  it("encodes profile and chatId unambiguously and fails closed when identity is missing", () => {
    expect(formatFeishuSearchScopeKey("dev", "oc_123")).toBe("feishu:dev:oc_123");
    expect(formatFeishuSearchScopeKey("a:b", "c")).not.toBe(formatFeishuSearchScopeKey("a", "b:c"));
    expect(() => formatFeishuSearchScopeKey(" ", "oc_123")).toThrow(/non-empty/);
    expect(() => formatFeishuSearchScopeKey("dev", "")).toThrow(/non-empty/);

    expect(resolveFeishuMemorySearchParams({ profile: "dev", sessionsRoot: "/tmp/s" })).toEqual({ memorySearch: false });
    expect(resolveFeishuMemorySearchParams({ profile: " ", chatId: "oc_1", sessionsRoot: "/tmp/s" })).toEqual({ memorySearch: false });
    expect(resolveFeishuMemorySearchParams({ profile: "dev", chatId: "oc_1", sessionsRoot: "   " })).toEqual({ memorySearch: false });
    expect(resolveFeishuMemorySearchParams({ profile: "dev", chatId: "oc_1", sessionsRoot: " /tmp/s ", configured: false })).toEqual({
      sessionScopeKey: "feishu:dev:oc_1",
      memorySearchSessionsRoot: "/tmp/s",
      memorySearch: false,
    });
    expect(resolveFeishuMemorySearchParams({ profile: "dev", chatId: "oc_1", sessionsRoot: "/tmp/s", configured: false })).toEqual({
      sessionScopeKey: "feishu:dev:oc_1",
      memorySearchSessionsRoot: "/tmp/s",
      memorySearch: false,
    });
    expect(cliFormatScopeKey).toBe(formatFeishuSearchScopeKey);
    expect(cliResolveSearchParams).toBe(resolveFeishuMemorySearchParams);
    expect(indexAssembleKernel).toBe(assembleKernel);
    expect(typeof createMemorySearchModule).toBe("function");
  });

  it("isolates search and show across chats, profiles, and legacy unscoped sessions", async () => {
    const root = makeTempDir();
    const sharedToken = "shared_feishu_needle_42";

    // Legacy unscoped session written before Phase 2.
    const legacyDir = path.join(root, "im_legacy");
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyTree = new SessionTree(legacyDir, "im_legacy");
    legacyTree.append("session_meta", { cwd: root, sessionId: "im_legacy" });
    const legacyEntry = legacyTree.append("user_message", { text: `${sharedToken} from legacy` });

    const groupAParams = resolveFeishuMemorySearchParams({ profile: "bot1", chatId: "oc_groupA", sessionsRoot: root });
    const groupBParams = resolveFeishuMemorySearchParams({ profile: "bot1", chatId: "oc_groupB", sessionsRoot: root });
    const bot2GroupAParams = resolveFeishuMemorySearchParams({ profile: "bot2", chatId: "oc_groupA", sessionsRoot: root });

    const groupA1 = await createAndRunSession(root, "im_a1", `${sharedToken} from groupA`, groupAParams);
    const groupB1 = await createAndRunSession(root, "im_b1", `${sharedToken} from groupB`, groupBParams);
    const bot2A1 = await createAndRunSession(root, "im_b2_a1", `${sharedToken} from bot2`, bot2GroupAParams);
    const groupA2 = await createAndRunSession(root, "im_a2", `${sharedToken} current turn`, groupAParams);

    // First session in groupB / bot2 must not see groupA or legacy hints.
    expect(groupA1.systemPrompt).not.toContain("onlyloops search");
    expect(groupB1.systemPrompt).not.toContain("onlyloops search");
    expect(bot2A1.systemPrompt).not.toContain("onlyloops search");
    // Second session in groupA activates with quoted --sessions-dir for the custom store.
    expect(groupA2.systemPrompt).toContain(`onlyloops search --sessions-dir '${root.replaceAll("'", "'\\''")}' <query>`);

    const groupAEnv = {
      ONLYLOOPS_SEARCH_SCOPE: groupAParams.sessionScopeKey!,
      ONLYLOOPS_SESSION: groupA2.dir,
    };

    // Warm SQLite FTS5 index path.
    syncSessionIndex(root);
    const searchRes = runCli(["search", "--sessions-dir", root, sharedToken, "--json"], groupAEnv);
    expect(searchRes.status).toBe(0);
    expect(searchRes.stderr).toBe("");
    const searchData = JSON.parse(searchRes.stdout.trim()).data;
    expect(searchData.items.map((item: { session_id: string }) => item.session_id)).toEqual(["im_a1"]);

    // Overriding --scope to another chat fails closed with NDJSON error envelope.
    const crossScope = runCli(
      ["search", "--sessions-dir", root, sharedToken, "--scope", groupBParams.sessionScopeKey!, "--json"],
      groupAEnv,
    );
    expect(crossScope.status).not.toBe(0);
    expect(JSON.parse(crossScope.stdout.trim()).ok).toBe(false);

    // show denies groupB, bot2, and legacy while allowing groupA (both warm DB and jsonl-fallback).
    for (const [label, dbPresent] of [["sqlite", true], ["jsonl-fallback", false]] as const) {
      if (!dbPresent) fs.rmSync(resolveSearchDbPath(root), { force: true });
      for (const [sid, eid] of [["im_b1", groupB1.entryId], ["im_b2_a1", bot2A1.entryId], ["im_legacy", legacyEntry.id]] as const) {
        const denied = runCli(["search", "show", "--sessions-dir", root, sid, "--around", eid, "--json"], groupAEnv);
        expect(denied.status, `${label} should reject ${sid}`).not.toBe(0);
        expect(JSON.parse(denied.stdout.trim()).causes[0]?.message).toContain("outside the active search scope");
      }
      const allowed = runCli(["search", "show", "--sessions-dir", root, "im_a1", "--around", groupA1.entryId, "--json"], groupAEnv);
      expect(allowed.status, `${label} should allow im_a1`).toBe(0);
      expect(allowed.stderr).toBe("");
      expect(JSON.parse(allowed.stdout.trim()).data.target_entry_id).toBe(groupA1.entryId);
    }
  });

  it("runs preSandboxModules before sandboxGuard guardian", async () => {
    const root = makeTempDir("ol-presandbox-");
    const sessionDir = path.join(root, "im_pre");
    fs.mkdirSync(sessionDir, { recursive: true });
    const guardian = vi.fn(async () => ({ allow: true as const, riskLevel: "low" as const }));
    const blockedCmd = "systemctl --user restart onlyloops-host.service";
    let step = 0;
    const { kernel } = assembleKernel({
      sessionId: "im_pre",
      sessionDir,
      cwd: root,
      sandboxMode: "workspace-write",
      guardian,
      providers: [mockProvider],
      preSandboxModules: [
        {
          name: "upgrade-guard-stub",
          beforeBash(req) {
            if (req.command === blockedCmd) {
              return { allow: false, reason: "blocked before guardian" };
            }
          },
        },
      ],
      transport: {
        async complete() {
          step++;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "tc_1", name: "bash", arguments: { command: blockedCmd } }],
              usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
              stopReason: "tool_calls",
            };
          }
          return {
            text: "done",
            toolCalls: [],
            usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
            stopReason: "stop",
          };
        },
      },
    });
    const res = await kernel.run("restart host");
    expect(res.text).toBe("done");
    expect(step).toBe(2);
    expect(guardian).not.toHaveBeenCalled();
    const tree = new SessionTree(sessionDir, "im_pre");
    const resultEntry = tree.allEntries().find((e) => e.type === "tool_result");
    expect(String(resultEntry?.data?.output ?? "")).toContain("blocked before guardian");
  });
});
