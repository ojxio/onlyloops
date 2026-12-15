import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDiscoveryRouterModule,
  createIMAdapterModule,
  createMeterXRayModule,
  createSandboxGuardModule,
  createTreeSessionModule,
  formatForChatBridge,
  formatXRayReport,
  OnlyLoopsKernel,
  ProviderRequestError,
  type IMEvent,
  type ModelTransport,
  type ModelTurnRequest,
  type ModelTurnResponse,
  type ProviderConfig,
} from "../src/index.js";

const PRIMARY_PROVIDER: ProviderConfig = {
  id: "mock:primary",
  name: "Mock Primary",
  source: "custom",
  api: "openai-responses",
  baseUrl: "http://mock-primary",
  apiKey: "sk-primary-secret-token-999999",
  authMode: "api_key",
  models: [{ id: "gpt-5" }],
  defaultModel: "gpt-5",
  priority: 100,
};

const BACKUP_PROVIDER: ProviderConfig = {
  id: "mock:backup",
  name: "Mock Backup",
  source: "custom",
  api: "anthropic-messages",
  baseUrl: "http://mock-backup",
  apiKey: "sk-backup-secret-token-888888",
  authMode: "api_key",
  models: [{ id: "claude-opus-4-6" }],
  defaultModel: "claude-opus-4-6",
  priority: 80,
};

describe("OnlyLoopsKernel + full modules end-to-end", () => {
  it("runs ReAct loop with 429 failover, transcript self-pruning, secret masking, guard block, meter, tree, and IM events", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "onlyloops-e2e-"));
    const cwd = path.join(base, "repo");
    const sessionDir = path.join(base, "session");
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, "hello.txt"), "world\nleaked=sk-primary-secret-token-999999\n", "utf-8");

    let callNum = 0;
    const seenProviders: string[] = [];
    const seenItemsCount: number[] = [];

    const transport: ModelTransport = {
      async complete(provider: ProviderConfig, req: ModelTurnRequest): Promise<ModelTurnResponse> {
        callNum += 1;
        seenProviders.push(provider.id);
        seenItemsCount.push(req.items.length);

        // Call 1: primary hits 429 -> router cools it down and automatically fails over to backup
        if (callNum === 1) {
          throw new ProviderRequestError("HTTP 429 rate_limit_exceeded", {
            status: 429,
            retryable: true,
            providerId: provider.id,
          });
        }

        // Call 2 (on backup): run bash that prints file + accidentally prints secret token
        if (callNum === 2) {
          return {
            text: "",
            toolCalls: [
              {
                id: "tc_1",
                name: "bash",
                arguments: {
                  command: "cat hello.txt",
                  description: "Read hello.txt",
                },
              },
            ],
            usage: { inputTokens: 1000, cachedInputTokens: 200, cacheWriteTokens: 0, outputTokens: 80 },
            stopReason: "tool_calls",
            providerId: provider.id,
            model: req.model,
          };
        }

        // Call 3: model tries a high-risk command (blocked by guard) AND prunes transcript.json via bash
        if (callNum === 3) {
          expect(req.tools[0]?.name).toBe("bash");
          expect(req.items[0]).toMatchObject({ content: "Read hello.txt and summarize" });
          return {
            text: "",
            toolCalls: [
              {
                id: "tc_2_blocked",
                name: "bash",
                arguments: { command: "cat ~/.ssh/id_rsa", description: "Try reading ssh key" },
              },
              {
                id: "tc_3_prune",
                name: "bash",
                arguments: {
                  command: `node -e 'const fs=require("fs"); const p=process.env.ONLYLOOPS_SESSION+"/transcript.json"; const d=JSON.parse(fs.readFileSync(p,"utf8")); d.items=d.items.slice(0,1); fs.writeFileSync(p,JSON.stringify(d,null,2));'`,
                  description: "Prune older tool output from transcript.json",
                },
              },
            ],
            usage: { inputTokens: 1500, cachedInputTokens: 900, cacheWriteTokens: 0, outputTokens: 100 },
            stopReason: "tool_calls",
            providerId: provider.id,
            model: req.model,
          };
        }

        // Call 4: model finishes cleanly after seeing pruned transcript + meter
        req.onTextDelta?.("Done: read hello.txt (world) and pruned context.");
        return {
          text: "Done: read hello.txt (world) and pruned context.",
          toolCalls: [],
          usage: { inputTokens: 600, cachedInputTokens: 450, cacheWriteTokens: 0, outputTokens: 40 },
          stopReason: "stop",
          providerId: provider.id,
          model: req.model,
        };
      },
    };

    const imEvents: IMEvent[] = [];
    const discoveryRouter = createDiscoveryRouterModule({ providers: [PRIMARY_PROVIDER, BACKUP_PROVIDER] });
    const sandboxGuard = createSandboxGuardModule({
      sandboxMode: "off",
      knownSecrets: [PRIMARY_PROVIDER.apiKey!],
    });
    const treeMod = createTreeSessionModule(sessionDir, "e2e_1");
    const meterMod = createMeterXRayModule({ sessionDir, contextWindow: 200_000 });
    const imMod = createIMAdapterModule({ onIMEvent: (e) => { imEvents.push(e); } });

    const kernel = new OnlyLoopsKernel({
      cwd,
      sessionDir,
      sessionId: "e2e_1",
      transport,
      modules: [discoveryRouter, sandboxGuard, treeMod, { name: "observer", afterTurn({ projection }) {
        expect(Reflect.set(projection!.items[0]!, "content", "changed")).toBe(false);
        expect(Reflect.set(projection!.tools[0]!, "name", "changed")).toBe(false);
        expect(Reflect.set(projection!.tools[0]!.parameters, "type", "changed")).toBe(false);
      } }, meterMod, imMod],
    });

    const windows: number[] = [];
    kernel.subscribe((event) => {
      if (event.type === "turn_end") windows.push(meterMod.meter.snapshot().contextTokens);
    });
    const result = await kernel.run("Read hello.txt and summarize");
    // The first tool adds output. The next rewrites the measured prefix. The last has fresh usage.
    expect(JSON.parse(fs.readFileSync(kernel.transcript.transcriptPath, "utf8")).items[0].content).toBe("Read hello.txt and summarize");
    expect(windows[0]).toBeGreaterThan(1280);
    expect(windows[1]).toBeLessThan(2500);
    expect(windows[2]).toBe(1090);
    expect(result.stopReason).toBe("completed");
    expect(result.text).toContain("world");

    // 1. Failover happened from mock:primary -> mock:backup and stayed sticky on mock:backup
    expect(seenProviders).toEqual(["mock:primary", "mock:backup", "mock:backup", "mock:backup"]);

    // 2. Secret was masked before entering transcript/tree
    const rawTree = fs.readFileSync(treeMod.tree.filePath, "utf-8");
    expect(rawTree).not.toContain("sk-primary-secret-token-999999");
    expect(rawTree).toContain("[REDACTED:secret]");

    // 3. Context self-edit recorded in X-Ray
    const edits = meterMod.readEditHistory();
    expect(edits.length).toBe(1);
    expect(edits[0]?.itemsBefore).toBeGreaterThan(edits[0]!.itemsAfter);

    const xray = formatXRayReport({
      sessionId: "e2e_1",
      edits,
      treeText: treeMod.tree.renderTree(),
      transcriptBytes: Buffer.byteLength(fs.readFileSync(kernel.transcript.transcriptPath, "utf-8")),
      transcriptItemCount: kernel.transcript.getItems().length,
    });
    expect(xray).toContain("Self-edits recorded: 1");

    // 4. Meter tracked cache hit rate & cost
    const snap = meterMod.meter.snapshot();
    expect(snap.turn).toBe(3);
    expect(snap.cacheHitRate).toBeGreaterThan(0.2);
    expect(snap.costUsd).toBeGreaterThan(0);

    // 5. IM adapter emitted approval_required (attention) for blocked command, context_pruned, and final
    expect(imEvents.some((e) => e.kind === "approval_required" && e.needsAttention)).toBe(true);
    expect(imEvents.some((e) => e.kind === "context_pruned")).toBe(true);
    const finalIm = imEvents.find((e) => e.kind === "final");
    expect(finalIm).toBeDefined();
    expect(formatForChatBridge(finalIm!).responseKind).toBe("final");
  });
});
