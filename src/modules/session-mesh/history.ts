import fs from "node:fs";
import path from "node:path";
import { parseAndValidateTranscript } from "../../core/transcript.js";
import type { UserPromptInput } from "../../core/types.js";
import { summarizeUserPrompt } from "../multimodal/index.js";
import type { SessionTurn } from "./types.js";

export function recentTurns(dir: string, memory: SessionTurn[], limit: number): SessionTurn[] {
  if (memory.length >= limit) return memory.slice(-limit);
  const disk: SessionTurn[] = [];
  let prompt: string | undefined;
  let answer: string | undefined;
  try {
    const raw = fs.readFileSync(path.join(dir, "transcript.json"), "utf8");
    for (const item of parseAndValidateTranscript(raw)) {
      if (item.type !== "message") continue;
      const text = typeof item.content === "string" ? item.content : summarizeUserPrompt(item.content as UserPromptInput);
      if (item.role === "user") {
        if (prompt !== undefined && answer !== undefined) disk.push({ prompt, answer });
        prompt = text;
        answer = undefined;
      } else if (item.role === "assistant") answer = text;
    }
    if (prompt !== undefined && answer !== undefined) disk.push({ prompt, answer });
  } catch {
    return memory.slice();
  }
  // The live transcript normally already contains the first in-memory turns.
  let overlap = Math.min(disk.length, memory.length);
  while (overlap && !disk.slice(-overlap).every((t, i) => t.prompt === memory[i]?.prompt && t.answer === memory[i]?.answer)) overlap--;
  return disk.concat(memory.slice(overlap)).slice(-limit);
}
