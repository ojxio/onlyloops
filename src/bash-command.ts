import path from "node:path";

// Login profiles can replace the inherited PATH before Bash runs the command.
export function bashCommand(command: string): string {
  const bin = path.dirname(process.execPath).replaceAll("'", "'\\''");
  return `export PATH='${bin}'\${PATH:+":$PATH"}\n${command}`;
}
