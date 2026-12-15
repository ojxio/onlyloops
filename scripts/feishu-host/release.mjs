import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertValidVersionId(versionId) {
  if (typeof versionId !== "string" || !SAFE_VERSION_RE.test(versionId)) {
    throw new Error(`Invalid release version ID: ${JSON.stringify(versionId)}`);
  }
  return versionId;
}

export function defaultHostHome() {
  return process.env.ONLYLOOPS_HOST_HOME || path.join(os.homedir(), ".onlyloops", "host");
}

export function releasesDir(hostHome) {
  return path.join(hostHome, "releases");
}

export function currentLinkPath(hostHome) {
  return path.join(hostHome, "current");
}

export function previousLinkPath(hostHome) {
  return path.join(hostHome, "previous");
}

export function reloadSignalPath(hostHome) {
  return path.join(hostHome, "reload.json");
}

export function readSymlinkTarget(linkPath) {
  try {
    return fs.readlinkSync(linkPath);
  } catch {
    return undefined;
  }
}

export function resolveCurrentRelease(hostHome) {
  const link = currentLinkPath(hostHome);
  const target = readSymlinkTarget(link);
  if (!target) return undefined;
  const dir = path.resolve(path.dirname(link), target);
  const entry = path.join(dir, "dist", "index.js");
  if (!fs.existsSync(entry)) return undefined;
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
  } catch {
    // meta.json is optional
  }
  return {
    id: meta.id || path.basename(dir),
    dir,
    entry,
    meta,
  };
}

export function atomicSymlink(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  const tmp = `${linkPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.symlinkSync(target, tmp);
  try {
    fs.renameSync(tmp, linkPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function readGitShortSha(repoDir) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "nogit";
  }
}

function detectBuildCommand(repoDir) {
  if (fs.existsSync(path.join(repoDir, "pnpm-lock.yaml"))) {
    try {
      execFileSync("pnpm", ["--version"], { stdio: "ignore" });
      return ["pnpm", ["run", "build"]];
    } catch {
      // Fall back to npm when pnpm is not installed on the host.
    }
  }
  return ["npm", ["run", "build"]];
}

/**
 * Build (unless skipBuild) and copy dist/ + package.json into a versioned release directory.
 * Never overwrites the active dist/ in place.
 */
export function stageRelease({
  repoDir,
  hostHome = defaultHostHome(),
  versionId,
  skipBuild = false,
  buildCommand,
  keep = 5,
}) {
  if (!skipBuild) {
    const [cmd, args] = Array.isArray(buildCommand) && buildCommand.length > 0
      ? [buildCommand[0], buildCommand.slice(1)]
      : detectBuildCommand(repoDir);
    execFileSync(cmd, args, {
      cwd: repoDir,
      stdio: "inherit",
    });
  }

  const srcDist = path.join(repoDir, "dist");
  const srcEntry = path.join(srcDist, "index.js");
  if (!fs.existsSync(srcEntry)) {
    throw new Error(`Missing built entry at ${srcEntry}`);
  }

  const commit = readGitShortSha(repoDir);
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const id = assertValidVersionId(
    versionId !== undefined ? versionId : `${stamp}-${commit}-${Math.random().toString(16).slice(2, 6)}`,
  );
  const relRoot = releasesDir(hostHome);
  fs.mkdirSync(relRoot, { recursive: true });

  const finalDir = path.join(relRoot, id);
  const tmpDir = path.join(relRoot, `.tmp-${id}-${process.pid}`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    fs.cpSync(srcDist, path.join(tmpDir, "dist"), { recursive: true });
    const srcPkg = path.join(repoDir, "package.json");
    if (fs.existsSync(srcPkg)) {
      fs.copyFileSync(srcPkg, path.join(tmpDir, "package.json"));
    }
    const meta = {
      id,
      commit,
      repoDir: path.resolve(repoDir),
      builtAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(tmpDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
    fs.renameSync(tmpDir, finalDir);
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }

  pruneReleases(hostHome, keep);
  return {
    id,
    commit,
    dir: finalDir,
    entry: path.join(finalDir, "dist", "index.js"),
  };
}

export function commitCurrent(hostHome, versionId, { updatePrevious = true } = {}) {
  assertValidVersionId(versionId);
  const targetDir = path.join(releasesDir(hostHome), versionId);
  const entry = path.join(targetDir, "dist", "index.js");
  if (!fs.existsSync(entry)) {
    throw new Error(`Cannot commit release ${versionId}: missing ${entry}`);
  }

  const relTarget = path.join("releases", versionId);
  const oldCurrent = readSymlinkTarget(currentLinkPath(hostHome));
  if (updatePrevious && oldCurrent && oldCurrent !== relTarget) {
    atomicSymlink(oldCurrent, previousLinkPath(hostHome));
  }
  atomicSymlink(relTarget, currentLinkPath(hostHome));
  return { id: versionId, dir: targetDir, entry, previous: oldCurrent };
}

export function rollbackCurrent(hostHome) {
  const prevTarget = readSymlinkTarget(previousLinkPath(hostHome));
  if (!prevTarget) return undefined;
  const prevDir = path.resolve(hostHome, prevTarget);
  const entry = path.join(prevDir, "dist", "index.js");
  if (!fs.existsSync(entry)) return undefined;
  atomicSymlink(prevTarget, currentLinkPath(hostHome));
  return {
    id: path.basename(prevDir),
    dir: prevDir,
    entry,
  };
}

export function pruneReleases(hostHome, keep = 5) {
  const relRoot = releasesDir(hostHome);
  if (!fs.existsSync(relRoot)) return [];

  const pinned = new Set();
  for (const link of [currentLinkPath(hostHome), previousLinkPath(hostHome)]) {
    const target = readSymlinkTarget(link);
    if (target) pinned.add(path.basename(target));
  }

  const entries = fs
    .readdirSync(relRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith(".tmp-"))
    .map((d) => {
      const full = path.join(relRoot, d.name);
      const stat = fs.statSync(full);
      return { name: d.name, full, mtimeMs: stat.mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  const removed = [];
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (i < keep || pinned.has(item.name)) continue;
    fs.rmSync(item.full, { recursive: true, force: true });
    removed.push(item.name);
  }
  return removed;
}

export function requestReload(hostHome, { version, entry, mode = "hot", requestId }) {
  assertValidVersionId(version);
  const payload = {
    version,
    entry,
    mode,
    ...(requestId && { requestId }),
    requestedAt: new Date().toISOString(),
  };
  atomicWriteJson(reloadSignalPath(hostHome), payload);
  return payload;
}

export function readReloadSignal(hostHome) {
  try {
    return JSON.parse(fs.readFileSync(reloadSignalPath(hostHome), "utf8"));
  } catch {
    return undefined;
  }
}

export function clearReloadSignal(hostHome) {
  try {
    fs.unlinkSync(reloadSignalPath(hostHome));
  } catch {
    // ignore
  }
}
