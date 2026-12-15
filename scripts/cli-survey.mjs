// Offline characterization, not an assertion that today's behavior is correct.
// Run after building. No developer HOME, PATH, API keys or services are used.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const revision = execFileSync("git", ["log", "-1", "--format=%h", "--", "src"], {
  cwd: new URL("../", import.meta.url),
  encoding: "utf8",
}).trim();
const cases = [
  "version",
  "--version",
  "version --json",
  "help",
  "doctor",
  "providers --json",
  "providers --typo --json",
  "provdiers --json",
  "init --json",
  "init --detect --json",
  "login --json",
  "login --list --json",
  "models list --json",
  "models validate --json",
  "models init --dry-run --json",
  "models init --help",
  "sessions --json",
  "jobs poll --json",
  "session list --json",
  "jobs list --json",
  "trust status --json",
  "trust allow --dry-run --json",
  "skill list --json",
  "feishu profile list --json",
  "feishu doctor --profile fixture",
  "upgrade --check --json",
  "mcp servers --json",
  "run hello --json",
  "run --json",
  "peer list --json",
  "acp",
].map((command) => ({ command }));
cases.push(
  ...[
    "init --json",
    "provdiers --json",
    "run hello --json",
    "run hello --json --max-turns 1",
    "run --json",
    "run hello --model --json",
  ].map((command) => ({ command, fixture: true })),
);

// A synthetic local provider. Never open a socket or invoke model tools.
const mock = `globalThis.fetch = async url => {
  if (String(url) !== 'http://127.0.0.1:1/v1/chat/completions') throw Error('Unexpected request');
  console.error('SURVEY_MODEL_REQUEST');
  return Response.json({choices:[{message:{content:'fixture'},finish_reason:'stop'}]});
};`;
function shape(out) {
  if (!out.trim()) return "empty";
  try {
    return Array.isArray(JSON.parse(out)) ? "array" : "JSON";
  } catch {}
  try {
    return out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).type)
      .join(",");
  } catch {
    return "text";
  }
}
console.log(
  "# CLI characterization on " +
    revision +
    " with Node " +
    process.version +
    "\n\nGenerated with `node scripts/cli-survey.mjs` after building. Each row uses a fresh temporary home, a separate workspace, closed stdin and no external executables on PATH. The local fixture answers model requests in memory. The Requests column counts calls to this fixture. Files created lists newly present top-level entries, including directories. It does not detect transient writes. The diagnostic column is truncated.\n",
);
console.log("| Setup | Command | Exit | stdout | Requests | stderr (first line) | Files created |");
console.log("|---|---|---:|---|---:|---|---|");
for (const { command, fixture } of cases) {
  const home = mkdtempSync(join(tmpdir(), "fl-survey-"));
  try {
    const cwd = join(home, "workspace"),
      bin = join(home, "bin");
    mkdirSync(cwd);
    mkdirSync(bin);
    if (fixture)
      writeFileSync(
        join(home, "models.json"),
        JSON.stringify({
          providers: {
            local: {
              baseUrl: "http://127.0.0.1:1/v1",
              api: "openai-completions",
              models: [{ id: "fixture" }],
            },
          },
        }),
      );
    const before = new Set(readdirSync(home, { recursive: true }));
    const child = spawnSync(
      process.execPath,
      ["--import", "data:text/javascript," + encodeURIComponent(mock), cli, ...command.split(" ")],
      {
        cwd,
        encoding: "utf8",
        timeout: 4000,
        input: "",
        env: { HOME: home, ONLYLOOPS_HOME: home, PATH: bin, ONLYLOOPS_AGENT_PLAN_PORT: "0" },
      },
    );
    if (child.error) throw child.error;
    const added = new Set(
      readdirSync(home, { recursive: true })
        .filter((f) => !before.has(f))
        .map((f) => f.split("/")[0]),
    );
    const requests = (child.stderr.match(/SURVEY_MODEL_REQUEST/g) ?? []).length;
    const diagnostic = child.stderr
      .replaceAll("SURVEY_MODEL_REQUEST\n", "")
      .split("\n")[0]
      .replaceAll(home, "$HOME")
      .replaceAll("|", "/")
      .slice(0, 84);
    console.log(
      `| ${fixture ? "local" : "empty"} | \`${command}\` | ${child.status} | ${shape(child.stdout)} | ${requests} | ${diagnostic} | ${[...added].join(", ")} |`,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
