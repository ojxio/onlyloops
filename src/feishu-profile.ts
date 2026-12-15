import { spawnSync } from "node:child_process";
import { MissingCli, withCli } from "./feishu-auth.js";

export function environmentProfile() {
  return process.env.LARK_CLI_PROFILE?.trim() || process.env.LARKSUITE_CLI_PROFILE?.trim() || undefined;
}

function runProfile(args: string[]) {
  const result = spawnSync("lark-cli", ["profile", ...args], {
    encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") throw new MissingCli();
  if (result.status !== 0) {
    const hint = args[0] === "use" ? "Check the name or previous selection with onlyloops feishu profile list." : "Check lark-cli configuration or specify --profile.";
    throw new Error(`lark-cli profile ${args[0]} failed (${code ?? result.signal ?? result.status}). ${hint}`);
  }
  return result.stdout;
}

function profiles() {
  const raw = runProfile(["list"]);
  let rows: unknown;
  try { rows = JSON.parse(raw); } catch { /* Never print raw profile or account data. */ }
  if (!Array.isArray(rows) || rows.some(row => typeof row?.name !== "string" || !row.name.trim() ||
      /[\x00-\x1f\x7f]/.test(row.name) || typeof row.active !== "boolean")) {
    throw new Error("Unexpected lark-cli profile list output. Update lark-cli or specify --profile.");
  }
  return rows as { name: string; active: boolean }[];
}

export function currentProfile() {
  const rows = profiles();
  if (!rows.length) return "default";
  const active = rows.filter(row => row.active);
  const [selected] = active;
  if (!selected || active.length !== 1) throw new Error("No unique current profile. Run onlyloops feishu profile use <name> or specify --profile.");
  return selected.name;
}

function reportOverride() {
  const override = environmentProfile();
  if (override) console.error(`Environment override: ${override}. Unset LARK_CLI_PROFILE and LARKSUITE_CLI_PROFILE to follow the saved selection.`);
}

function listProfiles() {
  const rows = profiles();
  if (!rows.length) console.log("No profiles. Run onlyloops feishu auth to create one.");
  for (const row of rows) console.log(`${row.name}${row.active ? " (current)" : ""}`);
  reportOverride();
}

export async function manageProfiles(target?: string, prompt?: (question: string) => Promise<string>) {
  if (!target) return withCli(listProfiles, prompt);
  // Only retry a missing executable before the switch. Repeating `use -` would undo it.
  await withCli(() => runProfile(["use", "--", target]), prompt);
  console.log(`Current lark-cli profile: ${currentProfile()}`);
  reportOverride();
}
