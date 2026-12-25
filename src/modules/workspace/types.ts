export type WorkspaceKind = "local" | "feishu-drive";

export interface LocalWorkspaceBinding {
  kind: "local";
  rootPath: string;
}

export interface FeishuDriveWorkspaceBinding {
  kind: "feishu-drive";
  /** Canonical root folder token; all Drive file/doc ops must resolve under this folder. */
  folderToken: string;
  /** Explicit allowlist of spreadsheet tokens reachable through `ws sheet`. */
  sheetTokens?: string[];
  /** Explicit allowlist of base (bitable) tokens reachable through `ws board`. */
  baseTokens?: string[];
  /** Pinned lark-cli profile name. Identity changes invalidate cached metadata. */
  profile: string;
  /** Default and v1 workspace identity is always "bot"; human identity requires a sendAsMe-style gate. */
  identity: "bot";
  /** Explicit opt-ins; default false. */
  allowDelete?: boolean;
  allowExternalLinks?: boolean;
}

export type WorkspaceBinding = LocalWorkspaceBinding | FeishuDriveWorkspaceBinding;

export interface WorkspaceCapabilities {
  files: boolean;
  docs: boolean;
  tables: boolean;
  blackboard: boolean;
  sync: boolean;
}

export type WorkspaceErrorCode =
  | "INVALID_REQUEST"
  | "NOT_FOUND"
  | "OUT_OF_SCOPE"
  | "CONFLICT"
  | "DUPLICATE_NAME"
  | "PERMISSION_DENIED"
  | "CAPABILITY_UNAVAILABLE"
  | "RATE_LIMITED"
  | "REMOTE_ERROR";

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: WorkspaceErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
    this.details = details;
  }
}

export type WorkspaceEntryKind = "file" | "folder" | "docx" | "markdown" | "sheet" | "base" | "shortcut" | "other";

export interface WorkspaceEntry {
  name: string;
  relPath: string;
  kind: WorkspaceEntryKind;
  token?: string;
  sizeBytes?: number;
  modifiedTime?: string;
}

export type WorkspaceStatusState =
  | "clean"
  | "local-only"
  | "remote-only"
  | "local-modified"
  | "remote-modified"
  | "conflict"
  | "duplicate";

export interface WorkspaceStatusItem {
  relPath: string;
  state: WorkspaceStatusState;
  token?: string;
  localSha256?: string;
  remoteSha256?: string;
  remoteModifiedTime?: string;
  detail?: string;
}

export interface WorkspaceInspectReport {
  kind: WorkspaceKind;
  uri: string;
  bindingId: string;
  profile?: string;
  identity?: "bot";
  capabilities: WorkspaceCapabilities;
  scopeSummary: Record<string, unknown>;
}

export interface WorkspaceDoctorReport {
  ok: boolean;
  kind: WorkspaceKind;
  uri: string;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
}

export interface WorkspaceSyncResult {
  dryRun: boolean;
  action: "pull" | "push";
  affected: string[];
  skipped: string[];
  conflicts: WorkspaceStatusItem[];
}

export interface WorkspaceDocSnapshot {
  token: string;
  kind: "docx" | "markdown" | "file";
  title?: string;
  content: string;
  revisionId?: number;
  contentSha256: string;
  hasServerPrecondition: boolean;
}

export interface WorkspaceSheetRange {
  token: string;
  sheet: string;
  range: string;
  values: unknown[][];
}

export interface WorkspaceBoardTable {
  id: string;
  name: string;
}

export interface WorkspaceBoardField {
  id: string;
  name: string;
  type: string;
}

export interface WorkspaceBoardRecord {
  recordId: string;
  fields: Record<string, unknown>;
  modifiedTime?: string;
}

export interface WorkspaceManifestFileEntry {
  relPath: string;
  fileToken: string;
  lastSyncedSha256: string;
  remoteModifiedTime?: string;
  remoteVersion?: string;
}

export interface WorkspaceManifest {
  version: 1;
  bindingId: string;
  profileIdentityDigest?: string;
  updatedAt: string;
  files: Record<string, WorkspaceManifestFileEntry>;
  ancestry: Record<string, { allowed: boolean; checkedAt: string }>;
}

export interface WorkspaceJournalEntry {
  id: string;
  ts: string;
  op: string;
  target: string;
  status: "pending" | "committed" | "failed";
  detail?: string;
}

export interface WorkspacePaths {
  rootDir: string;
  stagingDir: string;
  metaDir: string;
  manifestPath: string;
  journalPath: string;
}

export interface WorkspaceOpOptions {
  signal?: AbortSignal;
  dryRun?: boolean;
}

export interface WorkspaceProvider {
  readonly kind: WorkspaceKind;
  readonly binding: WorkspaceBinding;
  readonly uri: string;
  readonly bindingId: string;
  readonly capabilities: WorkspaceCapabilities;
  inspect(opts?: WorkspaceOpOptions): Promise<WorkspaceInspectReport>;
  doctor(opts?: WorkspaceOpOptions): Promise<WorkspaceDoctorReport>;
  ls(relPath?: string, opts?: WorkspaceOpOptions): Promise<WorkspaceEntry[]>;
  status(opts?: WorkspaceOpOptions & { quick?: boolean }): Promise<WorkspaceStatusItem[]>;
  pull(opts?: WorkspaceOpOptions & { relPath?: string }): Promise<WorkspaceSyncResult>;
  push(opts?: WorkspaceOpOptions & { relPath?: string }): Promise<WorkspaceSyncResult>;
  docFetch(target: string, opts?: WorkspaceOpOptions): Promise<WorkspaceDocSnapshot>;
  docCreate(input: { title: string; content: string; kind?: "docx" | "markdown" | "file" }, opts?: WorkspaceOpOptions): Promise<WorkspaceDocSnapshot>;
  docUpdate(input: { target: string; content: string; expectedRevisionId?: number; expectedSha256?: string }, opts?: WorkspaceOpOptions): Promise<WorkspaceDocSnapshot>;
  sheetGet(input: { token: string; sheet: string; range: string }, opts?: WorkspaceOpOptions): Promise<WorkspaceSheetRange>;
  sheetSet(input: { token: string; sheet: string; range: string; values: unknown[][]; allowOverwrite?: boolean }, opts?: WorkspaceOpOptions): Promise<{ dryRun: boolean; updatedRange: string }>;
  sheetSearch(input: { token: string; query: string }, opts?: WorkspaceOpOptions): Promise<Array<{ sheet: string; cell: string; value: unknown }>>;
  boardTables(token: string, opts?: WorkspaceOpOptions): Promise<WorkspaceBoardTable[]>;
  boardFields(input: { token: string; table: string }, opts?: WorkspaceOpOptions): Promise<WorkspaceBoardField[]>;
  boardList(input: { token: string; table: string; limit?: number }, opts?: WorkspaceOpOptions): Promise<WorkspaceBoardRecord[]>;
  boardSearch(input: { token: string; table: string; filterJson: string; limit?: number }, opts?: WorkspaceOpOptions): Promise<WorkspaceBoardRecord[]>;
  boardCreate(input: { token: string; table: string; fields: Record<string, unknown> }, opts?: WorkspaceOpOptions): Promise<{ dryRun: boolean; record?: WorkspaceBoardRecord }>;
  boardUpdate(input: { token: string; table: string; recordId: string; fields: Record<string, unknown>; expectedModifiedTime?: string }, opts?: WorkspaceOpOptions): Promise<{ dryRun: boolean; record?: WorkspaceBoardRecord }>;
  deleteEntry?(target: string, opts?: WorkspaceOpOptions & { approved?: boolean }): Promise<{ dryRun: boolean; deleted: string }>;
}
