import { bashCommand } from "../../bash-command.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type SandboxMode = "off" | "workspace-write" | "read-only";

export interface SandboxCapabilities {
  platform: NodeJS.Platform;
  bwrapPath?: string;
  seatbeltPath?: string;
  supported: boolean;
}

export function detectSandboxCapabilities(): SandboxCapabilities {
  const platform = process.platform;
  if (platform === "linux") {
    const bwrapPath = whichSync("bwrap");
    return { platform, bwrapPath, supported: Boolean(bwrapPath) };
  }
  if (platform === "darwin") {
    const seatbeltPath = fs.existsSync("/usr/bin/sandbox-exec") ? "/usr/bin/sandbox-exec" : undefined;
    return { platform, seatbeltPath, supported: Boolean(seatbeltPath) };
  }
  return { platform, supported: false };
}

export function buildSandboxSpawn(options: {
  mode: SandboxMode;
  command: string;
  cwd: string;
  sessionDir: string;
  extraWritablePaths?: string[];
  allowNetwork?: boolean;
}): { command: string; args: string[]; backend: string } | undefined {
  if (options.mode === "off") return undefined;

  const caps = detectSandboxCapabilities();
  const realOrResolve = (p: string) => {
    const resolved = path.resolve(p);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  };
  const realCwd = realOrResolve(options.cwd);
  const writableDirs = new Set<string>([realOrResolve(options.sessionDir), realOrResolve("/tmp")]);
  if (options.mode === "workspace-write") {
    writableDirs.add(realCwd);
  }
  for (const extra of options.extraWritablePaths ?? []) {
    if (extra) writableDirs.add(realOrResolve(extra));
  }

  if (caps.platform === "linux" && caps.bwrapPath) {
    const args: string[] = [
      "--die-with-parent",
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
    ];
    if (options.allowNetwork === false) {
      args.push("--unshare-net");
    }
    for (const dir of writableDirs) {
      if (fs.existsSync(dir)) {
        args.push("--bind", dir, dir);
      }
    }
    args.push("--chdir", realCwd, "--", "bash", "-lc", bashCommand(options.command));
    return { command: caps.bwrapPath, args, backend: "bwrap" };
  }

  if (caps.platform === "darwin" && caps.seatbeltPath) {
    const allowWriteClauses = [...writableDirs]
      .map((d) => `(subpath "${d.replace(/"/g, '\\"')}")`)
      .join(" ");
    const netClause = options.allowNetwork === false ? "(deny network*)" : "(allow network*)";
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      `(allow file-write* ${allowWriteClauses} (literal "/dev/null") (literal "/dev/tty"))`,
      netClause,
    ].join("\n");
    return {
      command: caps.seatbeltPath,
      args: ["-p", profile, "bash", "-lc", bashCommand(options.command)],
      backend: "seatbelt",
    };
  }

  throw new Error(
    `Sandbox mode "${options.mode}" requested, but no native OS sandbox backend (bwrap on Linux / sandbox-exec on macOS) is available.`,
  );
}

function whichSync(bin: string): string | undefined {
  try {
    const out = execFileSync("which", [bin], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}
