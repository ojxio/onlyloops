import { readFileSync } from "node:fs";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
export const version = manifest.version;

// Keep upgrade comparisons and protocol versions on the package version.
export function buildVersion(): string {
  if (import.meta.url.endsWith(".ts")) return version;
  return JSON.parse(readFileSync(new URL("./build.json", import.meta.url), "utf8")).version;
}
