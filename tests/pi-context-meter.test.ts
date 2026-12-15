import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { SessionMeter, trimTranscriptForOverflowRecovery, type TranscriptItem } from "../src/index.js";
import { estimateItemTokens } from "../src/modules/meter-xray/context.js";

const missing = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
const measured = { inputTokens: 40, cachedInputTokens: 50, cacheWriteTokens: 10, outputTokens: 20 };
const image: TranscriptItem = { type: "message", role: "user", content: [
  { type: "input_image", image_url: "data:image/png;base64," + "a".repeat(4_500_000) },
  { type: "input_text", text: "test" },
] };
const output: TranscriptItem = { type: "function_call_output", call_id: "1", output: "12345678" };
const message: TranscriptItem = { type: "message", role: "user", content: "x".repeat(80) };
const prefix = { tools: [], systemPrompt: "ab" };

it("prefers native totals and charges only the unmeasured tail across repeated missing usage", () => {
  const meter = new SessionMeter(2000);
  const items: TranscriptItem[] = [image, { type: "function_call", name: "bash", arguments: "{}", call_id: "1" }, output];
  const projection = { ...prefix, items, responseEnd: 2 };
  const first = meter.recordTurn({ ...measured, totalTokens: 125 }, "m", 0, 2000, { projection });
  expect(first.contextTokens).toBe(127);
  expect(first.totalInputTokens).toBe(40);
  expect(first.totalOutputTokens).toBe(20);
  items.push(message);
  projection.responseEnd = items.length;
  expect(meter.recordTurn(missing, "m", 0, 2000, { projection }).contextTokens).toBe(147);
  items.push(image);
  projection.responseEnd = items.length;
  expect(meter.recordTurn(missing, "m", 0, 2000, { projection }).contextTokens).toBe(1348);
  expect(meter.recordTurn(measured, "m", 0, 2000, { projection }).contextTokens).toBe(120);
});

it("re-estimates after edits and on cold start without using encoded image or encrypted payload sizes", () => {
  const meter = new SessionMeter(1500);
  const projection = { ...prefix, items: [image], responseEnd: 1 };
  expect(meter.recordTurn(missing, "m", 0, 1500, { projection }).contextTokens).toBe(1202);
  expect(meter.buildContextHint()).toContain("estimated context");
  meter.recordTurn(measured, "m", 0, 1500, { projection });
  const edited = { ...prefix, items: [message], responseEnd: 1 };
  expect(meter.recordTurn(missing, "m", 1, 1500, { projection: edited }).contextTokens).toBe(21);
  expect(meter.recordTurn(measured, "m", 2, 1500, { projection: { ...edited, responseEnd: undefined } }).contextTokens).toBe(21);
  expect(meter.buildContextHint()).toBeUndefined();
  expect(estimateItemTokens({ type: "reasoning", summary: "text", encrypted_content: "x".repeat(8000) })).toBe(1);
});

it("keeps a recent image under token pressure but honors actual payload limits", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fl-image-budget-"));
  try {
    const transcriptPath = path.join(dir, "transcript.json");
    for (const [reason, bytes] of [
      ["context_length_exceeded", false], ["HTTP 413: limit 100000 bytes", true],
      ["Request exceeds maximum size of 4MiB", true], ["Request exceeds maximum size of 4 MiB", true],
      ["Request too large: 140000 tokens exceeds maximum 128000 tokens", false],
    ] as const) {
      const items = [message, { ...message, content: "a".repeat(16000) }, image, message];
      fs.writeFileSync(transcriptPath, JSON.stringify({ items }, null, 2));
      const error = new Error(reason);
      const result = trimTranscriptForOverflowRecovery({ sessionDir: dir, transcriptPath, turn: 1, error, contextWindow: 2000 });
      expect(result.trimmed).toBe(true);
      const restored = JSON.parse(fs.readFileSync(transcriptPath, "utf8"));
      expect(restored.items.slice(1)).toEqual(bytes ? [message] : [image, message]);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("does not inflate a direct caller's last measurement from serialization growth", () => {
  const meter = new SessionMeter(2000);
  meter.recordTurn(measured, "m", 0);
  expect(meter.recordTurn(missing, "m", 0, 2000, { transcriptBytes: 2_000_000 }).contextTokens).toBe(120);
  expect(meter.recordTurn(missing, "m", 1, 2000, { transcriptBytes: 400 }).contextTokens).toBe(0);
});
