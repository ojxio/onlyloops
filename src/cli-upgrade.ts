import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { clearLine, cursorTo, type Interface } from "node:readline";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { version } from "./version.js";

const PACKAGE = "onlyloops";
const DAY = 86_400_000;
const packageDir = fileURLToPath(new URL("../", import.meta.url));
const run = promisify(execFile);

async function npm(args: string[], timeout: number, signal?: AbortSignal): Promise<string> {
  // Ignore project-local .npmrc and use the user's global install configuration.
  const { stdout } = await run("npm", args, { cwd: homedir(), timeout, signal, maxBuffer: 128 * 1024 });
  return stdout.trim();
}

function stable(value: unknown): string {
  if (typeof value !== "string" || !/^\d{1,10}\.\d{1,10}\.\d{1,10}$/.test(value)) {
    throw new Error(`Expected a stable version from ${PACKAGE}@latest.`);
  }
  return value;
}

export function isNewer(latest: string, current: string): boolean {
  const [base, prerelease] = current.split("+", 1)[0]!.split("-", 2);
  const installed = stable(base).split(".").map(Number);
  for (const [i, part] of stable(latest).split(".").entries()) {
    const delta = Number(part) - installed[i]!;
    if (delta) return delta > 0;
  }
  return prerelease !== undefined;
}

async function confirmUpgrade(): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Use --yes to upgrade non-interactively.");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question("Install this update globally? [y/N] ")).trim());
  } finally {
    rl.close();
  }
}

function globalInstall(root: string, dir: string): boolean {
  const target = path.join(root, PACKAGE);
  try {
    return lstatSync(target).isDirectory() && realpathSync(target) === realpathSync(dir);
  } catch {
    return false;
  }
}

const lookup = ["view", `${PACKAGE}@latest`, "version", "--fetch-retries=0"];

export async function upgradeCommand(args: string[], deps = { npm, confirmUpgrade, packageDir, version }) {
  const usage = "Usage: onlyloops upgrade [--check | --yes]\n  --check  Only check for updates\n  --yes    Install without prompting";
  if (args.includes("--help") || args.includes("-h")) return console.log(usage);
  if (args.length > 1 || args.some(arg => arg !== "--check" && arg !== "--yes")) throw new Error(usage);
  const latest = stable(await deps.npm(lookup, 15_000));
  console.log(`Installed: ${deps.version} | Latest: ${latest}`);
  if (!isNewer(latest, deps.version)) return console.log("No newer stable release available.");
  if (args.includes("--check")) return console.log("Update available. Run onlyloops upgrade to install.");
  const root = await deps.npm(["root", "-g"], 10_000);
  if (!globalInstall(root, deps.packageDir)) {
    throw new Error("This CLI is not the active global npm installation. For source checkouts, update via Git and rebuild. Otherwise use your original package manager.");
  }
  if (!args.includes("--yes") && !await deps.confirmUpgrade()) return console.log("Upgrade cancelled.");
  // Pin the confirmed version even if the registry tag moves during the prompt.
  await deps.npm(["install", "-g", `${PACKAGE}@${latest}`], 120_000);
  const manifest = JSON.parse(readFileSync(path.join(deps.packageDir, "package.json"), "utf8"));
  if (manifest.name !== PACKAGE || manifest.version !== latest) throw new Error("Could not verify the installed version. Run onlyloops --version.");
  console.log(`Updated to ${latest}. Restart running OnlyLoops sessions to use it.`);
}

export async function checkForUpdates(home: string, signal: AbortSignal, query = npm): Promise<string | undefined> {
  const file = path.join(home, "update-check.json");
  let latest: string | undefined;
  try {
    const cache = JSON.parse(readFileSync(file, "utf8"));
    const age = Date.now() - cache.checkedAt;
    if (age >= 0 && age < DAY) latest = stable(cache.latest);
  } catch { /* Missing or invalid cache. */ }
  if (!latest) {
    latest = stable(await query(lookup, 5_000, signal));
    await mkdir(home, { recursive: true });
    await writeFile(file, JSON.stringify({ latest, checkedAt: Date.now() }), { mode: 0o600 });
  }
  return isNewer(latest, version) ? `Update available: ${version} -> ${latest}. Run onlyloops upgrade.` : undefined;
}

export function startUpdateReminder(home: string, allowNetwork: boolean, rl: Interface) {
  if (!allowNetwork || !process.stdin.isTTY || !process.stdout.isTTY || process.env.CI || process.env.ONLYLOOPS_NO_UPDATE_CHECK) return;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let idle = true;
  const typing = () => { idle = false; };
  process.stdin.once("data", typing);
  rl.once("close", cancel);
  void checkForUpdates(home, controller.signal).then(message => {
    if (message && idle && !controller.signal.aborted) {
      cursorTo(process.stdout, 0);
      clearLine(process.stdout, 0);
      console.log(message);
      rl.prompt(true);
    }
  }).catch(() => { /* A failed background check must not disrupt the REPL. */ }).finally(() => {
    process.stdin.off("data", typing);
    rl.off("close", cancel);
  });
}
