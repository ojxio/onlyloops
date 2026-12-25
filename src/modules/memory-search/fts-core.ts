import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { trimIncompleteUtf8 } from "../../utf8-boundary.js";

export const MAX_INDEX_TOOL_RESULT_BYTES = 16 * 1024;
export const INDEX_TOOL_RESULT_HEAD_BYTES = 12 * 1024;
export const INDEX_TOOL_RESULT_TAIL_BYTES = 4 * 1024;
export const DEFAULT_SHOW_TEXT_BYTES = 4 * 1024;
export const DEFAULT_SNIPPET_MAX_CHARS = 200;

export const ROLE_WEIGHT: Record<string, number> = {
  assistant_message: 1.6,
  branch_summary: 1.6,
  label: 1.6,
  user_message: 1.5,
  tool_call: 1.0,
  tool_result: 0.85,
};

export const CWD_BOOST = 1.25;
const RECENCY_BOOST = 0.25;
const RECENCY_SCALE_DAYS = 14;
const MULTI_HIT_FACTOR = 0.12;
const MULTI_HIT_CAP = 16;
const DAY_MS = 86_400_000;

const HAN_RUN_RE = /\p{Script=Han}+/gu;
const HAN_FULL_RE = /^\p{Script=Han}+$/u;
const MAX_OR_BRANCHES = 24;
const MAX_QUERY_TOKENS = 64;
const DURATION_RE = /^(\d+)([mhdw])$/i;
const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

// Standard English grammar/question stopwords dropped ONLY during zero-hit relaxed OR fallback.
const RELAX_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "else", "when", "at", "by", "for",
  "with", "about", "against", "between", "into", "through", "during", "before", "after",
  "above", "below", "to", "from", "up", "down", "in", "out", "on", "off", "over", "under",
  "again", "further", "once", "here", "there", "where", "why", "how", "all", "any", "both",
  "each", "few", "more", "most", "other", "some", "such", "no", "nor", "not", "only", "own",
  "same", "so", "than", "too", "very", "s", "t", "can", "will", "just", "don", "should",
  "now", "i", "me", "my", "myself", "we", "our", "ours", "ourselves", "you", "your", "yours",
  "yourself", "yourselves", "he", "him", "his", "himself", "she", "her", "hers", "herself",
  "it", "its", "itself", "they", "them", "their", "theirs", "themselves", "what", "which",
  "who", "whom", "this", "that", "these", "those", "am", "is", "are", "was", "were", "be",
  "been", "being", "have", "has", "had", "having", "do", "does", "did", "doing", "would",
  "could", "ought", "of", "as", "until", "while", "also", "tell", "know",
  "give", "please",
]);

// Common Chinese function/question words (ASCII \uXXXX escapes keep src/ free of literal CJK copy).
// Matched only against whole Intl.Segmenter tokens on Han runs of length >= 4.
const ZH_STOPWORDS = new Set([
  "\u7684", "\u4e86", "\u5728", "\u662f", "\u6211", "\u4f60", // de, le, zai, shi, wo, ni
  "\u4ed6", "\u5979", "\u5b83", "\u6211\u4eec", "\u4f60\u4eec", "\u4ed6\u4eec", // ta(m/f/it), women, nimen, tamen
  "\u8fd9", "\u90a3", "\u8fd9\u4e2a", "\u90a3\u4e2a", "\u8fd9\u4e9b", "\u90a3\u4e9b", // zhe, na, zhege, nage, zhexie, naxie
  "\u6709", "\u548c", "\u4e0e", "\u53ca", "\u5c31", "\u90fd", // you, he, yu, ji, jiu, dou
  "\u4e5f", "\u5f88", "\u8fd8", "\u8981", "\u4f1a", "\u80fd", // ye, hen, hai, yao, hui, neng
  "\u53ef\u4ee5", "\u628a", "\u88ab", "\u7ed9", "\u5bf9", "\u4ece", // keyi, ba, bei, gei, dui, cong
  "\u5230", "\u4e3a", "\u4ee5", "\u4e8e", "\u800c", "\u4f46", // dao, wei, yi, yu, er, dan
  "\u4f46\u662f", "\u5982\u679c", "\u56e0\u4e3a", "\u6240\u4ee5", "\u867d\u7136", "\u6216\u8005", // danshi, ruguo, yinwei, suoyi, suiran, huozhe
  "\u8fd8\u662f", "\u5417", "\u5462", "\u5427", "\u554a", "\u5440", // haishi, ma, ne, ba, a, ya
  "\u54e6", "\u561b", "\u5566", "\u54c8", "\u4e48", "\u600e\u4e48", // o, ma, la, ha, me, zenme
  "\u4ec0\u4e48", "\u54ea\u91cc", "\u54ea\u513f", "\u54ea\u4e2a", "\u54ea\u4e9b", "\u591a\u5c11", // shenme, nali, nar, nage, naxie, duoshao
  "\u51e0", "\u5982\u4f55", "\u4e3a\u4ec0\u4e48", "\u662f\u5426", "\u600e\u6837", "\u600e\u4e48\u6837", // ji, ruhe, weishenme, shifou, zenyang, zenmeyang
  "\u4e00\u4e0b", "\u4e00\u4e2a", "\u4e00\u4e9b", "\u4e00\u79cd", "\u4e4b", "\u91cc", // yixia, yige, yixie, yizhong, zhi, li
  "\u4e2a", "\u79cd", "\u6b21", "\u7740", "\u8fc7", // ge, zhong, ci, zhe, guo
  "\u5f97", "\u5730", "\u53bb", "\u6765", "\u8bf7\u95ee", "\u544a\u8bc9", // de, di, qu, lai, qingwen, gaosu
  "\u77e5\u9053", // zhidao
]);

// Glued function-word pairs occasionally emitted by ICU zh-CN segmentation.
const ZH_GLUED_STOPS = new Map<string, [string, string]>([
  ["\u7684\u662f", ["\u7684", "\u662f"]], // de-shi
  ["\u4e0a\u7684", ["\u4e0a", "\u7684"]], // shang-de
  ["\u4e2d\u7684", ["\u4e2d", "\u7684"]], // zhong-de
  ["\u91cc\u7684", ["\u91cc", "\u7684"]], // li-de
  ["\u4e0b\u7684", ["\u4e0b", "\u7684"]], // xia-de
  ["\u524d\u7684", ["\u524d", "\u7684"]], // qian-de
  ["\u540e\u7684", ["\u540e", "\u7684"]], // hou-de
  ["\u4e5f\u662f", ["\u4e5f", "\u662f"]], // ye-shi
  ["\u5c31\u662f", ["\u5c31", "\u662f"]], // jiu-shi
  ["\u90fd\u662f", ["\u90fd", "\u662f"]], // dou-shi
]);

let cachedZhSegmenter: Intl.Segmenter | null | undefined;
function getZhSegmenter(): Intl.Segmenter | null {
  if (cachedZhSegmenter !== undefined) return cachedZhSegmenter;
  cachedZhSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh-CN", { granularity: "word" }) : null;
  return cachedZhSegmenter;
}

export interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}
export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
export interface SqliteModule {
  DatabaseSync: new (filename: string, options?: { readOnly?: boolean }) => SqliteDatabase;
}

let cachedSqliteModule: SqliteModule | null | undefined;
const require = createRequire(import.meta.url);

export function loadSqliteModule(): SqliteModule | null {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule;
  const origEmitWarning = process.emitWarning;
  const filteredEmitWarning: typeof process.emitWarning = function (this: NodeJS.Process, warning: string | Error, ...args: unknown[]) {
    const message = typeof warning === "string" ? warning : warning?.message ?? "";
    const firstArg = args[0];
    const kind = typeof warning === "string" ? (typeof firstArg === "string" ? firstArg : (firstArg as { type?: string } | undefined)?.type) : warning?.name;
    if (kind === "ExperimentalWarning" && /sqlite/i.test(message)) return;
    return Reflect.apply(origEmitWarning, this, [warning, ...args]);
  };
  process.emitWarning = filteredEmitWarning;
  try {
    const loaded = require("node:sqlite") as Partial<SqliteModule>;
    cachedSqliteModule = typeof loaded?.DatabaseSync === "function" ? (loaded as SqliteModule) : null;
    return cachedSqliteModule;
  } catch {
    cachedSqliteModule = null;
    return null;
  } finally {
    process.emitWarning = origEmitWarning;
  }
}

export function canWriteSqlitePath(dbPath: string): boolean {
  try { fs.accessSync(path.dirname(dbPath), fs.constants.W_OK | fs.constants.X_OK); } catch { return false; }
  if (!fs.existsSync(dbPath)) return true;
  try {
    if (!fs.lstatSync(dbPath).isFile()) return false;
    fs.accessSync(dbPath, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch { return false; }
}

export function openSqliteDb(sqlite: SqliteModule, dbPath: string, readOnly: boolean): SqliteDatabase {
  const db = readOnly ? new sqlite.DatabaseSync(dbPath, { readOnly: true }) : new sqlite.DatabaseSync(dbPath);
  if (readOnly) {
    db.exec("PRAGMA busy_timeout = 3000; PRAGMA query_only = ON;");
    return db;
  }
  try { fs.chmodSync(dbPath, 0o600); } catch { /* best-effort */ }
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;");
  return db;
}

export function atomicRebuildSqlite(sqlite: SqliteModule, dbPath: string, populate: (db: SqliteDatabase) => void): void {
  const tmpPath = path.join(path.dirname(dbPath), `${path.basename(dbPath)}.tmp.${process.pid}.${crypto.randomUUID()}`);
  let db: SqliteDatabase | undefined;
  try {
    fs.closeSync(fs.openSync(tmpPath, "wx", 0o600));
    db = new sqlite.DatabaseSync(tmpPath);
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;");
    populate(db);
    db.close();
    db = undefined;
    try { fs.chmodSync(tmpPath, 0o600); } catch { /* best-effort */ }
    for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${dbPath}${suffix}`, { force: true });
    fs.renameSync(tmpPath, dbPath);
  } catch (error) {
    try { db?.close(); } catch { /* ignore */ }
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${tmpPath}${suffix}`, { force: true });
    throw error;
  }
}

export function withTransaction<T>(db: SqliteDatabase, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  }
}

export function truncateHeadTailUtf8(
  text: string,
  maxBytes = MAX_INDEX_TOOL_RESULT_BYTES,
  headBytes = INDEX_TOOL_RESULT_HEAD_BYTES,
  tailBytes = INDEX_TOOL_RESULT_TAIL_BYTES,
): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  const safeHead = Math.min(headBytes, maxBytes);
  const safeTail = Math.max(0, Math.min(tailBytes, maxBytes - safeHead));
  const headEnd = trimIncompleteUtf8(buf, safeHead);
  let tailStart = Math.max(headEnd, buf.length - safeTail);
  while (tailStart < buf.length && (buf[tailStart]! & 0xc0) === 0x80) tailStart += 1;
  const omitted = tailStart - headEnd;
  if (omitted <= 0) return { text, truncated: false };
  return {
    text: `${buf.subarray(0, headEnd).toString("utf8")}\n... [${omitted} bytes truncated] ...\n${buf.subarray(tailStart).toString("utf8")}`,
    truncated: true,
  };
}

function hanBigrams(run: string): string[] {
  const chars = Array.from(run);
  if (chars.length <= 1) return chars;
  const grams: string[] = [];
  for (let i = 0; i < chars.length - 1; i += 1) grams.push(chars[i]! + chars[i + 1]!);
  return grams;
}

/** Index-side Han tokenization: overlapping 2-grams plus trailing character for 100% single-char prefix recall. */
export function segmentCjk(text: string): string {
  return text.replace(HAN_RUN_RE, (run) => {
    const chars = Array.from(run);
    if (chars.length === 1) return ` ${chars[0]!} `;
    const tokens = hanBigrams(run);
    tokens.push(chars[chars.length - 1]!);
    return ` ${tokens.join(" ")} `;
  });
}

export type QueryTier = "strict" | "and" | "relaxed";

export interface CompiledSearchQuery {
  ftsQuery: string;
  andFtsQuery?: string;
  andTerms?: string[];
  andBranches?: string[][];
  relaxedFtsQuery?: string;
  relaxedTerms?: string[];
  hasExplicitOr: boolean;
  terms: string[];
  branches: string[][];
}

function splitTopLevelOr(input: string): { parts: string[]; hadExplicitOr: boolean } {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let hadExplicitOr = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (depth === 0 && ch === "|") {
      parts.push(input.slice(start, i));
      start = i + 1;
      hadExplicitOr = true;
    } else if (depth === 0 && input.slice(i, i + 2) === "OR" && (i === 0 || /\s/.test(input[i - 1]!)) && i + 2 < input.length && /\s/.test(input[i + 2]!)) {
      parts.push(input.slice(start, i));
      start = i + 2;
      i += 1;
      hadExplicitOr = true;
    }
  }
  parts.push(input.slice(start));
  return { parts: parts.map((p) => p.trim()).filter(Boolean), hadExplicitOr };
}

function expandSingleLevelGroup(branch: string, limit: number): { expanded: string[]; hadGroup: boolean } {
  const match = /\(([^()]+)\)/.exec(branch);
  if (!match || !match[1]!.includes("|")) return { expanded: [branch], hadGroup: false };
  const alternatives = match[1]!.split("|").map((s) => s.trim()).filter(Boolean).slice(0, limit);
  if (!alternatives.length) return { expanded: [branch], hadGroup: false };
  const before = branch.slice(0, match.index);
  const after = branch.slice(match.index + match[0].length);
  return { expanded: alternatives.map((alt) => `${before} ${alt} ${after}`.trim()), hadGroup: true };
}

function hanToBigramFts(piece: string): string {
  const chars = Array.from(piece);
  if (chars.length === 1) return `"${chars[0]!}"*`;
  return `"${hanBigrams(piece).join(" ")}"`;
}

function segmentHanForQuery(piece: string): { andWords: string[]; orWords: string[]; hadLongSingleRun: boolean } {
  if (Array.from(piece).length <= 3) return { andWords: [piece], orWords: [piece], hadLongSingleRun: false };
  const segmenter = getZhSegmenter();
  if (!segmenter) return { andWords: [piece], orWords: hanBigrams(piece), hadLongSingleRun: false };

  const rawWords: string[] = [];
  for (const seg of segmenter.segment(piece)) {
    if (!seg.isWordLike || !HAN_FULL_RE.test(seg.segment)) continue;
    const split = ZH_GLUED_STOPS.get(seg.segment);
    if (split) rawWords.push(split[0], split[1]);
    else rawWords.push(seg.segment);
  }

  const andWords: string[] = [];
  const orWords: string[] = [];
  let singleRun: string[] = [];
  let hadLongSingleRun = false;
  const flushSingles = () => {
    if (singleRun.length === 2) {
      const merged = singleRun[0]! + singleRun[1]!;
      andWords.push(merged);
      orWords.push(merged);
    } else if (singleRun.length >= 3) {
      hadLongSingleRun = true;
      for (let i = 0; i < singleRun.length - 1; i += 1) orWords.push(singleRun[i]! + singleRun[i + 1]!);
    }
    singleRun = [];
  };
  for (const word of rawWords) {
    if (ZH_STOPWORDS.has(word)) {
      flushSingles();
      continue;
    }
    if (Array.from(word).length === 1) singleRun.push(word);
    else {
      flushSingles();
      andWords.push(word);
      orWords.push(word);
    }
  }
  flushSingles();
  if (!orWords.length) return { andWords: [piece], orWords: hanBigrams(piece), hadLongSingleRun: false };
  return { andWords, orWords, hadLongSingleRun };
}

interface BranchPiece {
  isHan: boolean;
  fts: string;
  plain: string;
  rawHan?: string;
}

function tokenizeBranch(rawBranch: string): { ftsTokens: string[]; plainTerms: string[]; pieces: BranchPiece[] } {
  const cleaned = rawBranch
    .replace(/\\b/g, " ")
    .replace(/\.\{\d+(?:,\d*)?\}/g, " ")
    .replace(/\.\*|\.\+|\.\?/g, " ")
    .replace(/[\^$]/g, " ")
    .replace(/[^\p{L}\p{N}_-]+/gu, " ");
  const ftsTokens: string[] = [];
  const plainTerms: string[] = [];
  const pieces: BranchPiece[] = [];
  for (const part of cleaned.split(/\s+/)) {
    const token = part.replace(/^[-]+|[-]+$/g, "");
    if (!token) continue;
    const chunks = token.match(/\p{Script=Han}+|[^\p{Script=Han}]+/gu) ?? [];
    for (const rawPiece of chunks) {
      const piece = rawPiece.replace(/^[-]+|[-]+$/g, "");
      if (!piece) continue;
      if (HAN_RUN_RE.test(piece)) {
        HAN_RUN_RE.lastIndex = 0;
        const fts = hanToBigramFts(piece);
        const plain = piece.toLowerCase();
        ftsTokens.push(fts);
        plainTerms.push(plain);
        pieces.push({ isHan: true, fts, plain, rawHan: piece });
      } else if (piece.includes("-")) {
        const sub = piece.split(/-+/).filter(Boolean).join(" ");
        if (sub) {
          const fts = `"${sub}"`;
          const plain = piece.toLowerCase();
          ftsTokens.push(fts);
          plainTerms.push(plain);
          pieces.push({ isHan: false, fts, plain });
        }
      } else {
        const fts = `"${piece}"`;
        const plain = piece.toLowerCase();
        ftsTokens.push(fts);
        plainTerms.push(plain);
        pieces.push({ isHan: false, fts, plain });
      }
    }
  }
  return { ftsTokens, plainTerms, pieces };
}

function dedupTokens(ftsList: string[], plainList: string[], limit = MAX_QUERY_TOKENS): { fts: string[]; plain: string[] } {
  const fts: string[] = [];
  const plain: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < ftsList.length && fts.length < limit; i += 1) {
    const p = plainList[i]!;
    if (seen.has(p)) continue;
    seen.add(p);
    fts.push(ftsList[i]!);
    plain.push(p);
  }
  return { fts, plain };
}

export function buildSearchQuery(rawQuery: string): CompiledSearchQuery | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;
  const { parts, hadExplicitOr } = splitTopLevelOr(trimmed);
  const rawBranches: string[] = [];
  let expandedGroup = false;
  for (const part of parts) {
    if (rawBranches.length >= MAX_OR_BRANCHES) break;
    const { expanded, hadGroup } = expandSingleLevelGroup(part, MAX_OR_BRANCHES - rawBranches.length);
    if (hadGroup) expandedGroup = true;
    for (const item of expanded) {
      if (rawBranches.length >= MAX_OR_BRANCHES) break;
      rawBranches.push(item);
    }
  }
  const ftsBranches: string[] = [];
  const branches: string[][] = [];
  const termSet = new Set<string>();
  let totalTokens = 0;
  let singleBranchPieces: BranchPiece[] | undefined;
  let singleBranchFtsTokens: string[] | undefined;
  let singleBranchPlainTerms: string[] | undefined;
  for (const rawBranch of rawBranches) {
    if (ftsBranches.length >= MAX_OR_BRANCHES || totalTokens >= MAX_QUERY_TOKENS) break;
    const { ftsTokens, plainTerms, pieces } = tokenizeBranch(rawBranch);
    if (!ftsTokens.length) continue;
    const remaining = MAX_QUERY_TOKENS - totalTokens;
    const boundedFts = ftsTokens.slice(0, remaining);
    const boundedPlain = plainTerms.slice(0, remaining);
    totalTokens += boundedFts.length;
    ftsBranches.push(boundedFts.join(" "));
    branches.push(boundedPlain);
    if (ftsBranches.length === 1) {
      singleBranchFtsTokens = boundedFts;
      singleBranchPlainTerms = boundedPlain;
      singleBranchPieces = pieces.slice(0, remaining);
    }
    for (const term of boundedPlain) termSet.add(term);
  }
  if (!ftsBranches.length) return null;
  const ftsQuery = ftsBranches.join(" OR ");
  const hasExplicitOr = hadExplicitOr || expandedGroup;
  let andFtsQuery: string | undefined;
  let andTerms: string[] | undefined;
  let andBranches: string[][] | undefined;
  let relaxedFtsQuery: string | undefined;
  let relaxedTerms: string[] | undefined;

  if (!hasExplicitOr && ftsBranches.length === 1 && singleBranchPieces && singleBranchFtsTokens && singleBranchPlainTerms) {
    const t2RawFts: string[] = [];
    const t2RawPlain: string[] = [];
    const t3ContentFts: string[] = [];
    const t3ContentPlain: string[] = [];
    let hasLongHan = false;
    let hasIncompleteHanRun = false;

    const isMultiToken = singleBranchPieces.length >= 2;
    for (const piece of singleBranchPieces) {
      if (piece.isHan && piece.rawHan) {
        const charLen = Array.from(piece.rawHan).length;
        if (isMultiToken && charLen <= 3 && (ZH_STOPWORDS.has(piece.rawHan) || ZH_GLUED_STOPS.has(piece.rawHan))) {
          continue;
        }
        const isLong = charLen >= 4;
        if (isLong) hasLongHan = true;
        const seg = segmentHanForQuery(piece.rawHan);
        // If ICU fragmented >=3 consecutive chars in this run (e.g. a domain noun or entity name),
        // omit Tier 2 so we never silently drop those chars and match on the remaining words alone.
        if (seg.hadLongSingleRun) hasIncompleteHanRun = true;
        for (const w of seg.andWords) {
          t2RawFts.push(hanToBigramFts(w));
          t2RawPlain.push(w.toLowerCase());
        }
        for (const w of seg.orWords) {
          t3ContentFts.push(hanToBigramFts(w));
          t3ContentPlain.push(w.toLowerCase());
        }
      } else {
        t2RawFts.push(piece.fts);
        t2RawPlain.push(piece.plain);
        if (!RELAX_STOPWORDS.has(piece.plain)) {
          t3ContentFts.push(piece.fts);
          t3ContentPlain.push(piece.plain);
        }
      }
    }

    if ((hasLongHan || t2RawFts.length < singleBranchFtsTokens.length) && !hasIncompleteHanRun && t2RawFts.length) {
      const dedupedT2 = dedupTokens(t2RawFts, t2RawPlain);
      const q2 = dedupedT2.fts.join(" ");
      if (q2 && q2 !== ftsQuery) {
        andFtsQuery = q2;
        andTerms = dedupedT2.plain;
        andBranches = [dedupedT2.plain];
      }
    }

    if (singleBranchFtsTokens.length >= 2 || hasLongHan) {
      const dedupedT3 = t3ContentFts.length
        ? dedupTokens(t3ContentFts, t3ContentPlain)
        : dedupTokens(singleBranchFtsTokens, singleBranchPlainTerms);
      const q3 = dedupedT3.fts.join(" OR ");
      if (q3 && q3 !== ftsQuery && q3 !== andFtsQuery) {
        relaxedFtsQuery = q3;
        relaxedTerms = dedupedT3.plain;
      }
    }
  }
  return {
    ftsQuery,
    ...(andFtsQuery ? { andFtsQuery, andTerms, andBranches } : {}),
    ...(relaxedFtsQuery ? { relaxedFtsQuery, relaxedTerms } : {}),
    hasExplicitOr,
    terms: [...termSet],
    branches,
  };
}

export function matchesCompiledQuery(text: string, query: CompiledSearchQuery, relaxedOrTier: boolean | QueryTier = false): boolean {
  const lower = text.toLowerCase();
  const tier: QueryTier = typeof relaxedOrTier === "string" ? relaxedOrTier : relaxedOrTier ? "relaxed" : "strict";
  if (tier === "relaxed") return (query.relaxedTerms ?? query.terms).some((term) => lower.includes(term));
  const activeBranches = tier === "and" ? (query.andBranches ?? query.branches) : query.branches;
  return activeBranches.some((branch) => branch.every((term) => lower.includes(term)));
}

export function buildSnippet(text: string, terms: string[], maxChars = DEFAULT_SNIPPET_MAX_CHARS): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  if (!flat) return "";
  const chars = Array.from(flat);
  if (chars.length <= maxChars) return flat;
  const lower = flat.toLowerCase();
  let matchUtf16 = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (matchUtf16 === -1 || idx < matchUtf16)) matchUtf16 = idx;
  }
  const matchChar = matchUtf16 > 0 ? Array.from(flat.slice(0, matchUtf16)).length : 0;
  const lead = matchUtf16 >= 0 ? Math.floor(maxChars / 3) : 0;
  let start = Math.max(0, matchChar - lead);
  if (start + maxChars > chars.length) start = Math.max(0, chars.length - maxChars);
  const end = Math.min(chars.length, start + maxChars);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < chars.length ? "..." : "";
  const budget = Math.max(1, maxChars - prefix.length - suffix.length);
  const sliceEnd = Math.min(chars.length, start + budget);
  return `${prefix}${chars.slice(start, sliceEnd).join("")}${sliceEnd < chars.length ? suffix : ""}`;
}

export function parseSinceMs(raw: string, nowMs = Date.now()): number {
  const trimmed = raw.trim();
  const rel = DURATION_RE.exec(trimmed);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = UNIT_MS[rel[2]!.toLowerCase()]!;
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error(`Invalid --since duration: ${raw}`);
    return nowMs - amount * unit;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid --since value "${raw}". Use e.g. 24h, 7d, 30d, or an ISO date.`);
  return parsed;
}

export function scoreEntry(baseScore: number, type: string, matchesCallerCwd: boolean, tsMs: number, nowMs: number): number {
  const roleWeight = ROLE_WEIGHT[type] ?? 1.0;
  const cwdFactor = matchesCallerCwd ? CWD_BOOST : 1.0;
  const ageDays = Math.max(0, (nowMs - tsMs) / DAY_MS);
  const recencyFactor = 1 + RECENCY_BOOST / (1 + ageDays / RECENCY_SCALE_DAYS);
  return baseScore * roleWeight * cwdFactor * recencyFactor;
}

export interface AggregatableCandidate { groupId: string; tsMs: number; score: number; }

export function aggregateRankedGroups<T extends AggregatableCandidate>(
  candidates: T[],
  limit: number,
): { total: number; winners: Array<{ best: T; matchCount: number; score: number }> } {
  const groups = new Map<string, { best: T; matchCount: number }>();
  for (const row of candidates) {
    const existing = groups.get(row.groupId);
    if (!existing) { groups.set(row.groupId, { best: row, matchCount: 1 }); continue; }
    existing.matchCount += 1;
    if (row.score > existing.best.score || (row.score === existing.best.score && row.tsMs > existing.best.tsMs)) {
      existing.best = row;
    }
  }
  const ranked = [...groups.values()]
    .map(({ best, matchCount }) => ({
      best,
      matchCount,
      score: best.score * (1 + MULTI_HIT_FACTOR * Math.log2(Math.min(matchCount, MULTI_HIT_CAP))),
    }))
    .sort((a, b) => b.score - a.score || b.best.tsMs - a.best.tsMs || a.best.groupId.localeCompare(b.best.groupId));
  return { total: ranked.length, winners: ranked.slice(0, limit) };
}
