import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const cli = path.join(root, "dist/cli.js");
function digest(dir, extras = []) {
  const hash = createHash("sha256");
  const files = fs.readdirSync(dir, { recursive: true }).map(file => path.join(dir, file));
  for (const file of [...files, ...extras].sort()) {
    if (fs.statSync(file).isFile()) hash.update(path.relative(dir, file)).update("\0").update(createHash("sha256").update(fs.readFileSync(file)).digest());
  }
  return hash.digest("hex");
}

function snapshot() {
  const source = digest("src", ["tsconfig.json", "package.json", "pnpm-lock.yaml"]);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const revision = fs.existsSync(".git")
    ? git("rev-parse", "HEAD").slice(0, 10) + (git("status", "--porcelain") ? "-dirty" : "")
    : source.slice(0, 10);
  return { version: `${JSON.parse(fs.readFileSync("package.json", "utf8")).version}+${revision}`, source };
}

process.chdir(root);
const before = snapshot();
// Compile separately so missing or deleted modules cannot resolve from an old build.
const output = fs.mkdtempSync(".dist-");
const previous = `${output}-old`;
try {
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--outDir", output], { stdio: "inherit" });
  const after = snapshot();
  if (before.source !== after.source || before.version !== after.version) {
    throw new Error("Build inputs changed during compilation. Retry the build.");
  }
  fs.chmodSync(path.join(output, "cli.js"), 0o755);
  fs.writeFileSync(path.join(output, "build.json"), JSON.stringify(before));
  const expected = digest(output);
  if (fs.existsSync("dist")) fs.renameSync("dist", previous);
  try {
    fs.renameSync(output, "dist");
    const actual = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" }).trim();
    if (actual !== before.version || digest("dist") !== expected) throw new Error("CLI build fingerprint mismatch");
    console.log(`[build] ${cli} ${actual} src=${before.source.slice(0, 12)} dist=${expected.slice(0, 12)}`);
  } catch (error) {
    if (!fs.existsSync(output)) fs.renameSync("dist", output);
    if (fs.existsSync(previous) && !fs.existsSync("dist")) fs.renameSync(previous, "dist");
    throw error;
  }
  fs.rmSync(previous, { recursive: true, force: true });
} finally {
  fs.rmSync(output, { recursive: true, force: true });
}
