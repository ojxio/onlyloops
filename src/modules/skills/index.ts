import fs from "node:fs";
import path from "node:path";
import type { OnlyLoopsModule } from "../../core/types.js";
import { resolveOnlyloopsHome } from "../user-instructions/index.js";
import { BUILTIN_SKILLS } from "./builtins.js";

export type ResourceSource = "builtin" | "user" | "project" | "explicit";

export interface SkillEntry {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  source: ResourceSource;
  disableModelInvocation: boolean;
}

export interface SkillDiagnostic {
  level: "warning" | "error";
  path: string;
  message: string;
}

export interface SkillDiscoveryResult {
  skills: SkillEntry[];
  diagnostics: SkillDiagnostic[];
}

export interface SkillDiscoveryOptions {
  cwd?: string;
  onlyloopsHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  paths?: string[];
  includeDefaults?: boolean;
  includeBuiltins?: boolean;
}

export interface LoadedSkill {
  skill: SkillEntry;
  body: string;
  raw: string;
}

export interface SkillsModuleOptions extends SkillDiscoveryOptions {
  /**
   * Progressive disclosure: default `false` so zero resident context is injected unless
   * a host explicitly opts in to advertising `<available_skills>` in the system prompt.
   */
  includeCatalogInPrompt?: boolean;
  catalogFormat?: "xml" | "compact";
}

export interface PromptTemplate {
  name: string;
  description: string;
  content: string;
  filePath: string;
  source: ResourceSource;
}

export interface PromptTemplateOptions {
  cwd?: string;
  onlyloopsHome?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  paths?: string[];
  includeDefaults?: boolean;
  includeBuiltins?: boolean;
}

export interface ParsedFrontmatter {
  frontmatter: Record<string, string | boolean>;
  body: string;
  hasFrontmatter: boolean;
}

const MAX_SKILL_NAME_LENGTH = 64;
const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".next", ".turbo"]);

/**
 * Lightweight zero-dependency YAML-subset frontmatter parser for SKILL.md and prompt templates.
 * Supports key: value, single/double quoted strings, booleans, and folded/literal blocks (> / |).
 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false };
  }
  const lines = normalized.split("\n");
  let closingIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "---") {
      closingIdx = i;
      break;
    }
  }
  if (closingIdx === -1) {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false };
  }

  const frontmatter: Record<string, string | boolean> = {};
  const fmLines = lines.slice(1, closingIdx);
  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i]!;
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const rawVal = match[2]!.trim();

    if (rawVal === "|" || rawVal === ">" || rawVal === "|-" || rawVal === ">-") {
      const blockLines: string[] = [];
      let indent: number | undefined;
      while (i + 1 < fmLines.length) {
        const nextLine = fmLines[i + 1]!;
        if (!nextLine.trim()) {
          blockLines.push("");
          i += 1;
          continue;
        }
        const leadMatch = /^(\s+)/.exec(nextLine);
        if (!leadMatch) break;
        if (indent === undefined) indent = leadMatch[1]!.length;
        blockLines.push(nextLine.slice(Math.min(indent, leadMatch[1]!.length)));
        i += 1;
      }
      const joined = rawVal.startsWith(">")
        ? blockLines.map((l) => l.trim()).join(" ").replace(/\s+/g, " ").trim()
        : blockLines.join("\n").trim();
      frontmatter[key] = joined;
      continue;
    }

    if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) {
      const inner = rawVal.slice(1, -1);
      frontmatter[key] = rawVal.startsWith('"')
        ? inner.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\")
        : inner;
    } else if (rawVal === "true") {
      frontmatter[key] = true;
    } else if (rawVal === "false") {
      frontmatter[key] = false;
    } else {
      frontmatter[key] = rawVal;
    }
  }

  const body = lines.slice(closingIdx + 1).join("\n").replace(/^\n+/, "");
  return { frontmatter, body, hasFrontmatter: true };
}

function safeRealpath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function collectSkillFilesFromDir(dirPath: string, isRoot: boolean, visitedDirs: Set<string>, out: string[]): void {
  const realDir = safeRealpath(dirPath);
  if (visitedDirs.has(realDir)) return;
  visitedDirs.add(realDir);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  // If this non-root directory itself contains SKILL.md, treat it as a skill package root and do not recurse further.
  if (!isRoot) {
    const skillFile = entries.find((e) => e.name === "SKILL.md");
    if (skillFile) {
      const full = path.join(dirPath, skillFile.name);
      try {
        if (fs.statSync(full).isFile()) {
          out.push(full);
          return;
        }
      } catch {
        return;
      }
    }
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dirPath, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      collectSkillFilesFromDir(full, false, visitedDirs, out);
    } else if (stat.isFile()) {
      if (isRoot && entry.name.endsWith(".md")) {
        out.push(full);
      } else if (!isRoot && entry.name === "SKILL.md") {
        out.push(full);
      }
    }
  }
}

function validateSkillName(name: string): string | undefined {
  if (!name) return "skill name is empty";
  if (name.length > MAX_SKILL_NAME_LENGTH) {
    return `skill name "${name}" exceeds ${MAX_SKILL_NAME_LENGTH} characters`;
  }
  if (!SKILL_NAME_RE.test(name)) {
    return `skill name "${name}" must use lowercase letters, digits, and single hyphens`;
  }
  return undefined;
}

function loadSkillFromFile(
  filePath: string,
  source: ResourceSource,
  diagnostics: SkillDiagnostic[],
): SkillEntry | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    diagnostics.push({
      level: "error",
      path: filePath,
      message: `Failed to read skill file: ${error instanceof Error ? error.message : String(error)}`,
    });
    return undefined;
  }

  const { frontmatter } = parseFrontmatter(raw);
  const baseDir = path.dirname(filePath);
  const isSkillMd = path.basename(filePath) === "SKILL.md";
  const inferredName = isSkillMd ? path.basename(baseDir) : path.basename(filePath, ".md");
  const fmName = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  const name = fmName || inferredName;

  const nameError = validateSkillName(name);
  if (nameError) {
    diagnostics.push({ level: "warning", path: filePath, message: nameError });
    return undefined;
  }
  if (isSkillMd && fmName && fmName !== path.basename(baseDir)) {
    diagnostics.push({
      level: "warning",
      path: filePath,
      message: `skill name "${fmName}" does not match parent directory "${path.basename(baseDir)}"`,
    });
  }

  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!description) {
    diagnostics.push({
      level: "warning",
      path: filePath,
      message: `skill "${name}" is missing a required description in frontmatter`,
    });
    return undefined;
  }
  if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    diagnostics.push({
      level: "warning",
      path: filePath,
      message: `skill "${name}" description exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} characters`,
    });
  }

  const disableModelInvocation =
    frontmatter["disable-model-invocation"] === true ||
    frontmatter["disable-model-invocation"] === "true" ||
    frontmatter.disableModelInvocation === true;

  return {
    name,
    description,
    filePath: path.resolve(filePath),
    baseDir: path.resolve(baseDir),
    source,
    disableModelInvocation,
  };
}

/**
 * Discover Agent Skills from user (`~/.onlyloops/skills`), project (`<cwd>/.onlyloops/skills`),
 * and optional explicit paths. Project skills override user skills of the same name.
 */
export function discoverSkills(options: SkillDiscoveryOptions = {}): SkillDiscoveryResult {
  const diagnostics: SkillDiagnostic[] = [];
  const roots: Array<{ dirOrFile: string; source: ResourceSource }> = [];

  if (options.includeDefaults !== false) {
    const onlyloopsHome = resolveOnlyloopsHome(options);
    roots.push({ dirOrFile: path.join(onlyloopsHome, "skills"), source: "user" });
    if (options.cwd) {
      roots.push({ dirOrFile: path.join(path.resolve(options.cwd), ".onlyloops", "skills"), source: "project" });
    }
  }
  for (const p of options.paths ?? []) {
    if (p.trim()) roots.push({ dirOrFile: path.resolve(p), source: "explicit" });
  }

  const byName = new Map<string, SkillEntry>();
  if (options.includeBuiltins) {
    for (const b of BUILTIN_SKILLS) {
      byName.set(b.name, {
        name: b.name,
        description: b.description,
        filePath: `builtin:${b.name}`,
        baseDir: "builtin",
        source: "builtin",
        disableModelInvocation: false,
      });
    }
  }
  const seenRealFiles = new Set<string>();

  for (const root of roots) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(root.dirOrFile);
    } catch {
      continue;
    }

    const candidates: string[] = [];
    if (stat.isFile()) {
      candidates.push(root.dirOrFile);
    } else if (stat.isDirectory()) {
      collectSkillFilesFromDir(root.dirOrFile, true, new Set<string>(), candidates);
    }

    for (const file of candidates) {
      const realFile = safeRealpath(file);
      if (seenRealFiles.has(realFile)) continue;
      seenRealFiles.add(realFile);

      const entry = loadSkillFromFile(file, root.source, diagnostics);
      if (!entry) continue;

      const existing = byName.get(entry.name);
      if (existing) {
        if (existing.source !== entry.source) {
          diagnostics.push({
            level: "warning",
            path: entry.filePath,
            message: `skill "${entry.name}" from ${entry.source} overrides ${existing.source} (${existing.filePath})`,
          });
          byName.set(entry.name, entry);
        } else {
          diagnostics.push({
            level: "warning",
            path: entry.filePath,
            message: `duplicate skill "${entry.name}" in ${entry.source} scope ignored (keeping ${existing.filePath})`,
          });
        }
      } else {
        byName.set(entry.name, entry);
      }
    }
  }

  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { skills, diagnostics };
}

export function loadSkillContent(name: string, options: SkillDiscoveryOptions = {}): LoadedSkill | undefined {
  const { skills } = discoverSkills(options);
  const skill = skills.find((s) => s.name === name);
  if (!skill) return undefined;
  if (skill.source === "builtin") {
    const builtin = BUILTIN_SKILLS.find((b) => b.name === skill.name);
    if (!builtin) return undefined;
    return { skill, body: builtin.body.trim(), raw: builtin.body };
  }
  const raw = fs.readFileSync(skill.filePath, "utf-8");
  const { body } = parseFrontmatter(raw);
  return { skill, body: body.trim(), raw };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Render an XML skill catalog (excluding skills marked `disable-model-invocation: true`).
 * Returns an empty string when no visible skills are available.
 */
export function formatSkillsForPrompt(skills: SkillEntry[]): string {
  const visible = skills.filter((s) => !s.disableModelInvocation);
  if (visible.length === 0) return "";
  const lines = [
    "The following skills provide specialized instructions for specific tasks. Read a skill's SKILL.md only when relevant to the user's request.",
    "<available_skills>",
  ];
  for (const s of visible) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(s.name)}</name>`);
    lines.push(`    <description>${escapeXml(s.description)}</description>`);
    lines.push(`    <location>${escapeXml(s.filePath)}</location>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

/**
 * Expand an explicit `/skill:<name> [args]` command into a structured prompt block.
 * Returns `undefined` if input is not a `/skill:` command or if no matching skill exists.
 */
export function expandSkillCommand(
  input: string,
  options: SkillDiscoveryOptions = {},
): { skill: SkillEntry; expanded: string; args: string } | undefined {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/skill:")) return undefined;
  const rest = trimmed.slice("/skill:".length);
  const spaceIdx = rest.search(/\s/);
  const name = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).trim();
  const args = spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1).trim();
  if (!name) return undefined;

  const loaded = loadSkillContent(name, options);
  if (!loaded) return undefined;

  const block = [
    `<skill name="${escapeXml(loaded.skill.name)}" location="${escapeXml(loaded.skill.filePath)}">`,
    `References are relative to ${loaded.skill.baseDir}.`,
    "",
    loaded.body,
    "</skill>",
  ].join("\n");

  const expanded = args ? `${block}\n\n${args}` : block;
  return { skill: loaded.skill, expanded, args };
}

/**
 * Progressive-disclosure Agent Skills host module.
 * Injects ZERO resident context by default (`includeCatalogInPrompt: false`).
 * When explicitly enabled, snapshots `<available_skills>` once at module creation so prompt caches stay stable.
 */
export function formatCompactSkillsHint(skills: SkillEntry[]): string {
  const visible = skills.filter((s) => !s.disableModelInvocation);
  if (visible.length === 0) return "";
  const items = visible.map((s) => `${s.name} (${s.description})`).join("; ");
  return `Skills (run \`onlyloops skill show <name>\` only when relevant): ${items}`;
}

export function createSkillsModule(options: SkillsModuleOptions = {}): OnlyLoopsModule {
  let fragment: string | undefined;
  if (options.includeCatalogInPrompt === true) {
    const { skills } = discoverSkills(options);
    const catalog = options.catalogFormat === "compact"
      ? formatCompactSkillsHint(skills)
      : formatSkillsForPrompt(skills);
    fragment = catalog || undefined;
  }

  return {
    name: "agent-skills",
    promptFragment() {
      return fragment;
    },
  };
}

/**
 * Parse command arguments respecting single quotes, double quotes, and backslash escapes.
 */
export function parseCommandArgs(argsString: string): string[] {
  const args: string[] = [];
  let current = "";
  let inQuote: '"' | "'" | null = null;
  let tokenStarted = false;

  for (let i = 0; i < argsString.length; i++) {
    const ch = argsString[i]!;
    if (inQuote) {
      if (ch === "\\" && inQuote === '"' && i + 1 < argsString.length) {
        const next = argsString[i + 1]!;
        if (next === '"' || next === "\\") {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === inQuote) {
        inQuote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
      tokenStarted = true;
    } else if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current);
        current = "";
        tokenStarted = false;
      }
    } else {
      current += ch;
      tokenStarted = true;
    }
  }
  if (tokenStarted) args.push(current);
  return args;
}

/**
 * Single-pass substitution for `$1`, `$2`, `$@`, `$ARGUMENTS`, `${@:N}`, and `${@:N:L}`.
 * Single-pass evaluation prevents substituted argument values containing `$1`/`$@` from being re-expanded.
 */
export function substituteTemplateArgs(template: string, args: string[]): string {
  return template.replace(
    /\$\{@:(\d+)(?::(\d+))?\}|\$ARGUMENTS|\$@|\$(\d+)/g,
    (_match, sliceStart?: string, sliceLen?: string, posIndex?: string) => {
      if (sliceStart !== undefined) {
        const start = Math.max(0, Number(sliceStart) - 1);
        if (sliceLen !== undefined) {
          return args.slice(start, start + Number(sliceLen)).join(" ");
        }
        return args.slice(start).join(" ");
      }
      if (posIndex !== undefined) {
        const idx = Number(posIndex) - 1;
        return idx >= 0 && idx < args.length ? args[idx]! : "";
      }
      return args.join(" ");
    },
  );
}

/**
 * Discover reusable Markdown prompt templates from `~/.onlyloops/prompts` and `<cwd>/.onlyloops/prompts`.
 * Project templates override user templates with the same name.
 */
export function discoverPromptTemplates(options: PromptTemplateOptions = {}): PromptTemplate[] {
  const roots: Array<{ dirOrFile: string; source: ResourceSource }> = [];
  if (options.includeDefaults !== false) {
    const onlyloopsHome = resolveOnlyloopsHome(options);
    roots.push({ dirOrFile: path.join(onlyloopsHome, "prompts"), source: "user" });
    if (options.cwd) {
      roots.push({ dirOrFile: path.join(path.resolve(options.cwd), ".onlyloops", "prompts"), source: "project" });
    }
  }
  for (const p of options.paths ?? []) {
    if (p.trim()) roots.push({ dirOrFile: path.resolve(p), source: "explicit" });
  }

  const byName = new Map<string, PromptTemplate>();
  const seenRealFiles = new Set<string>();

  for (const root of roots) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(root.dirOrFile);
    } catch {
      continue;
    }

    const files: string[] = [];
    if (stat.isFile() && root.dirOrFile.endsWith(".md")) {
      files.push(root.dirOrFile);
    } else if (stat.isDirectory()) {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(root.dirOrFile, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith(".") || !entry.name.endsWith(".md")) continue;
        const full = path.join(root.dirOrFile, entry.name);
        try {
          if (fs.statSync(full).isFile()) files.push(full);
        } catch {
          continue;
        }
      }
    }

    for (const file of files) {
      const real = safeRealpath(file);
      if (seenRealFiles.has(real)) continue;
      seenRealFiles.add(real);

      let raw: string;
      try {
        raw = fs.readFileSync(file, "utf-8");
      } catch {
        continue;
      }
      const { frontmatter, body } = parseFrontmatter(raw);
      const name = path.basename(file, ".md");
      const content = body.trim();
      const firstLine = content.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
      const description =
        typeof frontmatter.description === "string" && frontmatter.description.trim()
          ? frontmatter.description.trim()
          : firstLine.slice(0, 80);

      byName.set(name, {
        name,
        description,
        content,
        filePath: path.resolve(file),
        source: root.source,
      });
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Expand a `/<templateName> [args...]` invocation if it matches one of the discovered templates.
 */
export function expandPromptTemplate(
  input: string,
  templates: PromptTemplate[],
): { template: PromptTemplate; expanded: string; args: string[] } | undefined {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("/skill:")) return undefined;
  const rest = trimmed.slice(1);
  const spaceIdx = rest.search(/\s/);
  const name = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).trim();
  if (!name) return undefined;
  const template = templates.find((t) => t.name === name);
  if (!template) return undefined;
  const rawArgs = spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1).trim();
  const args = rawArgs ? parseCommandArgs(rawArgs) : [];
  const expanded = substituteTemplateArgs(template.content, args);
  return { template, expanded, args };
}
