import path from "node:path";

// Login profiles can replace the inherited PATH before Bash runs the command.
export function bashCommand(command: string, execPath = process.execPath, platform = process.platform): string {
  // Git Bash splits PATH at the drive colon, so use its /c/... mount syntax.
  const dir = platform === "win32"
    ? path.win32.dirname(execPath).replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
    : path.posix.dirname(execPath);
  const bin = dir.replaceAll("'", "'\\''");
  return `export PATH='${bin}'\${PATH:+":$PATH"}\n${command}`;
}
