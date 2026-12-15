import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkForUpdates, isNewer, upgradeCommand } from "../src/cli-upgrade.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const root = mkdtempSync(path.join(tmpdir(), "fl-upgrade-"));
  dirs.push(root);
  const packageDir = path.join(root, "onlyloops");
  mkdirSync(packageDir, { recursive: true });
  const npm = vi.fn(async ([command]: string[]) => {
    if (command === "view") return "1.10.0";
    if (command === "root") return root;
    writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({ name: "onlyloops", version: "1.10.0" }));
    return "";
  });
  return { root, packageDir, npm, version: "1.9.0", confirmUpgrade: vi.fn(async () => true) };
}

it("compares numeric versions, including release candidates, without downgrading", () => {
  expect(isNewer("1.10.0", "1.9.9")).toBe(true);
  expect(isNewer("1.0.0", "1.0.0-rc.1")).toBe(true);
  expect(isNewer("1.0.0", "1.0.0+local")).toBe(false);
  expect(isNewer("1.0.0", "1.0.1-rc.1")).toBe(false);
  expect(() => isNewer("2.0.0-beta", "1.0.0")).toThrow();
});

it("pins the confirmed release and verifies the installed manifest", async () => {
  const deps = fixture();
  await upgradeCommand([], deps);
  expect(deps.confirmUpgrade).toHaveBeenCalledOnce();
  expect(deps.npm.mock.calls.map(call => call[0])).toEqual([
    ["view", "onlyloops@latest", "version", "--fetch-retries=0"],
    ["root", "-g"], ["install", "-g", "onlyloops@1.10.0"],
  ]);
  expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining("Updated to 1.10.0"));
});

it("skips confirmation with --yes but reports failed verification", async () => {
  const deps = fixture();
  deps.npm.mockResolvedValueOnce("1.11.0");
  await expect(upgradeCommand(["--yes"], deps)).rejects.toThrow(/verify/);
  expect(deps.confirmUpgrade).not.toHaveBeenCalled();
});

it("keeps checks, cancellations and newer installs read-only", async () => {
  const deps = fixture();
  await upgradeCommand(["--check"], deps);
  expect(deps.npm).toHaveBeenCalledOnce();
  deps.confirmUpgrade.mockResolvedValue(false);
  await upgradeCommand([], deps);
  await upgradeCommand(["--yes"], { ...deps, version: "2.0.0" });
  expect(deps.npm.mock.calls.map(([args]) => args[0])).toEqual(["view", "view", "root", "view"]);
});

it("rejects linked installs, source checkouts and unexpected options", async () => {
  const deps = fixture();
  await expect(upgradeCommand(["--yes=false"], deps)).rejects.toThrow(/Usage/);
  await expect(upgradeCommand(["--yes"], { ...deps, packageDir: deps.root })).rejects.toThrow(/Git/);
  rmSync(deps.packageDir, { recursive: true });
  symlinkSync(deps.root, deps.packageDir, "junction");
  await expect(upgradeCommand(["--yes"], deps)).rejects.toThrow(/Git/);
});

it("propagates npm failures without reporting success", async () => {
  const deps = fixture();
  deps.npm.mockRejectedValueOnce(new Error("offline"));
  await expect(upgradeCommand([], deps)).rejects.toThrow("offline");
  expect(console.log).not.toHaveBeenCalled();
});

it("refreshes stale or malformed cache entries and reuses fresh results", async () => {
  const { root } = fixture();
  const signal = new AbortController().signal;
  const query = vi.fn(async () => "999.1.0");
  const file = path.join(root, "update-check.json");
  writeFileSync(file, "{");
  expect(await checkForUpdates(root, signal, query)).toContain("999.1.0");
  await checkForUpdates(root, signal, query);
  expect(query).toHaveBeenCalledOnce();
  writeFileSync(file, JSON.stringify({ checkedAt: Date.now() - 86_400_001, latest: "999.1.0" }));
  query.mockResolvedValue("0.0.0");
  expect(await checkForUpdates(root, signal, query)).toBeUndefined();
  expect(query).toHaveBeenCalledTimes(2);
});
