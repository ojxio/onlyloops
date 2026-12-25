import { publishHead, readHead, withTreeWriter } from "./storage.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OnlyLoopsModule, TranscriptItem } from "../../core/types.js";

export type SessionEntryType =
  | "session_meta"
  | "user_message"
  | "assistant_message"
  | "tool_call"
  | "tool_result"
  | "transcript_edit"
  | "branch_summary"
  | "label";

export interface SessionTreeEntry {
  id: string;
  parentId: string | null;
  type: SessionEntryType;
  timestamp: string;
  data: Record<string, unknown>;
}

export interface SavedSessionInfo {
  sessionId: string;
  sessionDir: string;
  name?: string;
  cwd?: string;
  firstPrompt?: string;
  entries: number;
  headId: string | null;
  updatedAt: string;
  updatedAtMs: number;
}

/**
 * Pi-inspired append-only JSONL Tree Session module.
 * Supports non-destructive checkout(), sibling branches in one JSONL file, fork(),
 * session naming/labeling, branch summaries, and Markdown export.
 */
export class SessionTree {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly filePath: string;
  readonly headPath: string;

  private entries = new Map<string, SessionTreeEntry>();
  private order: string[] = [];
  private loadedBytes = 0;
  private needsSeparator = false;
  private headId: string | null = null;

  constructor(sessionDir: string, sessionId?: string) {
    this.sessionDir = path.resolve(sessionDir);
    this.sessionId = sessionId ?? path.basename(this.sessionDir);
    this.filePath = path.join(this.sessionDir, "session.jsonl");
    this.headPath = path.join(this.sessionDir, ".state", "head.json");
    this.refresh();
  }

  private refresh() {
    const state = readHead(this.headPath, this.filePath);
    if (state.bytes !== this.loadedBytes || (state.headId && !this.entries.has(state.headId))) {
      const log = state.bytes ? fs.readFileSync(this.filePath) : Buffer.alloc(0);
      if (log.length < state.bytes) throw new Error("Session tree is shorter than its committed length");
      this.entries.clear();
      this.order = [];
      for (const line of log.toString("utf8", 0, state.bytes).split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as SessionTreeEntry;
          this.entries.set(entry.id, entry);
          this.order.push(entry.id);
        } catch { /* tolerate malformed legacy rows */ }
      }
      this.needsSeparator = state.bytes > 0 && log[state.bytes - 1] !== 10;
      this.loadedBytes = state.bytes;
    }
    if (state.headId && !this.entries.has(state.headId) && !state.legacy) throw new Error("Missing committed session head");
    this.headId = state.headId && this.entries.has(state.headId) ? state.headId : this.order.at(-1) ?? null;
    return state;
  }

  getHeadId(): string | null { this.refresh(); return this.headId; }
  getEntry(id: string): SessionTreeEntry | undefined { this.refresh(); return this.entries.get(id); }
  allEntries(): SessionTreeEntry[] { this.refresh(); return this.order.map((id) => this.entries.get(id)!); }

  append(type: SessionEntryType, data: Record<string, unknown>): SessionTreeEntry {
    return this.writeHead(() => ({
      id: `e_${crypto.randomBytes(4).toString("hex")}`,
      parentId: this.headId, type, timestamp: new Date().toISOString(), data,
    }), true);
  }

  private writeHead(select: () => SessionTreeEntry, append: boolean): SessionTreeEntry {
    fs.mkdirSync(path.dirname(this.headPath), { recursive: true });
    return withTreeWriter(this.headPath, () => {
      const state = this.refresh();
      if (state.size < state.bytes) throw new Error("Missing committed session data");
      // A checkout can point to an older node. Recover by length, never by head position.
      if (state.size > state.bytes) fs.truncateSync(this.filePath, state.bytes);
      const entry = select();
      const line = append ? (this.needsSeparator ? "\n" : "") + JSON.stringify(entry) + "\n" : "";
      const end = state.bytes + Buffer.byteLength(line);
      if (state.legacy && append) publishHead(this.headPath, this.sessionId, this.headId, state.bytes);
      try {
        if (append) fs.appendFileSync(this.filePath, line, "utf8");
        publishHead(this.headPath, this.sessionId, entry.id, end);
      } catch (error) {
        const stat = fs.statSync(this.filePath, { throwIfNoEntry: false });
        if (append && stat?.isFile() && stat.size > state.bytes) fs.truncateSync(this.filePath, state.bytes);
        throw error;
      }
      if (append) {
        this.needsSeparator = false;
        this.loadedBytes = end;
        this.entries.set(entry.id, entry);
        this.order.push(entry.id);
      }
      this.headId = entry.id;
      return entry;
    });
  }

  setName(name: string): SessionTreeEntry {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Session name must be non-empty.");
    return this.append("session_meta", { name: trimmed });
  }

  getName(): string | undefined {
    let latest: string | undefined;
    for (const entry of this.allEntries()) {
      if (entry.type === "session_meta" && typeof entry.data.name === "string" && entry.data.name.trim()) {
        latest = entry.data.name.trim();
      }
    }
    return latest;
  }

  getCwd(): string | undefined {
    for (const entry of this.allEntries()) {
      if (entry.type === "session_meta" && typeof entry.data.cwd === "string" && entry.data.cwd.trim()) {
        return entry.data.cwd.trim();
      }
    }
    return undefined;
  }

  getScopeKey(): string | undefined {
    for (const entry of this.allEntries()) {
      if (entry.type === "session_meta" && typeof entry.data.scopeKey === "string" && entry.data.scopeKey.trim()) {
        return entry.data.scopeKey.trim();
      }
    }
    return undefined;
  }

  getFirstUserMessage(): string | undefined {
    for (const entry of this.allEntries()) {
      if (entry.type === "user_message" && typeof entry.data.text === "string" && entry.data.text.trim()) {
        return entry.data.text.trim();
      }
    }
    return undefined;
  }

  setLabel(label: string, targetEntryId: string | null = this.getHeadId()): SessionTreeEntry {
    const trimmed = label.trim();
    if (!trimmed) throw new Error("Label must be non-empty.");
    return this.append("label", { label: trimmed, ...(targetEntryId ? { targetEntryId } : {}) });
  }

  getLabels(): Array<{ entryId: string; targetEntryId?: string; label: string; timestamp: string }> {
    const out: Array<{ entryId: string; targetEntryId?: string; label: string; timestamp: string }> = [];
    for (const entry of this.allEntries()) {
      if (entry.type === "label" && typeof entry.data.label === "string") {
        out.push({
          entryId: entry.id,
          ...(typeof entry.data.targetEntryId === "string" ? { targetEntryId: entry.data.targetEntryId } : {}),
          label: entry.data.label,
          timestamp: entry.timestamp,
        });
      }
    }
    return out;
  }

  addBranchSummary(summary: string, fromEntryId?: string): SessionTreeEntry {
    const trimmed = summary.trim();
    if (!trimmed) throw new Error("Branch summary must be non-empty.");
    return this.append("branch_summary", { summary: trimmed, ...(fromEntryId ? { fromEntryId } : {}) });
  }

  checkout(targetEntryId: string, branchSummary?: string): SessionTreeEntry {
    const target = this.getEntry(targetEntryId);
    if (!target) throw new Error(`Session entry "${targetEntryId}" not found.`);
    const previousHead = this.headId;
    this.writeHead(() => target, false);
    if (branchSummary?.trim()) {
      return this.addBranchSummary(branchSummary, previousHead ?? undefined);
    }
    return target;
  }

  getBranch(fromId: string | null = this.getHeadId()): SessionTreeEntry[] {
    const chain: SessionTreeEntry[] = [];
    const seen = new Set<string>();
    let cursor = fromId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const entry = this.entries.get(cursor);
      if (!entry) break;
      chain.push(entry);
      cursor = entry.parentId;
    }
    return chain.reverse();
  }

  rebuildTranscript(fromId: string | null = this.getHeadId()): TranscriptItem[] {
    const items: TranscriptItem[] = [];
    for (const entry of this.getBranch(fromId)) {
      if (entry.type === "user_message" && typeof entry.data.text === "string") {
        items.push({ type: "message", role: "user", content: entry.data.text });
      } else if (entry.type === "assistant_message" && typeof entry.data.text === "string" && entry.data.text) {
        items.push({ type: "message", role: "assistant", content: entry.data.text });
      } else if (entry.type === "tool_call") {
        items.push({
          type: "function_call",
          call_id: String(entry.data.callId ?? ""),
          name: String(entry.data.name ?? "bash"),
          arguments: String(entry.data.arguments ?? "{}"),
        });
      } else if (entry.type === "tool_result") {
        items.push({
          type: "function_call_output",
          call_id: String(entry.data.callId ?? ""),
          output: String(entry.data.output ?? ""),
        });
      } else if (entry.type === "branch_summary" && typeof entry.data.summary === "string") {
        items.push({ type: "message", role: "developer", content: `[branch summary] ${entry.data.summary}` });
      }
    }
    return items;
  }

  exportMarkdown(fromId: string | null = this.getHeadId()): string {
    const name = this.getName();
    const cwd = this.getCwd();
    const lines: string[] = [
      `# Session ${name ? `${name} (\`${this.sessionId}\`)` : `\`${this.sessionId}\``}`,
      ...(cwd ? [`- **Working directory**: \`${cwd}\``] : []),
      `- **Head**: \`${fromId ?? "-"}\``,
      "",
    ];
    for (const entry of this.getBranch(fromId)) {
      if (entry.type === "user_message" && typeof entry.data.text === "string") {
        lines.push(`## User (${entry.timestamp})`, "", entry.data.text, "");
      } else if (entry.type === "assistant_message" && typeof entry.data.text === "string") {
        const model = typeof entry.data.model === "string" ? ` · ${entry.data.model}` : "";
        lines.push(`## Assistant (${entry.timestamp}${model})`, "", entry.data.text, "");
      } else if (entry.type === "tool_call" && typeof entry.data.command === "string") {
        lines.push(`### Tool Call \`${String(entry.data.callId ?? "")}\``, "", "```bash", entry.data.command, "```", "");
      } else if (entry.type === "tool_result" && typeof entry.data.output === "string") {
        const exit = entry.data.exitCode !== undefined ? ` (exit ${String(entry.data.exitCode)})` : "";
        lines.push(`#### Tool Output${exit}`, "", "```", entry.data.output, "```", "");
      } else if (entry.type === "branch_summary" && typeof entry.data.summary === "string") {
        lines.push(`> **Branch summary**: ${entry.data.summary}`, "");
      } else if (entry.type === "label" && typeof entry.data.label === "string") {
        lines.push(`> **Label**: \`#${entry.data.label}\``, "");
      }
    }
    return lines.join("\n").trimEnd() + "\n";
  }

  fork(newSessionDir: string, fromEntryId: string | null = this.getHeadId()): SessionTree {
    const branch = this.getBranch(fromEntryId);
    fs.mkdirSync(newSessionDir, { recursive: true });
    const forked = new SessionTree(newSessionDir);
    for (const entry of branch) forked.append(entry.type, { ...entry.data });
    return forked;
  }

  renderTree(): string {
    const children = new Map<string | null, SessionTreeEntry[]>();
    for (const entry of this.allEntries()) {
      const list = children.get(entry.parentId) ?? [];
      list.push(entry);
      children.set(entry.parentId, list);
    }
    const lines: string[] = [];
    const walk = (parentId: string | null, prefix: string) => {
      const kids = children.get(parentId) ?? [];
      kids.forEach((kid, idx) => {
        const isLast = idx === kids.length - 1;
        const connector = parentId === null ? "" : isLast ? "└─ " : "├─ ";
        const marker = kid.id === this.headId ? " *HEAD*" : "";
        const preview = summarizeEntry(kid);
        lines.push(`${prefix}${connector}${kid.id} [${kid.type}]${marker} ${preview}`);
        walk(kid.id, parentId === null ? "" : prefix + (isLast ? "   " : "│  "));
      });
    };
    walk(null, "");
    return lines.join("\n");
  }
}

export function unwrapPromptPreview(raw: string): string {
  if (!raw.startsWith("{")) return raw;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
    const envelope = parsed as Record<string, unknown>;
    if (envelope.source !== "Feishu") return raw;
    for (const key of ["operator_instruction", "peer_message", "quote"] as const) {
      const part = envelope[key];
      if (part && typeof part === "object" && !Array.isArray(part)) {
        const text = (part as { text?: unknown }).text;
        if (typeof text === "string" && text.trim()) return text.trim();
      }
    }
    for (const key of ["operator_instruction", "peer_message", "quote"] as const) {
      const part = envelope[key];
      if (part && typeof part === "object" && !Array.isArray(part)) {
        const kind = (part as { msg_type?: unknown }).msg_type;
        if (typeof kind === "string" && kind.trim()) return `[${kind.trim()}]`;
      }
    }
    return "";
  } catch { /* keep non-JSON prompts starting with '{' verbatim */ }
  return raw;
}

function readSessionSummary(sessionDir: string, sessionId: string, compact: boolean): SavedSessionInfo | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(sessionDir);
  } catch {
    return undefined;
  }
  if (!stat.isDirectory()) return undefined;

  const jsonlPath = path.join(sessionDir, "session.jsonl");
  const transcriptPath = path.join(sessionDir, "transcript.json");
  // A session may be a legacy log without a head. Never follow links into a different root.
  const stateDir = path.join(sessionDir, ".state");
  if (fs.lstatSync(stateDir, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
  for (const file of [jsonlPath, transcriptPath, path.join(stateDir, "head.json")]) {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info && !info.isFile()) return undefined;
  }
  if (!fs.existsSync(jsonlPath) && !fs.existsSync(transcriptPath)) return undefined;

  let mtimeMs = stat.mtimeMs;
  for (const p of [jsonlPath, transcriptPath]) {
    try {
      const s = fs.statSync(p);
      if (s.mtimeMs > mtimeMs) mtimeMs = s.mtimeMs;
    } catch { /* ignore */ }
  }

  const tree = new SessionTree(sessionDir, sessionId);
  const all = tree.allEntries();
  const lastTs = all.length > 0 ? all[all.length - 1]!.timestamp : undefined;
  const lastMs = lastTs ? Date.parse(lastTs) : NaN;
  let firstPrompt = tree.getFirstUserMessage();
  if (compact && firstPrompt) {
    firstPrompt = Array.from(unwrapPromptPreview(firstPrompt).replace(/\s+/gu, " ").trim().slice(0, 240)).slice(0, 120).join("");
  }
  const updatedAtMs = Number.isFinite(lastMs) ? Math.max(mtimeMs, lastMs) : mtimeMs;
  return {
    sessionId,
    sessionDir,
    ...(tree.getName() ? { name: tree.getName() } : {}),
    ...(tree.getCwd() ? { cwd: tree.getCwd() } : {}),
    ...(firstPrompt ? { firstPrompt } : {}),
    entries: all.length,
    headId: tree.getHeadId(),
    updatedAt: new Date(updatedAtMs).toISOString(),
    updatedAtMs,
  };
}

export function listSavedSessions(sessionsRoot: string, options: { compact?: boolean } = {}): SavedSessionInfo[] {
  if (!fs.existsSync(sessionsRoot)) return [];
  const results: SavedSessionInfo[] = [];
  for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const info = readSessionSummary(path.join(sessionsRoot, entry.name), entry.name, !!options.compact);
      if (info) results.push(info);
    } catch {
      // Skip an unreadable session without guessing its committed length.
    }
  }
  return results.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.sessionId.localeCompare(b.sessionId));
}

export function findSessionToResume(
  sessionsRoot: string,
  options: { cwd?: string; query?: string; continueLatest?: boolean } = {},
): SavedSessionInfo | undefined {
  const all = listSavedSessions(sessionsRoot);
  if (all.length === 0) return undefined;
  const normalizedCwd = options.cwd ? path.resolve(options.cwd) : undefined;
  const query = options.query?.trim();

  if (query) {
    const exact = all.find((s) => s.sessionId === query);
    if (exact) return exact;
    const lower = query.toLowerCase();
    const prefix = all.find((s) => s.sessionId.toLowerCase().startsWith(lower));
    if (prefix) return prefix;
    const byName = all.find((s) => s.name?.toLowerCase().includes(lower));
    if (byName) return byName;
    return all.find((s) => s.firstPrompt?.toLowerCase().includes(lower));
  }

  if (options.continueLatest && normalizedCwd) {
    return all.find((s) => s.cwd && path.resolve(s.cwd) === normalizedCwd);
  }
  return all[0];
}

export function createTreeSessionModule(
  sessionDir: string,
  sessionId?: string,
  options: { scopeKey?: string } = {},
): OnlyLoopsModule & { tree: SessionTree } {
  const tree = new SessionTree(sessionDir, sessionId);
  const scopeKey = options.scopeKey?.trim() || undefined;

  return {
    name: "tree-session",
    tree,
    onSessionStart(ctx) {
      if (!tree.getCwd()) {
        tree.append("session_meta", {
          cwd: ctx.cwd,
          sessionId: ctx.sessionId,
          ...(scopeKey ? { scopeKey } : {}),
        });
      }
    },
    onUserMessage(text) {
      tree.append("user_message", { text });
    },
    onEvent(ev) {
      if (ev.type === "tool_start") {
        tree.append("tool_call", {
          callId: ev.callId,
          name: "bash",
          command: ev.command,
          arguments: JSON.stringify({ command: ev.command, description: ev.description ?? "" }),
        });
      } else if (ev.type === "tool_end") {
        tree.append("tool_result", {
          callId: ev.callId,
          exitCode: ev.result.exitCode,
          output: ev.result.output,
          blocked: ev.blocked,
        });
      } else if (ev.type === "transcript_edit") {
        tree.append("transcript_edit", { ...ev.record });
      } else if (ev.type === "turn_end" && ev.text) {
        tree.append("assistant_message", { text: ev.text, model: ev.model, providerId: ev.providerId });
      }
    },
  };
}

function summarizeEntry(entry: SessionTreeEntry): string {
  const d = entry.data;
  if (typeof d.name === "string") return `name=${JSON.stringify(d.name.slice(0, 50))}`;
  if (typeof d.text === "string") return JSON.stringify(d.text.slice(0, 60));
  if (typeof d.command === "string") return `$ ${d.command.slice(0, 60)}`;
  if (typeof d.summary === "string") return d.summary.slice(0, 80);
  if (typeof d.label === "string") return `#${d.label}`;
  return "";
}
