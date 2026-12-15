import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("release targets prepare a PR and push only the merged tag", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "onlyloops-release-"));
  t.onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ["scripts", "site"]) mkdirSync(join(cwd, dir));
  for (const file of ["Makefile", "scripts/release.mjs", "package.json", "README.md", "site/docs.html"]) {
    copyFileSync(file, join(cwd, file));
  }
  // Route both Git transports to a disposable bare repository, entirely offline.
  const ssh = join(cwd, ".git/ssh");
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_SSH_COMMAND: `"${ssh}"`,
    GIT_SSH_VARIANT: "simple",
    GIT_ALLOW_PROTOCOL: "ssh:file",
  };
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
  const git = (...args: string[]) => run("git", ...args);
  const make = (...args: string[]) => run("make", ...args);
  const read = (file: string) => readFileSync(join(cwd, file), "utf8");
  git("init", "-b", "main");
  git("init", "--bare", ".git/upstream");
  writeFileSync(ssh, `#!/bin/sh
case "$2" in
 git-upload-pack*) exec git upload-pack .git/upstream;;
 git-receive-pack*) exec git receive-pack .git/upstream;;
 *) exit 1;;
esac
`, { mode: 0o755 });
  git("remote", "add", "origin", "git@github.com:onlyloops/onlyloops.git");
  const docs = read("site/docs.html");
  assert.throws(() => make("release-prepare", "VERSION=bad"), /Expected VERSION/);
  make("release-prepare", "VERSION=9.1.2-rc.1");
  assert.equal(read("site/docs.html"), docs);
  assert.equal(JSON.parse(read("package.json")).version, "9.1.2-rc.1");
  make("release-prepare", "VERSION=9.1.2");
  assert.match(read("README.md"), /tag=v9\.1\.2/);
  assert.match(read("site/docs.html"), /onlyloops-9\.1\.2\.tgz/);
  assert.throws(() => make("release"), /stash local changes/);
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "prepare");
  assert.throws(() => make("release"), /latest remote main/);
  git("push", "origin", "main");
  make("release-check");
  assert.equal(git("ls-remote", "--tags", "origin"), "");
  make("release");
  assert.equal(git("ls-remote", "--tags", "origin"), `${git("rev-parse", "HEAD")}\trefs/tags/v9.1.2`);
  assert.throws(() => make("release"), /already exists/);
});
