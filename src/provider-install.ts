import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

interface ProviderSource {
  kind: "agent-plan" | "feishu-tsp";
  registry: string;
  name: string;
}

// Accept a registry package page, never an arbitrary npm spec, tarball or command.
export function parseProviderSource(input: string, kind: ProviderSource["kind"]): ProviderSource {
  const match = /^https:\/\/([a-zA-Z0-9.-]+(?::\d{1,5})?)\/(@[a-z0-9][a-z0-9._-]*\/onlyloops-(?:agent-plan|feishu-tsp))\/?$/.exec(input.trim());
  const invalid = new Error(`Expected an HTTPS setup link ending in /@scope/onlyloops-${kind} from your administrator.`);
  if (!match || !match[1] || !match[2]?.endsWith(`/onlyloops-${kind}`) || !URL.canParse(input.trim())) throw invalid;
  const url = new URL(input.trim());
  if (url.host !== match[1].toLowerCase()) throw invalid;
  return { kind, registry: `${url.origin}/`, name: match[2] };
}

export const parseAgentPlanSource = (input: string) => parseProviderSource(input, "agent-plan");

function label(source: ProviderSource) {
  return source.kind === "agent-plan" ? "Agent Plan" : "Feishu provider";
}

function runNpm(dir: string, source: ProviderSource, signal: AbortSignal): Promise<void> {
  // Install outside the caller's project. Neither project nor user npm settings
  // should redirect the approved scope, enable scripts or change the prefix.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)));
  env.PATH = (env.PATH ?? "").split(path.delimiter).filter(dir => path.isAbsolute(dir) &&
    !dir.split(path.sep).includes("node_modules")).join(path.delimiter);
  for (const file of ["user.npmrc", "global.npmrc"]) fs.writeFileSync(path.join(dir, file), "", { flag: "wx" });
  fs.writeFileSync(path.join(dir, "package.json"), '{"private":true}', { flag: "wx" });
  const args = ["install", "--prefix", dir, `--registry=${source.registry}`,
    `--userconfig=${path.join(dir, "user.npmrc")}`, `--globalconfig=${path.join(dir, "global.npmrc")}`,
    "--ignore-scripts", "--no-audit", "--no-fund", "--include=optional", "--save-exact", "--prefer-online",
    "--fetch-retries=1", "--fetch-timeout=30000", `${source.name}@1`];
  const retry = source.kind === "agent-plan" ? "onlyloops login agent-plan" : "onlyloops feishu up";
  const timeout = AbortSignal.timeout(120_000);
  const stop = AbortSignal.any([signal, timeout]);
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    if (windows) args.unshift(path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"));
    const child = spawn(windows ? process.execPath : "npm", args, { cwd: dir, env, stdio: "ignore" });
    const abort = () => child.kill("SIGKILL");
    stop.addEventListener("abort", abort, { once: true });
    let failure: string | undefined;
    child.on("error", (error: NodeJS.ErrnoException) => { failure = error.code ?? "spawn"; });
    // Wait for close before removing the temporary install directory.
    child.once("close", code => {
      stop.removeEventListener("abort", abort);
      if (signal.aborted) return reject(new Error(`${label(source)} installation cancelled.`));
      if (timeout.aborted) return reject(new Error(`${label(source)} installation timed out.`));
      if (failure === "ENOENT") return reject(new Error(`Install npm and retry ${retry}.`));
      if (failure || code !== 0) return reject(new Error(`${label(source)} installation failed (${failure ?? code}). Check registry access and retry ${retry}.`));
      resolve();
    });
  });
}

function verifyInstall(dir: string, source: ProviderSource) {
  const key = `node_modules/${source.name}`;
  const root = path.join(dir, key);
  const invalid = new Error(`Could not verify the installed ${label(source)} package. Check the setup link and retry.`);
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"));
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    const entry = path.join(root, "dist", "index.js");
    if (pkg.name !== source.name || typeof pkg.version !== "string" || !/^1\.\d+\.\d+$/.test(pkg.version) ||
        lock.packages[key].version !== pkg.version || !fs.lstatSync(entry).isFile() ||
        fs.realpathSync(entry) !== path.join(fs.realpathSync(dir), key, "dist", "index.js")) throw invalid;
    for (const [name, record] of Object.entries<{ resolved: string; integrity: string }>(lock.packages)) {
      if (!name) continue;
      if (new URL(record.resolved).origin + "/" !== source.registry || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(record.integrity)) throw invalid;
    }
    return { root, version: pkg.version as string };
  } catch { throw invalid; }
}

export async function installProvider(target: string, source: ProviderSource, signal: AbortSignal) {
  if (signal.aborted) throw new Error(`${label(source)} installation cancelled.`);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(parent, `.${source.kind}-`));
  try {
    await runNpm(dir, source, signal);
    const { root, version } = verifyInstall(dir, source);
    if (signal.aborted) throw new Error(`${label(source)} installation cancelled.`);
    // Creating the link atomically also prevents replacing a concurrent or manual install.
    if (source.kind === "feishu-tsp") {
      fs.symlinkSync(path.relative(parent, path.join(root, "dist", "index.js")), target, "file");
    } else if (process.platform === "win32") fs.symlinkSync(root, target, "junction");
    else fs.symlinkSync(path.relative(parent, root), target, "dir");
    return version;
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`${label(source)} installation changed during setup. Check the provider and retry.`);
    }
    throw error;
  }
}

// Keep termination handling local to the CLI while npm owns a staging directory.
export async function installForCli(target: string, source: ProviderSource, controller = new AbortController()) {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let interrupted: NodeJS.Signals | undefined;
  const terminate = (signal: NodeJS.Signals) => {
    interrupted ??= signal;
    controller.abort();
  };
  for (const signal of signals) process.on(signal, terminate);
  try {
    return await installProvider(target, source, controller.signal);
  } finally {
    // npm has closed and any incomplete staging has been removed. Restore the
    // default exit signal without delivering it twice to existing listeners.
    for (const signal of signals) process.off(signal, terminate);
    if (interrupted && !process.listenerCount(interrupted)) process.kill(process.pid, interrupted);
  }
}
