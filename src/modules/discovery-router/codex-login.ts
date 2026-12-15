import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CODEX_URL = "https://chatgpt.com/backend-api/codex";

export function codexLoginPath(env = process.env, home = os.homedir()) {
  const dir = env.CODEX_HOME?.trim() || path.join(home, ".codex");
  return path.isAbsolute(dir) ? path.join(dir, "auth.json") : undefined;
}

// Only called after interactive consent or via a saved binding. Codex owns refresh.
export function readCodexLogin(file: string) {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 256 * 1024) return;
      const bytes = Buffer.alloc(stat.size);
      if (fs.readSync(fd, bytes) !== bytes.length) return;
      const data = JSON.parse(bytes.toString("utf8"));
      if (data.auth_mode && data.auth_mode !== "chatgpt") return;
      const access = data.tokens?.access_token;
      const accountId = data.tokens?.account_id;
      if (typeof access !== "string" || !/^[\x21-\x7e]+$/.test(access)) return;
      if (typeof accountId !== "string" || !/^[\w-]+$/.test(accountId)) return;
      const parts = access.split(".");
      if (parts.length === 3 && parts[1]) {
        const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
        if (typeof claims.exp === "number" && claims.exp * 1000 <= Date.now()) return;
      }
      return { access, accountId };
    } finally { fs.closeSync(fd); }
  } catch {
    // JSON diagnostics can contain snippets of the account file.
    return;
  }
}
