import fs from "node:fs";
import path from "node:path";
import { CliError } from "./ui/result.js";
import type { ReasoningEffort } from "./core/types.js";

export interface ParsedArgs {
  command?: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
  images: string[];
  extensions: string[];
}

export function parseArgs(argv: string[]): ParsedArgs {
  if (argv.length === 1 && (argv[0] === "version" || argv[0] === "help")) argv = [`--${argv[0]}`];
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  const images: string[] = [];
  const extensions: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if ((positionals[0] === "login" || positionals[0] === "init") &&
        (argv.includes("--json") || argv.includes("--yes") || argv.includes("--reuse")) &&
        ((token.startsWith("-") && !token.startsWith("--") && token !== "-h") || /^--(image|extension)(=|$)/.test(token))) {
      const command = `onlyloops ${positionals[0]}`;
      throw new CliError("usage_error", 2, [{ message: "Task flags are not accepted during setup." }], [`${command} --help`], command);
    }
    // Session listings never accept task flags. Reject them before generic
    // parsing can consume the next option (including --json) as their value.
    if (positionals[0] === "sessions" && token.startsWith("-") && token !== "-h" &&
        !/^--(?:limit|cursor|cwd|sessions-dir|full|json|help)(?:=|$)/.test(token)) {
      throw new CliError("usage_error", 2, [{ message: `Unexpected sessions option ${token.split("=")[0]}` }], ["onlyloops sessions --help"]);
    }
    if (positionals[0] === "search" && token.startsWith("-") && token !== "-h" && token !== "-C" && token !== "--" &&
        !/^--(?:cwd|type|since|session|scope|include-abandoned|include-current|flat|limit|around|context|full|sessions-dir|json|help)(?:=|$)/.test(token)) {
      throw new CliError("usage_error", 2, [{ message: `Unexpected search option ${token.split("=")[0]}` }], ["onlyloops search --help"], "onlyloops search");
    }
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        const key = token.slice(2, eq);
        const val = token.slice(eq + 1);
        if (key === "image") {
          if (!val.trim()) throw new Error("Missing value for --image");
          images.push(val);
        } else if (key === "extension") {
          if (!val.trim()) throw new Error("Missing value for --extension");
          extensions.push(val);
        } else if (key === "append-system-prompt-file") {
          if (!val.trim()) throw new Error("Missing value for --append-system-prompt-file");
          flags[key] = val;
        } else flags[key] = val;
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (key === "image" || key === "extension") {
          if (!next || next.startsWith("-")) throw new Error(`Missing value for --${key}`);
          (key === "image" ? images : extensions).push(next);
          i += 1;
        } else if (key === "append-system-prompt") {
          if (next === undefined) throw new Error("Missing value for --append-system-prompt");
          flags[key] = next;
          i += 1;
        } else if (key === "append-system-prompt-file") {
          if (!next || !next.trim() || next.startsWith("-")) {
            throw new Error("Missing value for --append-system-prompt-file");
          }
          flags[key] = next;
          i += 1;
        } else if (next && !next.startsWith("-") && !["yes", "reuse", "full", "flat", "include-abandoned", "include-current", "urgent", "no-report-back", "json", "im-json", "feishu-json", "no-net", "no-project-agents", "no-extensions", "allow-project-extensions", "approve", "no-approve", "continue", "schema", "help", "version", "list", "all", "force", "key-stdin", "no-browser", "from-start", "no-advance"].includes(key)) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === "-i" || token === "-e") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new Error(`Missing value for ${token}`);
      (token === "-i" ? images : extensions).push(next);
      i += 1;
    } else if (token === "-p" || token === "-m" || token === "-s") {
      const key = token === "-p" ? "prompt" : token === "-m" ? "model" : "sandbox";
      const next = argv[i + 1];
      if (!next && token === "-p") throw new Error("Missing value for -p");
      if (next) {
        flags[key] = next;
        i += 1;
      }
    } else if (token === "-c") {
      flags.continue = true;
    } else if (token === "-r") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        flags.resume = next;
        i += 1;
      } else {
        flags.resume = true;
      }
    } else if (token === "-C" && positionals[0] === "search") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) throw new CliError("usage_error", 2, [{ message: "Missing value for -C" }], ["onlyloops search --help"], "onlyloops search");
      flags.context = next;
      i += 1;
    } else if (token === "-h") {
      flags.help = true;
    } else {
      positionals.push(token);
    }
  }

  const subcommands = new Set(["init", "login", "logout", "models", "doctor", "providers", "mcp", "skill", "trust", "peer", "session", "sessions", "search", "jobs", "tree", "fork", "xray", "acp", "daemon", "run"]);
  const first = positionals[0];
  if (first && subcommands.has(first)) {
    return { command: first, positionals: positionals.slice(1), flags, images, extensions };
  }
  return { command: undefined, positionals, flags, images, extensions };
}

export function parsePositiveInt(raw: string | boolean | undefined, flagName: string): number | undefined {
  if (raw === undefined || raw === false) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid --${flagName} value "${String(raw)}": expected a positive integer.`);
  }
  return n;
}

export function parseReasoningEffort(raw: string | boolean | undefined): ReasoningEffort | undefined {
  if (raw === undefined || raw === false) return undefined;
  if (raw === "off" || raw === "minimal" || raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh") return raw;
  throw new Error(`Invalid --reasoning-effort value "${String(raw)}": expected off | minimal | low | medium | high | xhigh.`);
}

export function resolveAppendSystemPrompt(
  flags: Record<string, string | boolean>,
  cwd: string,
): string | undefined {
  const parts: string[] = [];
  const fileFlag = flags["append-system-prompt-file"];
  if (fileFlag === true || (typeof fileFlag === "string" && !fileFlag.trim())) {
    throw new Error("Missing value for --append-system-prompt-file");
  }
  if (typeof fileFlag === "string") {
    const filePath = path.resolve(cwd, fileFlag);
    const content = fs.readFileSync(filePath, "utf-8").trim();
    if (content) parts.push(content);
  }
  const inlineFlag = flags["append-system-prompt"];
  if (inlineFlag === true) throw new Error("Missing value for --append-system-prompt");
  if (typeof inlineFlag === "string" && inlineFlag.trim()) {
    parts.push(inlineFlag.trim());
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

