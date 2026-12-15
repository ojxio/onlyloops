import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

function check(condition, message) {
  if (!condition) {
    console.error(message);
    process.exit(1);
  }
}

const action = process.argv[2];
const prepare = action === "release-prepare";
check(prepare || action === "release-check" || action === "release", "Unknown release action");
const manifest = readFileSync("package.json", "utf8");
const current = JSON.parse(manifest).version;
const version = prepare ? process.env.VERSION : current;
const number = "(?:0|[1-9][0-9]*)";
const stable = `${number}\\.${number}\\.${number}`;
check(new RegExp(`^${stable}(?:-rc\\.${number})?$`).test(version), "Expected VERSION=x.y.z or x.y.z-rc.N");
check(!process.env.VERSION || version === process.env.VERSION, "VERSION differs from package.json");
const tag = `v${version}`;

// Keep public download examples on the stable release while testing an RC.
const updatedManifest = manifest.replace(`"version": "${current}"`, `"version": "${version}"`);
const updates = new Map([["package.json", updatedManifest]]);
check(JSON.parse(updatedManifest).version === version, "Cannot update package version");
if (!version.includes("-")) {
  for (const [file, expected] of [["README.md", 1], ["site/docs.html", 4]]) {
    const text = readFileSync(file, "utf8");
    const pattern = new RegExp(`(tag=v|gh release download v|onlyloops-|MIT · v)${stable}(?=\\.tgz|\\s|<)`, "g");
    check(text.match(pattern)?.length === expected, `Unexpected download example format in ${file}`);
    updates.set(file, text.replace(pattern, (_, prefix) => prefix + version));
  }
}
if (prepare) {
  for (const [file, text] of updates) writeFileSync(file, text);
  console.log(`Prepared ${tag}. Review the diff and submit a PR.`);
} else {
  for (const [file, text] of updates) check(readFileSync(file, "utf8") === text, `Stale version in ${file}`);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  check(!git("status", "--porcelain"), "Commit or stash local changes first");
  const remote = git("remote", "get-url", "--push", "--all", "origin");
  check(/^(https:\/\/github\.com\/|git@github\.com:)onlyloops\/onlyloops(?:\.git)?$/.test(remote), "Expected origin to push to onlyloops/onlyloops");
  const commit = git("rev-parse", "HEAD");
  const ref = `refs/tags/${tag}`;
  const refs = git("ls-remote", "--refs", remote, "refs/heads/main", ref).split("\n");
  check(refs.includes(`${commit}\trefs/heads/main`), "Update HEAD to the latest remote main first");
  check(!refs.some(line => line.endsWith(`\t${ref}`)), `${tag} already exists on GitHub`);
  console.log(`${tag} at ${commit} on ${remote}`);
  if (action === "release") {
    git("push", "--no-follow-tags", remote, `${commit}:${ref}`);
    console.log(`Pushed ${tag}. Track publication at https://github.com/onlyloops/onlyloops/actions/workflows/release.yml`);
  }
}
