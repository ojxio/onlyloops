import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function servicePaths(profile: string, platform = process.platform, home = homedir()) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(profile)) {
    throw new Error("Service profiles require 1–128 letters, digits, dots, underscores or hyphens, starting with a letter or digit.");
  }
  if (platform !== "linux" && platform !== "darwin") throw new Error("Services require Linux or macOS. Use onlyloops feishu start.");
  const mac = platform === "darwin";
  const name = mac ? `com.onlyloops.feishu.${profile}` : `onlyloops-feishu-${profile}.service`;
  const file = mac ? path.join(home, "Library/LaunchAgents", `${name}.plist`) : path.join(home, ".config/systemd/user", name);
  const log = path.join(home, `.onlyloops/logs/feishu-${profile}.log`);
  // A case-insensitive volume can alias two different profile names.
  for (const dest of [file, log]) {
    if (existsSync(dest) && !readdirSync(path.dirname(dest)).includes(path.basename(dest))) {
      throw new Error(`Profile name conflicts with the casing of an existing file: ${dest}`);
    }
  }
  return { mac, profile, name, file, log };
}

export function hasMultipleServices(platform = process.platform, home = homedir()) {
  if (platform !== "linux" && platform !== "darwin") return false;
  const mac = platform === "darwin";
  const dir = path.join(home, mac ? "Library/LaunchAgents" : ".config/systemd/user");
  const pattern = mac ? /^com\.onlyloops\.feishu\..+\.plist$/ : /^onlyloops-feishu-.+\.service$/;
  try {
    return readdirSync(dir).filter(name => pattern.test(name)).length > 1;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

type Service = ReturnType<typeof servicePaths>;

function xml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function specifiers(value: string) { return value.replaceAll("%", "%%"); }
function quoted(value: string) { return JSON.stringify(specifiers(value)); }

export function renderService(service: Service, args: string[], cwd = process.cwd(), env = process.env) {
  const { name, log, mac } = service;
  const profileArgs = args.some(arg => arg.startsWith("--app-id=")) ? [] : [`--profile=${service.profile}`];
  const argv = [process.execPath, path.resolve(process.argv[1]!), "feishu", "start", ...profileArgs, ...args];
  const vars = { PATH: env.PATH || "/usr/local/bin:/usr/bin:/bin",
    ...(env.ONLYLOOPS_HOME ? { ONLYLOOPS_HOME: env.ONLYLOOPS_HOME } : {}) };
  if ([...argv, cwd, log, ...Object.values(vars)].some(v => /[\x00-\x1f]/.test(v))) throw new Error("Control characters in service settings");
  if (mac) return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${name}</string>
  <key>ProgramArguments</key><array>
${argv.map(a => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(cwd)}</string>
  <key>EnvironmentVariables</key><dict>
${Object.entries(vars).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
  // A final backslash joins the next directive onto an unquoted systemd path.
  if ([cwd, log].some(value => value.endsWith("\\"))) {
    throw new Error("Systemd service paths cannot end in a backslash. Run from another directory.");
  }
  return `[Unit]
Description=OnlyLoops Feishu ${service.profile}
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=${specifiers(cwd)}
${Object.entries(vars).map(([k, v]) => `Environment=${quoted(`${k}=${v}`)}`).join("\n")}
ExecStart=${argv.map(a => quoted(a).replaceAll("$", () => "$$")).join(" ")}
Restart=always
RestartSec=3
StandardOutput=append:${specifiers(log)}
StandardError=append:${specifiers(log)}

[Install]
WantedBy=default.target
`;
}

function execute(bin: string, args: string[], timeout = 120000) {
  return spawnSync(bin, args, { encoding: "utf8", timeout });
}

export async function manageService(service: Service, command: string, args: string[] = [], run = execute) {
  const { name, file, log, mac, profile } = service;
  const domain = `gui/${process.getuid?.()}`;
  const target = `${domain}/${name}`;
  const bin = mac ? "launchctl" : "systemctl";
  function ctl(...params: string[]) {
    const result = run(bin, mac ? params : ["--user", ...params]);
    if (result.status !== 0) {
      if (mac && params[0] === "bootout" && [3, 36, 113].includes(result.status ?? -1)) return "";
      const reason = result.error?.message || result.stderr?.trim() || `exit ${result.status}`;
      throw new Error(`${mac ? bin : "systemctl --user"} ${params[0]} failed (${reason}). Check your ${mac ? "GUI login" : "systemd user"} session. Run onlyloops feishu start --profile ${profile} with the same options in the foreground or under tmux for background use.`);
    }
    return result.stdout;
  }
  function agentInfo(timeout = 10000) {
    const result = run("launchctl", ["print", target], timeout);
    if (result.status === 113) return undefined;
    if (result.status !== 0) {
      throw new Error(`launchctl print ${target} failed: ${result.error?.message || result.stderr?.trim() || result.status}`);
    }
    return result.stdout;
  }
  if (mac) ctl("print-disabled", domain);
  else ctl("show", "--property=Version");
  const installed = existsSync(file);
  const info = mac ? agentInfo() : undefined;
  if (command === "status") {
    const state = mac ? info ?? "" : ctl("show", name, "--property=ActiveState,MainPID,LoadState");
    const status = mac ? state.match(/^\s*state = (.+)$/m)?.[1] : state.match(/^ActiveState=(.+)$/m)?.[1];
    const pid = state.match(/^\s*(?:pid = |MainPID=)(\d+)$/m)?.[1];
    return `Profile: ${profile}\nStatus: ${installed ? status || "stopped" : "not installed"}\nPID: ${Number(pid) ? pid : "-"}\nLog: ${log}`;
  }
  const install = command === "up" || command === "install";
  if (!installed && !install) throw new Error(`No service for ${profile}. Run onlyloops feishu up --profile ${profile} first.`);
  if (install) {
    const content = renderService(service, args);
    for (const dest of [file, log]) mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    closeSync(openSync(log, "a", 0o600));
    const tmp = `${file}.${randomUUID()}`;
    try {
      writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
      renameSync(tmp, file);
    } finally { rmSync(tmp, { force: true }); }
  }
  const stop = command === "stop" || command === "uninstall";
  if (mac && command === "restart" && info !== undefined) {
    ctl("kickstart", "-k", target);
  } else if (mac) {
    if (command === "stop") ctl("disable", target);
    if (info !== undefined) {
      ctl("bootout", target);
      // Even exit 0 can mean launchd is still waiting for SIGTERM cleanup.
      const deadline = performance.now() + 10000;
      for (;;) {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) throw new Error(`Timed out waiting for launchd to unload ${target}. Check launchctl print ${target} and retry.`);
        if (agentInfo(remaining) === undefined) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    if (!stop) {
      ctl("enable", target);
      ctl("bootstrap", domain, file);
    }
  } else if (stop) {
    ctl("disable", "--now", name);
  } else {
    if (install) ctl("daemon-reload");
    ctl("enable", name);
    ctl("restart", name);
  }
  if (command === "uninstall") {
    rmSync(file);
    if (mac) ctl("enable", target); // Clear any persistent stop override.
    else ctl("daemon-reload");
  }
  return `${name}: ${stop ? command === "stop" ? "stopped" : "uninstalled" : "start requested"}. Log: ${log}`;
}

export function showLogs({ log }: Service, lines = "50", follow = false) {
  if (!existsSync(log)) throw new Error(`No log yet: ${log}`);
  const result = spawnSync("tail", ["-n", lines, ...(follow ? ["-f"] : []), "--", log], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.signal !== "SIGINT") throw new Error(`Cannot read ${log}`);
}
