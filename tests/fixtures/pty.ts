import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { onTestFinished } from "vitest";

// util-linux script owns the master. Signal the exec'd program, not script.
export function nodePty(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const vars: NodeJS.ProcessEnv = { ...env, SHELL: "/bin/sh", TERM: "xterm" };
  const argv = [process.execPath, ...args].map((arg, i) => {
    vars[`PTY_ARG_${i}`] = arg;
    return `"$PTY_ARG_${i}"`;
  });
  const child = spawn("script", ["-qec", `stty cols 100 rows 24; exec ${argv.join(" ")}`, "/dev/null"], {
    cwd, env: vars, timeout: 7000,
  });
  const closed = once(child, "close");
  onTestFinished(async () => { child.kill(); await closed; });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", data => { output = (output + data).slice(-65536); });
  return {
    child, closed, get output() { return output; },
    signal(name: "SIGINT" | "SIGTERM" | "SIGHUP") {
      const pid = Number(readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8").trim());
      if (!Number.isSafeInteger(pid) || pid <= 1 || child.exitCode !== null || child.signalCode) throw Error("Invalid PTY target");
      process.kill(pid, name);
    },
  };
}
