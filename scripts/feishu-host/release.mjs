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

function isInsideDir(parent, child) {
  const rel = path.relative(parent, child);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function resolveReleaseLink(hostHome, linkPath) {
  let stat;
  try {
    stat = fs.lstatSync(linkPath);
  } catch {
    return undefined;
  }
  if (!stat.isSymbolicLink()) return undefined;
  const target = readSymlinkTarget(linkPath);
  if (!target || target.includes("\0")) return undefined;
  let realReleases;
  let realDir;
  let realEntry;
  try {
    realReleases = fs.realpathSync(releasesDir(hostHome));
    realDir = fs.realpathSync(linkPath);
    if (path.dirname(realDir) !== realReleases) return undefined;
    const versionId = path.basename(realDir);
    if (!SAFE_VERSION_RE.test(versionId)) return undefined;
    const entryPath = path.join(realDir, "dist", "index.js");
    realEntry = fs.realpathSync(entryPath);
    if (!isInsideDir(realDir, realEntry) || !fs.statSync(realEntry).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const dir = path.join(releasesDir(hostHome), path.basename(realDir));
  const entry = path.join(dir, "dist", "index.js");
  return { id: path.basename(realDir), dir, realDir, entry, target };
}

export function resolveCurrentRelease(hostHome) {
  const resolved = resolveReleaseLink(hostHome, currentLinkPath(hostHome));
  if (!resolved) return undefined;
  let meta = {};
  try {
    const metaPath = path.join(resolved.realDir, "meta.json");
    if (fs.existsSync(metaPath) && isInsideDir(resolved.realDir, fs.realpathSync(metaPath))) {
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed;
    }
  } catch {
    // meta.json is optional
  }
  const metaId = typeof meta.id === "string" && SAFE_VERSION_RE.test(meta.id) && meta.id === resolved.id
    ? meta.id
    : resolved.id;
  return {
    id: metaId,
    dir: resolved.dir,
    entry: resolved.entry,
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
  const oldResolved = resolveReleaseLink(hostHome, currentLinkPath(hostHome));
  const oldCurrent = oldResolved ? path.join("releases", oldResolved.id) : undefined;
  if (updatePrevious && oldCurrent && oldCurrent !== relTarget) {
    atomicSymlink(oldCurrent, previousLinkPath(hostHome));
  }
  atomicSymlink(relTarget, currentLinkPath(hostHome));
  return { id: versionId, dir: targetDir, entry, previous: oldCurrent };
}

export function rollbackCurrent(hostHome) {
  const resolved = resolveReleaseLink(hostHome, previousLinkPath(hostHome));
  if (!resolved) return undefined;
  atomicSymlink(path.join("releases", resolved.id), currentLinkPath(hostHome));
  return {
    id: resolved.id,
    dir: resolved.dir,
    entry: resolved.entry,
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
