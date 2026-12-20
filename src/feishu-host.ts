import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { resolveOnlyloopsHome } from "./modules/user-instructions/index.js";
import { CliError } from "./ui/result.js";

const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface HostDeployment {
  hostHome: string;
  pid: number;
  current: string;
  previous?: string;
  hostDir?: string;
  repoDir?: string;
  reloadScript?: string;
  reloadError?: string;
}

export type HostDeploymentInspection =
  | { kind: "none"; reason?: string }
  | { kind: "invalid"; hostHome: string; pid: number; reason: string }
  | { kind: "active"; deployment: HostDeployment };

export interface ProcessInspection {
  alive: boolean;
  startTime?: string;
  cmdline?: string;
}

export interface HostDeploymentDeps {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  inspectProcess?: (pid: number) => ProcessInspection;
  spawn?: (command: string, args: readonly string[], options: { detached: boolean; stdio: "ignore" }) => Pick<ChildProcess, "unref" | "on" | "pid">;
}

export type HostReloadOutcome =
  | { status: "unmanaged"; message: string }
  | { status: "requested"; deployment: HostDeployment };

interface SupervisorStateFile {
  pid?: unknown;
  pidStartTime?: unknown;
  hostHome?: unknown;
  hostDir?: unknown;
  repoDir?: unknown;
}

function isNonEmptySafePath(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function isInsideDir(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isInsideOrEqual(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readProcStartTime(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return undefined;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    // Field 22 in /proc/<pid>/stat is index 19 after comm (field 2).
    const startTime = fields[19];
    return startTime && /^\d+$/.test(startTime) ? startTime : undefined;
  } catch {
    return undefined;
  }
}

function readProcCmdline(pid: number): string | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const text = raw.replaceAll("\0", " ").trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

export function defaultInspectProcess(pid: number): ProcessInspection {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      return { alive: false };
    }
    if ((error as NodeJS.ErrnoException).code !== "EPERM") {
      return { alive: false };
    }
  }
  return {
    alive: true,
    startTime: readProcStartTime(pid),
    cmdline: readProcCmdline(pid),
  };
}

function verifySupervisorProcess(
  pid: number,
  recordedStartTime: string | undefined,
  inspectProcess: (pid: number) => ProcessInspection,
): { ok: true } | { ok: false; reason: string } {
  if (!Number.isInteger(pid) || pid < 1) return { ok: false, reason: "invalid_pid" };
  const proc = inspectProcess(pid);
  if (!proc.alive) return { ok: false, reason: "stale_pid" };
  if (recordedStartTime && proc.startTime && proc.startTime !== recordedStartTime) {
    return { ok: false, reason: "reused_pid" };
  }
  if (!recordedStartTime && proc.cmdline && !proc.cmdline.includes("supervisor.mjs")) {
    return { ok: false, reason: "reused_pid" };
  }
  return { ok: true };
}

function validateReleaseLink(
  hostHome: string,
  realReleasesDir: string,
  name: "current" | "previous",
): { ok: true; id: string; realDir: string } | { ok: false; reason: string } {
  const linkPath = path.join(hostHome, name);
  let linkStat;
  try {
    linkStat = lstatSync(linkPath);
  } catch {
    return { ok: false, reason: `Missing ${name} release symlink` };
  }
  if (!linkStat.isSymbolicLink()) {
    return { ok: false, reason: `Malformed ${name} release symlink: expected a symbolic link` };
  }
  let target: string;
  try {
    target = readlinkSync(linkPath);
  } catch {
    return { ok: false, reason: `Malformed ${name} release symlink` };
  }
  if (!isNonEmptySafePath(target)) {
    return { ok: false, reason: `Malformed ${name} release symlink target` };
  }
  let realDir: string;
  try {
    realDir = realpathSync(linkPath);
    if (!statSync(realDir).isDirectory()) {
      return { ok: false, reason: `Malformed ${name} release symlink: target is not a directory` };
    }
  } catch {
    return { ok: false, reason: `Malformed ${name} release symlink: dangling target` };
  }
  if (path.dirname(realDir) !== realReleasesDir) {
    return { ok: false, reason: `Malformed ${name} release symlink: target escapes releases directory` };
  }
  const id = path.basename(realDir);
  if (!SAFE_VERSION_RE.test(id)) {
    return { ok: false, reason: `Malformed ${name} release symlink: invalid version ID` };
  }
  const entryPath = path.join(realDir, "dist", "index.js");
  try {
    const realEntry = realpathSync(entryPath);
    if (!isInsideDir(realDir, realEntry) || !statSync(realEntry).isFile()) {
      return { ok: false, reason: `Malformed ${name} release: dist/index.js escapes release directory` };
    }
  } catch {
    return { ok: false, reason: `Malformed ${name} release: missing dist/index.js` };
  }
  return { ok: true, id, realDir };
}

function readReleaseMeta(
  realCurrentDir: string,
  currentId: string,
): { ok: true; repoDir?: string } | { ok: false; reason: string } {
  const metaPath = path.join(realCurrentDir, "meta.json");
  if (!lstatSync(metaPath, { throwIfNoEntry: false })) return { ok: true };
  let realMetaPath: string;
  try {
    realMetaPath = realpathSync(metaPath);
    if (!isInsideDir(realCurrentDir, realMetaPath) || !statSync(realMetaPath).isFile()) {
      return { ok: false, reason: "Malformed release meta.json: path escapes release directory" };
    }
  } catch {
    return { ok: false, reason: "Malformed release meta.json: unreadable path" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(realMetaPath, "utf8"));
  } catch {
    return { ok: false, reason: "Malformed release meta.json: invalid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Malformed release meta.json: expected JSON object" };
  }
  const meta = parsed as { id?: unknown; repoDir?: unknown };
  if (meta.id !== undefined) {
    if (typeof meta.id !== "string" || !SAFE_VERSION_RE.test(meta.id) || meta.id !== currentId) {
      return { ok: false, reason: "Malformed release meta.json: id does not match current release" };
    }
  }
  if (meta.repoDir !== undefined) {
    if (!isNonEmptySafePath(meta.repoDir)) {
      return { ok: false, reason: "Malformed release meta.json: invalid repoDir" };
    }
    return { ok: true, repoDir: meta.repoDir };
  }
  return { ok: true };
}

function resolveHostHome(deps: HostDeploymentDeps): string {
  const env = deps.env ?? process.env;
  const explicit = env.ONLYLOOPS_HOST_HOME?.trim();
  if (explicit) return explicit;
  return path.join(resolveOnlyloopsHome({ env, homeDir: deps.homeDir }), "host");
}

function readSupervisorRecord(realHostHome: string):
  | { ok: true; pid: number; pidStartTime?: string; hostDir?: string; repoDir?: string }
  | { ok: false; reason: string } {
  const statePath = path.join(realHostHome, "supervisor.json");
  const pidPath = path.join(realHostHome, "supervisor.pid");

  if (lstatSync(statePath, { throwIfNoEntry: false })) {
    try {
      const realStatePath = realpathSync(statePath);
      if (!isInsideDir(realHostHome, realStatePath) || !statSync(realStatePath).isFile()) {
        return { ok: false, reason: "malformed_supervisor_state" };
      }
      const raw = JSON.parse(readFileSync(realStatePath, "utf8")) as SupervisorStateFile;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, reason: "malformed_supervisor_state" };
      }
      if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid < 1) {
        return { ok: false, reason: "malformed_supervisor_state" };
      }
      if (raw.hostHome !== undefined) {
        if (!isNonEmptySafePath(raw.hostHome) || realpathSync(raw.hostHome) !== realHostHome) {
          return { ok: false, reason: "supervisor_home_mismatch" };
        }
      }
      return {
        ok: true,
        pid: raw.pid,
        ...(typeof raw.pidStartTime === "string" && /^\d+$/.test(raw.pidStartTime) ? { pidStartTime: raw.pidStartTime } : {}),
        ...(isNonEmptySafePath(raw.hostDir) ? { hostDir: raw.hostDir } : {}),
        ...(isNonEmptySafePath(raw.repoDir) ? { repoDir: raw.repoDir } : {}),
      };
    } catch {
      return { ok: false, reason: "malformed_supervisor_state" };
    }
  }

  if (lstatSync(pidPath, { throwIfNoEntry: false })) {
    try {
      const realPidPath = realpathSync(pidPath);
      if (!isInsideDir(realHostHome, realPidPath) || !statSync(realPidPath).isFile()) {
        return { ok: false, reason: "malformed_supervisor_pid" };
      }
      const text = readFileSync(realPidPath, "utf8").trim();
      if (!/^\d+$/.test(text)) return { ok: false, reason: "malformed_supervisor_pid" };
      const pid = Number.parseInt(text, 10);
      if (!Number.isInteger(pid) || pid < 1) return { ok: false, reason: "malformed_supervisor_pid" };
      return { ok: true, pid };
    } catch {
      return { ok: false, reason: "malformed_supervisor_pid" };
    }
  }

  return { ok: false, reason: "no_supervisor_pid" };
}

function validateDeploymentPaths(
  supervisorHostDir: string | undefined,
  supervisorRepoDir: string | undefined,
  metaRepoDir: string | undefined,
): { hostDir?: string; repoDir?: string; reloadScript?: string; reloadError?: string } {
  if (!supervisorHostDir) {
    return {
      reloadError: "Supervisor deployment metadata is missing; restart the supervisor to enable validated reloads.",
    };
  }
  let realHostDir: string;
  try {
    realHostDir = realpathSync(supervisorHostDir);
    if (!statSync(realHostDir).isDirectory()) {
      return { reloadError: "Supervisor host directory is not a valid directory." };
    }
  } catch {
    return { reloadError: "Supervisor host directory does not exist." };
  }

  let realSupervisorRepo: string | undefined;
  if (supervisorRepoDir) {
    try {
      realSupervisorRepo = realpathSync(supervisorRepoDir);
      if (!statSync(realSupervisorRepo).isDirectory() || !isInsideOrEqual(realSupervisorRepo, realHostDir)) {
        return {
          hostDir: realHostDir,
          reloadError: "Supervisor repository path does not contain the supervisor host directory.",
        };
      }
    } catch {
      return { hostDir: realHostDir, reloadError: "Supervisor repository directory does not exist." };
    }
  }

  const boundaryRoot = realSupervisorRepo ?? realHostDir;
  const candidateScript = path.join(realHostDir, "reload-cli.mjs");
  let realScript: string;
  try {
    if (!lstatSync(candidateScript, { throwIfNoEntry: false })) {
      return {
        hostDir: realHostDir,
        ...(realSupervisorRepo ? { repoDir: realSupervisorRepo } : {}),
        reloadError: "Supervisor deployment has no reload-cli.mjs.",
      };
    }
    realScript = realpathSync(candidateScript);
    if (
      path.basename(realScript) !== "reload-cli.mjs" ||
      !statSync(realScript).isFile() ||
      !isInsideDir(realHostDir, realScript) ||
      !isInsideDir(boundaryRoot, realScript)
    ) {
      return {
        hostDir: realHostDir,
        ...(realSupervisorRepo ? { repoDir: realSupervisorRepo } : {}),
        reloadError: "Resolved reload-cli.mjs escapes the supervisor deployment boundary.",
      };
    }
  } catch {
    return {
      hostDir: realHostDir,
      ...(realSupervisorRepo ? { repoDir: realSupervisorRepo } : {}),
      reloadError: "Unable to verify reload-cli.mjs within the supervisor deployment boundary.",
    };
  }

  let effectiveRepoDir = realSupervisorRepo;
  if (metaRepoDir) {
    try {
      const realMetaRepo = realpathSync(metaRepoDir);
      if (!statSync(realMetaRepo).isDirectory() || !isInsideOrEqual(boundaryRoot, realMetaRepo)) {
        return {
          hostDir: realHostDir,
          ...(realSupervisorRepo ? { repoDir: realSupervisorRepo } : {}),
          reloadScript: realScript,
          reloadError: "Release meta.json repoDir escapes the supervisor deployment boundary.",
        };
      }
      effectiveRepoDir = realMetaRepo;
    } catch {
      return {
        hostDir: realHostDir,
        ...(realSupervisorRepo ? { repoDir: realSupervisorRepo } : {}),
        reloadScript: realScript,
        reloadError: "Release meta.json repoDir is unreadable or escapes the supervisor deployment boundary.",
      };
    }
  }

  if (!effectiveRepoDir) {
    return {
      hostDir: realHostDir,
      reloadScript: realScript,
      reloadError: "Supervisor deployment has no verified repository directory.",
    };
  }

  return { hostDir: realHostDir, repoDir: effectiveRepoDir, reloadScript: realScript };
}

export function inspectHostDeployment(deps: HostDeploymentDeps = {}): HostDeploymentInspection {
  const hostHome = resolveHostHome(deps);
  if (!existsSync(hostHome)) return { kind: "none", reason: "missing_host_home" };

  let realHostHome: string;
  try {
    realHostHome = realpathSync(hostHome);
    if (!statSync(realHostHome).isDirectory()) return { kind: "none", reason: "invalid_host_home" };
  } catch {
    return { kind: "none", reason: "invalid_host_home" };
  }

  const record = readSupervisorRecord(realHostHome);
  if (!record.ok) return { kind: "none", reason: record.reason };

  const inspectProcess = deps.inspectProcess ?? defaultInspectProcess;
  const alive = verifySupervisorProcess(record.pid, record.pidStartTime, inspectProcess);
  if (!alive.ok) return { kind: "none", reason: alive.reason };

  const releasesPath = path.join(realHostHome, "releases");
  let realReleasesDir: string;
  try {
    realReleasesDir = realpathSync(releasesPath);
    if (!isInsideDir(realHostHome, realReleasesDir) || !statSync(realReleasesDir).isDirectory()) {
      return { kind: "invalid", hostHome: realHostHome, pid: record.pid, reason: "Malformed releases directory" };
    }
  } catch {
    return { kind: "invalid", hostHome: realHostHome, pid: record.pid, reason: "Missing releases directory" };
  }

  const current = validateReleaseLink(realHostHome, realReleasesDir, "current");
  if (!current.ok) {
    return { kind: "invalid", hostHome: realHostHome, pid: record.pid, reason: current.reason };
  }

  let previousId: string | undefined;
  if (lstatSync(path.join(realHostHome, "previous"), { throwIfNoEntry: false })) {
    const previous = validateReleaseLink(realHostHome, realReleasesDir, "previous");
    if (!previous.ok) {
      return { kind: "invalid", hostHome: realHostHome, pid: record.pid, reason: previous.reason };
    }
    previousId = previous.id;
  }

  const meta = readReleaseMeta(current.realDir, current.id);
  if (!meta.ok) {
    return { kind: "invalid", hostHome: realHostHome, pid: record.pid, reason: meta.reason };
  }

  const validated = validateDeploymentPaths(record.hostDir, record.repoDir, meta.repoDir);
  return {
    kind: "active",
    deployment: {
      hostHome: realHostHome,
      pid: record.pid,
      current: current.id,
      ...(previousId ? { previous: previousId } : {}),
      ...(validated.hostDir ? { hostDir: validated.hostDir } : {}),
      ...(validated.repoDir ? { repoDir: validated.repoDir } : {}),
      ...(validated.reloadScript ? { reloadScript: validated.reloadScript } : {}),
      ...(validated.reloadError ? { reloadError: validated.reloadError } : {}),
    },
  };
}

export function formatHostStatus(inspection: Exclude<HostDeploymentInspection, { kind: "none" }>): string {
  if (inspection.kind === "invalid") {
    return `Supervisor: active (invalid deployment)\nPID: ${inspection.pid}\nError: ${inspection.reason}\nHost home: ${inspection.hostHome}`;
  }
  const { deployment } = inspection;
  return `Supervisor: active\nPID: ${deployment.pid}\nRelease: ${deployment.current}\nPrevious: ${deployment.previous ?? "-"}\nHost home: ${deployment.hostHome}`;
}

export function requestHostReload(deps: HostDeploymentDeps = {}): HostReloadOutcome {
  const inspection = inspectHostDeployment(deps);
  if (inspection.kind === "none") {
    return { status: "unmanaged", message: "Current deployment is not supervisor-managed." };
  }
  if (inspection.kind === "invalid") {
    throw new CliError("feishu_reload_invalid", 1, [{ message: inspection.reason }], ["onlyloops feishu status"]);
  }
  const { deployment } = inspection;
  if (deployment.reloadError) {
    throw new CliError("feishu_reload_invalid", 1, [{ message: deployment.reloadError }], ["onlyloops feishu status"]);
  }
  if (!deployment.reloadScript || !deployment.repoDir) {
    throw new CliError(
      "feishu_reload_unavailable",
      1,
      [{ message: "Current supervisor deployment has no verified reload-cli.mjs." }],
      ["onlyloops feishu status"],
    );
  }
  const spawnFn = deps.spawn ?? spawn;
  try {
    const child = spawnFn(
      process.execPath,
      [deployment.reloadScript, "--repo", deployment.repoDir, "--host-home", deployment.hostHome, "--hot"],
      { detached: true, stdio: "ignore" },
    );
    child.on?.("error", () => { /* detached launcher errors must not crash the CLI */ });
    child.unref?.();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError("feishu_reload_failed", 1, [{ message: `Failed to start reload-cli.mjs: ${detail}` }], ["onlyloops feishu status"]);
  }
  return { status: "requested", deployment };
}
