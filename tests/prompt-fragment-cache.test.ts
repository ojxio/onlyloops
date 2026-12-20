import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { OnlyLoopsKernel } from "../src/core/kernel.js";
import type { ModelTransport, OnlyLoopsModule, ProviderConfig } from "../src/core/types.js";

const provider: ProviderConfig = {
  id: "prompt-cache-test",
  name: "Prompt cache test",
  source: "custom",
  api: "openai-chat",
  baseUrl: "http://127.0.0.1",
  authMode: "none",
  models: [{ id: "test" }],
  priority: 1,
};

const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("evaluates prompt fragments once and exposes a zero-argument contract", async () => {
  let calls = 0;
  const fragmentModule: OnlyLoopsModule = {
    name: "changing-fragment",
    promptFragment: () => `fragment-${++calls}`,
  };
  expect(fragmentModule.promptFragment?.length).toBe(0);

  const prompts: string[] = [];
  let turn = 0;
  const transport: ModelTransport = {
    async complete(_provider, request) {
      prompts.push(request.systemPrompt);
      turn++;
      return {
        text: turn === 1 ? "" : "done",
        toolCalls: turn === 1 ? [{ id: "call-1", name: "bash", arguments: { command: "true" } }] : [],
        usage: { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
        stopReason: turn === 1 ? "tool_calls" : "stop",
        providerId: provider.id,
        model: "test",
      };
    },
  };
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-prompt-cache-"));
  temporaryDirectories.push(sessionDir);
  const kernel = new OnlyLoopsKernel({
    cwd: sessionDir,
    sessionDir,
    transport,
    defaultTarget: { provider, model: "test" },
    modules: [fragmentModule],
  });

  await kernel.run("continue");
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toBe(prompts[1]);
  expect(prompts[0]).toContain("fragment-1");
  expect(prompts[0]).not.toContain("fragment-2");
  expect(calls).toBe(1);
});
