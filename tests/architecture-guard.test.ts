import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildBashToolSpecs, buildSystemPrompt } from "../src/core/prompt.js";

const SRC_DIR = path.resolve(process.cwd(), "src");
const CORE_DIR = path.resolve(SRC_DIR, "core");
const MAX_SOURCE_FILE_LINES = 800;
const CJK_RE = /[\u4e00-\u9fff]/;
const ONLYLOOPS_ENV_RE = /\bONLYLOOPS_[A-Z0-9_]+\b/g;

/**
 * Approved ONLYLOOPS_* environment variable surface in src/.
 * Internal session runtime state lives in `$ONLYLOOPS_SESSION/runtime.json`, never process.env.
 */
const ONLYLOOPS_ENV_ALLOWLIST = new Set([
  // Permanent core contract
  "ONLYLOOPS_HOME",
  "ONLYLOOPS_SESSION",
  "ONLYLOOPS_NO_UPDATE_CHECK",
  // PR 2 cleanup candidates (config / bootstrap)
  "ONLYLOOPS_AGENT_PLAN_PORT",
  "ONLYLOOPS_AGENT_PLAN_SOURCE",
  "ONLYLOOPS_BUILTIN_SKILLS",
  "ONLYLOOPS_FEISHU_PROVIDER_SOURCE",
  "ONLYLOOPS_HOST_HOME",
  "ONLYLOOPS_LOCALE",
  "ONLYLOOPS_MCP_CONFIG",
  "ONLYLOOPS_MCP_OAUTH_TOKENS",
  "ONLYLOOPS_MODEL",
  "ONLYLOOPS_OAUTH_CALLBACK_HOST",
  "ONLYLOOPS_SEARCH_DISABLED",
  "ONLYLOOPS_SESSIONS_DIR",
]);

/**
 * Only these files under src/ may contain CJK literals:
 * - Locale catalogs (`i18n.ts`)
 * - Platform-native bilingual protocol payloads (`feishu-cot.ts`)
 * - Bilingual input/error/prompt parsers (`meter-xray/index.ts`, `primitives.ts`, `feishu-profile.ts`, `feishu-cards.ts` sanitizer prefixes)
 */
const CJK_ALLOWLIST = new Set([
  "modules/protocol-im/i18n.ts",
  "modules/protocol-im/feishu-cot.ts",
  "modules/protocol-im/primitives.ts",
  "modules/protocol-im/feishu-profile.ts",
  "modules/protocol-im/feishu-cards.ts",
  "modules/meter-xray/index.ts",
]);

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

describe("architecture guard: closed-to-change microkernel", () => {
  it("src/core must never import from src/modules or src/providers", () => {
    const files = fs.readdirSync(CORE_DIR).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = fs.readFileSync(path.join(CORE_DIR, file), "utf-8");
      expect(content, `${file} must not import modules`).not.toMatch(/from\s+["'][^"']*modules/);
      expect(content, `${file} must not import providers`).not.toMatch(/from\s+["'][^"']*providers/);
      expect(content, `${file} must not import cli`).not.toMatch(/from\s+["'][^"']*cli/);
    }
  });

  it("keeps src/core runtime compact (< 700 runtime lines, < 900 total with types)", () => {
    const files = fs.readdirSync(CORE_DIR).filter((f) => f.endsWith(".ts"));
    let totalLines = 0;
    let runtimeLines = 0;
    for (const file of files) {
      const lines = fs.readFileSync(path.join(CORE_DIR, file), "utf-8").split(/\r?\n/).length;
      totalLines += lines;
      if (file !== "types.ts") runtimeLines += lines;
    }
    expect(runtimeLines).toBeLessThan(700);
    expect(totalLines).toBeLessThan(900);
  });

  it("preserves FreeHand minimal model-facing surface (~200-word prompt + single bash tool)", () => {
    const prompt = buildSystemPrompt({ transcriptPath: "/tmp/s/transcript.json" });
    const wordCount = prompt.trim().split(/\s+/).length;
    expect(wordCount).toBeLessThan(220);
    expect(prompt).toContain("/tmp/s/transcript.json");
    expect(prompt).toContain("input_image transcript part");

    const tools = buildBashToolSpecs({ workdir: "/tmp/work" });
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe("bash");
  });

  it("keeps every source file under src/ at or below 800 lines", () => {
    const offenders: string[] = [];
    for (const full of walkTsFiles(SRC_DIR)) {
      const rel = path.relative(SRC_DIR, full).split(path.sep).join("/");
      const lines = fs.readFileSync(full, "utf-8").split(/\r?\n/).length;
      if (lines > MAX_SOURCE_FILE_LINES) {
        offenders.push(`${rel} (${lines} lines > ${MAX_SOURCE_FILE_LINES})`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("prevents hardcoded CJK UI copy outside locale catalogs and allowlisted input parsers", () => {
    const offenders: string[] = [];
    for (const full of walkTsFiles(SRC_DIR)) {
      const rel = path.relative(SRC_DIR, full).split(path.sep).join("/");
      if (CJK_ALLOWLIST.has(rel)) continue;
      const content = fs.readFileSync(full, "utf-8");
      if (CJK_RE.test(content)) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
    // Guard feishu-cards.ts so only the 2 input-sanitizer prefix lines contain CJK
    const cardsLines = fs
      .readFileSync(path.join(SRC_DIR, "modules/protocol-im/feishu-cards.ts"), "utf-8")
      .split(/\r?\n/)
      .filter((l) => CJK_RE.test(l));
    expect(cardsLines.length).toBeLessThanOrEqual(2);
  });

  it("locks ONLYLOOPS_* environment variables to the documented allowlist", () => {
    const found = new Map<string, string[]>();
    for (const full of walkTsFiles(SRC_DIR)) {
      const rel = path.relative(SRC_DIR, full).split(path.sep).join("/");
      const content = fs.readFileSync(full, "utf-8");
      for (const match of content.matchAll(ONLYLOOPS_ENV_RE)) {
        const name = match[0];
        if (!ONLYLOOPS_ENV_ALLOWLIST.has(name)) {
          const list = found.get(name) ?? [];
          if (!list.includes(rel)) list.push(rel);
          found.set(name, list);
        }
      }
    }
    expect(Object.fromEntries(found)).toEqual({});
  });
});
