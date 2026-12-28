import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionTree } from "../src/modules/tree-session/index.js";

const CLI = path.resolve(process.cwd(), "dist/cli.js");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ol-search-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function runCli(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

describe("onlyloops search CLI", () => {
  it("runs search, show, reindex, status with clean --json output and zero ExperimentalWarning stderr", () => {
    const root = makeTempDir();
    const sDir = path.join(root, "sess_a");
    fs.mkdirSync(sDir, { recursive: true });
    const tree = new SessionTree(sDir, "sess_a");
    tree.append("session_meta", { cwd: "/work/demo", sessionId: "sess_a", name: "demo-session" });
    tree.append("user_message", { text: "请排查记忆索引问题 cli_unique_needle" });
    const target = tree.append("assistant_message", { text: "Resolved cli_unique_needle with FTS5." });

    const reindex = runCli(["search", "reindex", "--sessions-dir", root, "--json"]);
    expect(reindex.status).toBe(0);
    expect(reindex.stderr).toBe("");
    const reindexJson = JSON.parse(reindex.stdout.trim());
    expect(reindexJson.code).toBe("search_reindexed");
    expect(reindexJson.data.backend).toBe("sqlite-fts5");

    const listed = runCli(["search", "list", "--sessions-dir", root, "--json"]);
    expect(listed.status).toBe(0);
    expect(listed.stderr).toBe("");
    const listedJson = JSON.parse(listed.stdout.trim());
    expect(listedJson.code).toBe("search_listed");
    expect(listedJson.data.items.map((x: { session_id: string }) => x.session_id)).toEqual(["sess_a"]);

    const status = runCli(["search", "status", "--sessions-dir", root, "--json"]);
    expect(status.status).toBe(0);
    expect(status.stderr).toBe("");
    expect(JSON.parse(status.stdout.trim()).data.sessions).toBe(1);

    const search = runCli(["search", "--flat", "记忆", "--sessions-dir", root, "--json"]);
    expect(search.status).toBe(0);
    expect(search.stderr).toBe("");
    const searchJson = JSON.parse(search.stdout.trim());
    expect(searchJson.code).toBe("search_completed");
    expect(searchJson.data.relaxed).toBe(false);
    expect(searchJson.data.total_sessions).toBe(1);
    expect(searchJson.data.items[0].session_id).toBe("sess_a");
    expect(searchJson.data.items[0].name).toBe("demo-session");
    expect(searchJson.data.items[0].top_match.snippet).toContain("cli_unique_needle");

    const show = runCli(["search", "show", "sess_a", "--around", target.id, "-C", "1", "--sessions-dir", root, "--json"]);
    expect(show.status).toBe(0);
    expect(show.stderr).toBe("");
    const showJson = JSON.parse(show.stdout.trim());
    expect(showJson.code).toBe("search_context");
    expect(showJson.data.window).toEqual({ before: 1, after: 0 });
    expect(showJson.data.entries).toHaveLength(2);
    expect(showJson.data.entries[1].is_active).toBe(true);
    expect(showJson.data.entries[1].truncated).toBe(false);

    // Missing -C value preserves NDJSON --json envelope with usage_error (exit 2)
    const missingCtx = runCli(["search", "show", "sess_a", "--around", target.id, "-C", "--json"]);
    expect(missingCtx.status).toBe(2);
    const missingCtxPayload = JSON.parse(missingCtx.stdout.trim());
    expect(missingCtxPayload.ok).toBe(false);
    expect(missingCtxPayload.code).toBe("usage_error");
    expect(missingCtx.stderr).toBe("");

    // Corrupt search.db returns graceful jsonl-fallback status envelope
    const corruptRoot = makeTempDir();
    fs.writeFileSync(path.join(corruptRoot, "search.db"), "corrupt-bytes");
    const corruptStatus = runCli(["search", "status", "--sessions-dir", corruptRoot, "--json"]);
    expect(corruptStatus.status).toBe(0);
    expect(JSON.parse(corruptStatus.stdout.trim()).data.backend).toBe("jsonl-fallback");

    // Rejects unknown task flags cleanly
    const bad = runCli(["search", "foo", "--model", "x", "--sessions-dir", root]);
    expect(bad.status).toBe(2);

    // Manifest help includes search
    const help = runCli(["search", "--help", "--json"]);
    expect(help.status).toBe(0);
    const helpJson = JSON.parse(help.stdout.trim());
    expect(helpJson.data.flags).toContain("--include-abandoned");
    expect(helpJson.data.flags).toContain("--flat");
  });

  it("fails explicit reindex in both text and --json modes when the directory is read-only or missing", () => {
    const missing = path.join(makeTempDir(), "does-not-exist");
    const missingJson = runCli(["search", "reindex", "--sessions-dir", missing, "--json"]);
    expect(missingJson.status).toBe(1);
    const missingPayload = JSON.parse(missingJson.stdout.trim());
    expect(missingPayload.ok).toBe(false);
    expect(missingPayload.code).toBe("reindex_failed");

    const roRoot = makeTempDir();
    const sDir = path.join(roRoot, "sess_ro");
    fs.mkdirSync(sDir, { recursive: true });
    const tree = new SessionTree(sDir, "sess_ro");
    tree.append("session_meta", { cwd: "/work/ro", sessionId: "sess_ro" });
    tree.append("user_message", { text: "readonly_reindex_probe" });
    fs.chmodSync(roRoot, 0o555);
    try {
      // Only assert permission error when running as non-root (root bypasses 0555)
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        const roJson = runCli(["search", "reindex", "--sessions-dir", roRoot, "--json"]);
        expect(roJson.status).toBe(1);
        const roPayload = JSON.parse(roJson.stdout.trim());
        expect(roPayload.ok).toBe(false);
        expect(roPayload.code).toBe("reindex_failed");
        expect(fs.existsSync(path.join(roRoot, "search.db"))).toBe(false);

        const roText = runCli(["search", "reindex", "--sessions-dir", roRoot]);
        expect(roText.status).toBe(1);
        expect(roText.stdout).not.toContain("Reindexed");
        expect(roText.stderr).toMatch(/not writable/i);
      }
    } finally {
      fs.chmodSync(roRoot, 0o755);
    }
  });

  it("resolves ONLYLOOPS_SESSIONS_DIR between --sessions-dir and settings.sessionsDir", () => {
    const home = makeTempDir();
    const settingsDir = path.join(home, "from-settings");
    const envDir = path.join(home, "from-env");
    const flagDir = path.join(home, "from-flag");
    for (const [dir, sid, marker] of [
      [settingsDir, "sess_settings", "needle_from_settings"],
      [envDir, "sess_env", "needle_from_env"],
      [flagDir, "sess_flag", "needle_from_flag"],
    ] as const) {
      const sDir = path.join(dir, sid);
      fs.mkdirSync(sDir, { recursive: true });
      const tree = new SessionTree(sDir, sid);
      tree.append("session_meta", { cwd: home, sessionId: sid });
      tree.append("user_message", { text: marker });
    }
    fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ sessionsDir: settingsDir }), "utf8");
    const baseEnv = { ONLYLOOPS_HOME: home };

    // Blank ONLYLOOPS_SESSIONS_DIR falls back to settings.sessionsDir.
    const fromSettings = runCli(["search", "status", "--json"], { ...baseEnv, ONLYLOOPS_SESSIONS_DIR: "   " });
    expect(fromSettings.status).toBe(0);
    expect(JSON.parse(fromSettings.stdout.trim()).data.db_path).toBe(path.join(settingsDir, "search.db"));

    // Non-empty ONLYLOOPS_SESSIONS_DIR overrides settings.sessionsDir for bare `onlyloops search`.
    const fromEnv = runCli(["search", "needle_from_env", "--json"], { ...baseEnv, ONLYLOOPS_SESSIONS_DIR: ` ${envDir} ` });
    expect(fromEnv.status).toBe(0);
    const envData = JSON.parse(fromEnv.stdout.trim()).data;
    expect(envData.sessions_dir).toBe(envDir);
    expect(envData.items.map((x: { session_id: string }) => x.session_id)).toEqual(["sess_env"]);

    // Explicit --sessions-dir overrides ONLYLOOPS_SESSIONS_DIR.
    const fromFlag = runCli(["search", "needle_from_flag", "--sessions-dir", flagDir, "--json"], {
      ...baseEnv,
      ONLYLOOPS_SESSIONS_DIR: envDir,
    });
    expect(fromFlag.status).toBe(0);
    const flagData = JSON.parse(fromFlag.stdout.trim()).data;
    expect(flagData.sessions_dir).toBe(flagDir);
    expect(flagData.items.map((x: { session_id: string }) => x.session_id)).toEqual(["sess_flag"]);
  });
});
