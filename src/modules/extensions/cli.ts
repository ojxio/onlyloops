import path from "node:path";
import { loadOnlyloopsSettings } from "../user-instructions/settings.js";
import {
  listProjectTrust,
  removeProjectTrust,
  resolveProjectTrust,
  setProjectTrust,
} from "./trust.js";

function printTrustHelp(): void {
  console.log(`Usage: onlyloops trust <allow|deny|remove|list|status> [dir] [options]

Manage persistent project trust decisions (~/.onlyloops/trust.json) governing
repository-local extensions (.onlyloops/extensions and project settings.json extensions).

Subcommands:
  onlyloops trust allow [dir] [--json]       Trust directory (defaults to --cwd or process.cwd())
  onlyloops trust deny [dir] [--json]        Explicitly deny directory
  onlyloops trust remove [dir] [--json]      Remove saved decision for directory
  onlyloops trust list [--json]              List all saved trust decisions
  onlyloops trust status [dir] [--json]      Show effective trust status for directory`);
}

export async function trustCommand(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const sub = positionals[0];
  if (flags.help || !sub || sub === "help") {
    printTrustHelp();
    return;
  }

  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const onlyloopsHome = typeof flags["onlyloops-home"] === "string" ? path.resolve(flags["onlyloops-home"]) : undefined;
  const json = Boolean(flags.json);
  const targetDir = positionals[1] ? path.resolve(cwd, positionals[1]) : cwd;

  if (sub === "allow" || sub === "deny") {
    const entry = setProjectTrust(targetDir, sub, { onlyloopsHome });
    if (json) {
      console.log(JSON.stringify(entry, null, 2));
      return;
    }
    console.log(`Saved project trust: ${entry.decision} ${entry.path}`);
    return;
  }

  if (sub === "remove" || sub === "rm" || sub === "clear") {
    const removed = removeProjectTrust(targetDir, { onlyloopsHome });
    if (json) {
      console.log(JSON.stringify({ path: targetDir, removed }, null, 2));
      return;
    }
    console.log(removed ? `Removed project trust entry for ${targetDir}` : `No saved trust entry for ${targetDir}`);
    return;
  }

  if (sub === "list") {
    const entries = listProjectTrust({ onlyloopsHome });
    if (json) {
      console.log(JSON.stringify(entries, null, 2));
      return;
    }
    if (entries.length === 0) {
      console.log("No saved project trust entries.");
      return;
    }
    for (const e of entries) {
      console.log(`- [${e.decision}] ${e.path} (${e.updatedAt})`);
    }
    return;
  }

  if (sub === "status") {
    const { settings } = loadOnlyloopsSettings({ onlyloopsHome, cwd: targetDir });
    const resolved = resolveProjectTrust(targetDir, {
      onlyloopsHome,
      defaultTrust: settings.defaultProjectTrust,
    });
    if (json) {
      console.log(JSON.stringify(resolved, null, 2));
      return;
    }
    const via = resolved.matchedPath ? ` (matched ${resolved.matchedPath})` : "";
    console.log(`${resolved.decision} (${resolved.source}${via}) -> ${resolved.canonicalCwd}`);
    if (resolved.error) {
      console.error(`[trust:error] ${resolved.error}`);
    }
    return;
  }

  throw new Error(`Unknown trust subcommand "${sub}". Expected: allow | deny | remove | list | status.`);
}
