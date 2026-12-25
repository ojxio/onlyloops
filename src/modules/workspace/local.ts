import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalWorkspaceUri, computeBindingId, resolveSafeStagingPath } from "./registry.js";
import {
  WorkspaceError,
  type LocalWorkspaceBinding,
  type WorkspaceCapabilities,
  type WorkspaceDocSnapshot,
  type WorkspaceDoctorReport,
  type WorkspaceEntry,
  type WorkspaceInspectReport,
  type WorkspaceOpOptions,
  type WorkspaceProvider,
  type WorkspaceStatusItem,
  type WorkspaceSyncResult,
} from "./types.js";

function sha256(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

const LOCAL_CAPABILITIES: WorkspaceCapabilities = {
  files: true,
  docs: true,
  tables: false,
  blackboard: false,
  sync: false,
};

export class LocalWorkspaceProvider implements WorkspaceProvider {
  readonly kind = "local" as const;
  readonly binding: LocalWorkspaceBinding;
  readonly uri: string;
  readonly bindingId: string;
  readonly capabilities = LOCAL_CAPABILITIES;

  constructor(rootPath: string) {
    const resolved = path.resolve(rootPath);
    this.binding = { kind: "local", rootPath: resolved };
    this.uri = canonicalWorkspaceUri(this.binding);
    this.bindingId = computeBindingId(this.binding);
  }

  async inspect(): Promise<WorkspaceInspectReport> {
    return {
      kind: "local",
      uri: this.uri,
      bindingId: this.bindingId,
      capabilities: this.capabilities,
      scopeSummary: { rootPath: this.binding.rootPath },
    };
  }

  async doctor(): Promise<WorkspaceDoctorReport> {
    const exists = fs.existsSync(this.binding.rootPath);
    const isDir = exists && fs.statSync(this.binding.rootPath).isDirectory();
    return {
      ok: isDir,
      kind: "local",
      uri: this.uri,
      checks: [{ name: "root_directory", ok: isDir, detail: isDir ? "Accessible directory" : "Directory does not exist" }],
    };
  }

  async ls(relPath = "."): Promise<WorkspaceEntry[]> {
    const dir = resolveSafeStagingPath(this.binding.rootPath, relPath);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new WorkspaceError("NOT_FOUND", `Directory not found: ${relPath}`);
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    return entries.map((entry) => {
      const full = path.join(dir, entry.name);
      const rel = path.relative(this.binding.rootPath, full).split(path.sep).join("/");
      const stat = entry.isSymbolicLink() ? undefined : fs.statSync(full);
      return {
        name: entry.name,
        relPath: rel,
        kind: entry.isDirectory() ? "folder" : entry.isSymbolicLink() ? "shortcut" : "file",
        ...(stat?.isFile() ? { sizeBytes: stat.size } : {}),
        ...(stat ? { modifiedTime: stat.mtime.toISOString() } : {}),
      };
    });
  }

  async status(): Promise<WorkspaceStatusItem[]> {
    return [];
  }

  async pull(opts?: WorkspaceOpOptions): Promise<WorkspaceSyncResult> {
    return { dryRun: Boolean(opts?.dryRun), action: "pull", affected: [], skipped: [], conflicts: [] };
  }

  async push(opts?: WorkspaceOpOptions): Promise<WorkspaceSyncResult> {
    return { dryRun: Boolean(opts?.dryRun), action: "push", affected: [], skipped: [], conflicts: [] };
  }

  async docFetch(target: string): Promise<WorkspaceDocSnapshot> {
    const file = resolveSafeStagingPath(this.binding.rootPath, target);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new WorkspaceError("NOT_FOUND", `File not found: ${target}`);
    }
    const content = fs.readFileSync(file, "utf-8");
    return { token: target, kind: "file", content, contentSha256: sha256(content), hasServerPrecondition: true };
  }

  async docCreate(input: { title: string; content: string }, opts?: WorkspaceOpOptions): Promise<WorkspaceDocSnapshot> {
    const file = resolveSafeStagingPath(this.binding.rootPath, input.title);
    if (fs.existsSync(file)) throw new WorkspaceError("CONFLICT", `File already exists: ${input.title}`);
    if (!opts?.dryRun) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, input.content, "utf-8");
    }
    return { token: input.title, kind: "file", content: input.content, contentSha256: sha256(input.content), hasServerPrecondition: true };
  }

  async docUpdate(
    input: { target: string; content: string; expectedSha256?: string },
    opts?: WorkspaceOpOptions,
  ): Promise<WorkspaceDocSnapshot> {
    const file = resolveSafeStagingPath(this.binding.rootPath, input.target);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new WorkspaceError("NOT_FOUND", `File not found: ${input.target}`);
    }
    const currentHash = sha256(fs.readFileSync(file, "utf-8"));
    if (input.expectedSha256 && input.expectedSha256 !== currentHash) {
      throw new WorkspaceError("CONFLICT", `Local file changed since baseline: ${input.target}`, {
        expectedSha256: input.expectedSha256,
        actualSha256: currentHash,
      });
    }
    if (!opts?.dryRun) fs.writeFileSync(file, input.content, "utf-8");
    return { token: input.target, kind: "file", content: input.content, contentSha256: sha256(input.content), hasServerPrecondition: true };
  }

  async sheetGet(): Promise<never> {
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Local workspace does not provide Sheets");
  }
  async sheetSet(): Promise<never> {
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Local workspace does not provide Sheets");
  }
  async sheetSearch(): Promise<never> {
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Local workspace does not provide Sheets");
  }
  async boardTables(): Promise<never> {
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Local workspace does not provide Bitable boards");
  }
  async boardFields(): Promise<never> {
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Local workspace does not provide Bitable boards");
  }
  async boardList(): Promise<never> {
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Local workspace does not provide Bitable boards");
  }
  async boardSearch(): Promise<never> {
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Local workspace does not provide Bitable boards");
  }
  async boardCreate(): Promise<never> {
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Local workspace does not provide Bitable boards");
  }
  async boardUpdate(): Promise<never> {
    throw new WorkspaceError("CAPABILITY_UNAVAILABLE", "Local workspace does not provide Bitable boards");
  }
}
