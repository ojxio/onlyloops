import path from "node:path";
import { discoverPromptTemplates, discoverSkills, loadSkillContent } from "./index.js";

function printSkillHelp(): void {
  console.log(`Usage: onlyloops skill <list|show|prompts> [options]

Discover and inspect progressive-disclosure Agent Skills and Prompt Templates.

Subcommands:
  onlyloops skill list [--builtins] [--json] [--cwd <dir>]            List discovered skills and diagnostics
  onlyloops skill show <name> [--json] [--cwd <dir>]     Print full SKILL.md content for a skill
  onlyloops skill prompts [--json] [--cwd <dir>]         List discovered prompt templates`);
}

export async function skillCommand(
  positionals: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const sub = positionals[0];
  if (flags.help || !sub || sub === "help") {
    printSkillHelp();
    return;
  }

  const cwd = typeof flags.cwd === "string" ? path.resolve(flags.cwd) : process.cwd();
  const onlyloopsHome = typeof flags["onlyloops-home"] === "string" ? path.resolve(flags["onlyloops-home"]) : undefined;
  const json = Boolean(flags.json);

  if (sub === "list") {
    const result = discoverSkills({ cwd, onlyloopsHome, includeBuiltins: Boolean(flags.builtins) });
    if (json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (result.skills.length === 0) {
      console.log("No skills discovered. Add SKILL.md files under ~/.onlyloops/skills/ or .onlyloops/skills/.");
    } else {
      for (const s of result.skills) {
        const tag = s.disableModelInvocation ? " [manual-only]" : "";
        console.log(`- ${s.name} (${s.source}${tag}): ${s.description}\n  ${s.filePath}`);
      }
    }
    for (const d of result.diagnostics) {
      process.stderr.write(`[skill:${d.level}] ${d.path}: ${d.message}\n`);
    }
    return;
  }

  if (sub === "show") {
    const name = positionals[1];
    if (!name) throw new Error("Usage: onlyloops skill show <name> [--json] [--cwd <dir>]");
    const loaded = loadSkillContent(name, { cwd, onlyloopsHome, includeBuiltins: true });
    if (!loaded) {
      throw new Error(`Skill "${name}" not found. Run "onlyloops skill list" to see available skills.`);
    }
    if (json) {
      console.log(JSON.stringify({ ...loaded.skill, body: loaded.body }, null, 2));
      return;
    }
    console.log(`# ${loaded.skill.name}\nSource: ${loaded.skill.filePath}\nBaseDir: ${loaded.skill.baseDir}\n\n${loaded.body}`);
    return;
  }

  if (sub === "prompts") {
    const templates = discoverPromptTemplates({ cwd, onlyloopsHome });
    if (json) {
      console.log(JSON.stringify(templates, null, 2));
      return;
    }
    if (templates.length === 0) {
      console.log("No prompt templates discovered. Add .md files under ~/.onlyloops/prompts/ or .onlyloops/prompts/.");
      return;
    }
    for (const t of templates) {
      console.log(`- /${t.name} (${t.source}): ${t.description}\n  ${t.filePath}`);
    }
    return;
  }

  throw new Error(`Unknown skill subcommand "${sub}". Expected: list | show | prompts.`);
}
