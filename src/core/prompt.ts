import os from "node:os";
import type { ToolSpec } from "./types.js";

/**
 * FreeHand-faithful minimal descriptive prompt (~200 words).
 * Modules may append at most short factual runtime lines (e.g. sandbox boundary) via promptFragment().
 */
export function buildSystemPrompt(options: {
  transcriptPath: string;
  extraFragments?: string[];
}): string {
  const sections = [
    "You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.",
    "Tool: bash.",
    `Your editable context is stored in ${options.transcriptPath}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. To view a local image, add its data URL as image_url in an input_image transcript part; it will be sent on the next turn. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work.`,
    "After each turn the framework may append one line with turn, context size, tokens, cost, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.",
  ];

  for (const frag of options.extraFragments ?? []) {
    const trimmed = frag.trim();
    if (trimmed) sections.push(trimmed);
  }
  return sections.join("\n\n") + "\n";
}

export function buildBashToolSpecs(options?: {
  user?: string;
  workdir?: string;
  defaultTimeoutSeconds?: number;
}): ToolSpec[] {
  let user = options?.user;
  if (!user) {
    try {
      user = os.userInfo().username || "user";
    } catch {
      user = process.env.USER || "user";
    }
  }
  const workdir = options?.workdir ?? process.cwd();
  const timeout = options?.defaultTimeoutSeconds ?? 120;

  return [
    {
      type: "function",
      name: "bash",
      description:
        `Run a bash command (bash -lc) as ${user} in ${workdir}. Returns combined stdout+stderr and exit code; ` +
        `the process group is killed after timeout_s seconds (default ${timeout}s). Poll returned job IDs before dependent work.`,
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          description: {
            type: "string",
            description: "Concise active-voice description of what this command does (5-12 words).",
          },
          yield_s: { type: "integer", minimum: 0, description: "Seconds before automatic backgrounding (default 10). For long polls, exceed the poll duration. Use timeout_s to wait until exit or timeout." },
          timeout_s: { type: "integer", description: "Seconds before killing the process group." },
        },
        required: ["command", "description"],
        additionalProperties: false,
      },
    },
  ];
}
