import { printSubcommandHelp } from "../../cli-help.js";
import {
  killDetachedJob,
  listDetachedJobs,
  pollDetachedJob,
  type DetachedJobView,
} from "./index.js";

function resolveTargetSessionDir(flags: Record<string, string | boolean>): string {
  const fromFlag = typeof flags["session-dir"] === "string" ? flags["session-dir"].trim() : "";
  const fromEnv = process.env.ONLYLOOPS_SESSION?.trim() ?? "";
  const resolved = fromFlag || fromEnv;
  if (!resolved) {
    throw new Error("Missing session directory. Pass --session-dir <dir> or run inside a OnlyLoops session (ONLYLOOPS_SESSION).");
  }
  return resolved;
}

function parseNonNegInt(raw: string | boolean | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid integer for --${flag}: "${String(raw)}"`);
  }
  return Number.parseInt(raw.trim(), 10);
}

function parseNonNegNumber(raw: string | boolean | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new Error(`Invalid number for --${flag}: "${String(raw)}"`);
  }
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid number for --${flag}: "${raw}"`);
  return n;
}

function formatJobSummaryLine(j: DetachedJobView): string {
  const state = j.status === "running"
    ? `running pid=${j.pid ?? "?"}`
    : `exited(${j.exitCode ?? j.signal ?? "?"})`;
  const cmd = j.command.replace(/\s+/g, " ").slice(0, 80);
  return `${j.id}  ${state}  log=${j.logBytes}B (unread=${j.unreadBytes}B)  ${cmd}`;
}

export async function jobsCommand(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (flags.help) {
    printSubcommandHelp("jobs");
    return;
  }
  const sub = (positionals[0] ?? "list").toLowerCase();
  const asJson = Boolean(flags.json);
  const sessionDir = resolveTargetSessionDir(flags);

  if (sub === "list" || sub === "ls") {
    const jobs = listDetachedJobs(sessionDir);
    if (asJson) {
      console.log(JSON.stringify({ sessionDir, jobs }, null, 2));
      return;
    }
    if (jobs.length === 0) {
      console.log("No detached jobs in this session.");
      return;
    }
    for (const j of jobs) console.log(formatJobSummaryLine(j));
    return;
  }

  if (sub === "poll" || sub === "show" || sub === "logs") {
    const jobId = positionals[1];
    if (!jobId) throw new Error("Usage: onlyloops jobs poll <jobId> [--offset <bytes>] [--from-start] [--max-bytes <n>] [--wait <sec>] [--no-advance] [--json]");
    const res = await pollDetachedJob(sessionDir, jobId, {
      offset: parseNonNegInt(flags.offset, "offset"),
      fromStart: Boolean(flags["from-start"]),
      maxBytes: parseNonNegInt(flags["max-bytes"], "max-bytes"),
      waitSeconds: parseNonNegNumber(flags.wait, "wait"),
      updateCursor: !flags["no-advance"],
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const { job } = res;
    const state = job.status === "running"
      ? `running (pid=${job.pid ?? "?"}, pgid=${job.pgid ?? "?"})`
      : `exited (code=${job.exitCode ?? "null"}${job.signal ? `, signal=${job.signal}` : ""})`;
    console.log(`[job ${job.id}] status: ${state} | bytes: ${res.offset}..${res.nextOffset}/${res.logBytes}${res.hasMore ? " (more available)" : ""}`);
    if (job.logPath) console.log(`[log_path: ${job.logPath}]`);
    if (res.output) {
      process.stdout.write(res.output.endsWith("\n") ? res.output : res.output + "\n");
    } else {
      console.log("(no new output)");
    }
    return;
  }

  if (sub === "kill" || sub === "stop") {
    const jobId = positionals[1];
    if (!jobId) throw new Error("Usage: onlyloops jobs kill <jobId> [--signal TERM|KILL] [--json]");
    const rawSig = typeof flags.signal === "string" ? flags.signal.trim().toUpperCase() : "SIGTERM";
    const signal: "SIGTERM" | "SIGKILL" =
      rawSig === "KILL" || rawSig === "SIGKILL" || rawSig === "9"
        ? "SIGKILL"
        : rawSig === "TERM" || rawSig === "SIGTERM" || rawSig === "15"
          ? "SIGTERM"
          : (() => { throw new Error(`Unsupported --signal "${rawSig}". Use TERM or KILL.`); })();
    const res = killDetachedJob(sessionDir, jobId, signal);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.alreadyExited) {
      console.log(`Job ${jobId} has already exited.`);
    } else {
      console.log(`Sent ${signal} to job ${jobId} (pid=${res.job.pid ?? "?"}, pgid=${res.job.pgid ?? "?"}).`);
    }
    return;
  }

  throw new Error(`Unknown jobs subcommand "${sub}". Use: list, poll, kill (or --help).`);
}
