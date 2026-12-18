import { CliError, reportFailure } from "./ui/result.js";

// npm can install the CLI despite an engines warning. Check the actual interpreter
// before initializing providers or starting an installation.
if (Number(process.versions.node.split(".")[0]) < 22) {
  const message = `OnlyLoops requires Node.js 22 or later. Found ${process.version} at ${JSON.stringify(process.execPath)}. Switch Node.js versions and retry.`;
  reportFailure("onlyloops", new CliError("unsupported_node_version", 4, [{ message }], ["node --version"]), process.argv.includes("--json"));
  process.exit(4);
}
