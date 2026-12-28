import { feishuCommand } from "./feishu-cli.js";
import { upgradeCommand } from "./cli-upgrade.js";
import { mediaCliCommand } from "./modules/multimodal/cli.js";
import { wsCliCommand } from "./modules/workspace/cli.js";

/** Handle direct subcommands whose own strict flag parsers bypass the main CLI parser. */
export async function dispatchDirectSubcommand(argv: string[]): Promise<boolean> {
  if (argv[0] === "feishu") {
    const command = await feishuCommand(argv.slice(1));
    if (command === "doctor") {
      // Provider cleanup has finished, but SDK telemetry timers can outlive the probe.
      // Flush both pipes before exiting with the diagnostic's original status.
      await Promise.all([process.stdout, process.stderr].map(stream =>
        new Promise<void>((resolve, reject) => stream.write("", error => error ? reject(error) : resolve()))));
      process.exit();
    }
    return true;
  }
  if (argv[0] === "upgrade") {
    await upgradeCommand(argv.slice(1));
    return true;
  }
  if (argv[0] === "ws") {
    await wsCliCommand(argv.slice(1));
    return true;
  }
  if (argv[0] === "media") {
    await mediaCliCommand(argv.slice(1));
    return true;
  }
  return false;
}
