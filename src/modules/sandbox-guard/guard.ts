import type { SandboxMode } from "./sandbox.js";

export interface ShellEnvPolicy {
  inherit: "all" | "core" | "none";
  excludeDefaultSecrets?: boolean;
  exclude?: string[];
  includeOnly?: string[];
  set?: Record<string, string>;
}

export interface GuardDecision {
  allow: boolean;
  reason?: string;
  riskLevel: "low" | "medium" | "high";
  matchedRule?: string;
}

export type CommandGuardian = (
  command: string,
  context: { cwd: string; turn: number; sessionId?: string; signal?: AbortSignal; sandboxMode: SandboxMode },
) => Promise<GuardDecision> | GuardDecision;

const CORE_ENV_KEYS = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ", "PWD",
]);

const DEFAULT_SECRET_KEY_RE = /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE)(?:$|_)/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._-]{20,}\b/gi,
];

const HIGH_RISK_RULES: Array<{ name: string; pattern: RegExp; reason: string }> = [
  {
    name: "destructive-root-rm",
    pattern: /\brm\s+-[^\n]*r[^\n]*f[^\n]*\s+(?:\/|~|\$HOME)(?:\s|$|\/?\*)/i,
    reason: "Destructive recursive delete targeting root or home directory.",
  },
  {
    name: "fork-bomb",
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "Shell fork bomb pattern detected.",
  },
  {
    name: "credential-store-exfil",
    pattern: /\b(?:cat|head|tail|less|more|grep|python|node|curl|wget)\b[^\n]*(?:~\/|\$HOME\/|\/home\/[^/\s]+\/)\.(?:ssh\/id_|codex\/auth\.json|freehand\/auth\.json|pi\/agent\/auth\.json|aws\/credentials|claude\/\.credentials)/i,
    reason: "Direct access to local credential/private key stores is blocked by guard policy.",
  },
  {
    name: "pipe-remote-to-shell",
    pattern: /\b(?:curl|wget)\b[^\n|]+\|\s*(?:ba)?sh\b/i,
    reason: "Piping remote network script directly into a shell is blocked by guard policy.",
  },
];

export function filterShellEnv(
  baseEnv: NodeJS.ProcessEnv,
  policy: ShellEnvPolicy = { inherit: "all", excludeDefaultSecrets: true },
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const excludePatterns = (policy.exclude ?? []).map((p) => globToRegex(p));
  const includePatterns = (policy.includeOnly ?? []).map((p) => globToRegex(p));

  if (policy.inherit !== "none") {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v === undefined) continue;
      if (policy.inherit === "core" && !CORE_ENV_KEYS.has(k)) continue;
      if (includePatterns.length > 0 && !includePatterns.some((re) => re.test(k))) continue;
      if (policy.excludeDefaultSecrets !== false && DEFAULT_SECRET_KEY_RE.test(k)) continue;
      if (excludePatterns.some((re) => re.test(k))) continue;
      out[k] = v;
    }
  }

  for (const [k, v] of Object.entries(policy.set ?? {})) {
    out[k] = v;
  }
  return out;
}

export function maskSecrets(
  text: string,
  knownSecrets: string[] = [],
): { masked: string; count: number } {
  let masked = text;
  let count = 0;

  for (const secret of knownSecrets) {
    if (!secret || secret.length < 8) continue;
    if (masked.includes(secret)) {
      const parts = masked.split(secret);
      count += parts.length - 1;
      masked = parts.join("[REDACTED:secret]");
    }
  }

  for (const re of SECRET_VALUE_PATTERNS) {
    masked = masked.replace(re, (match, prefix?: string) => {
      count += 1;
      return typeof prefix === "string" && /^Bearer\s+/i.test(prefix)
        ? `${prefix}[REDACTED:token]`
        : "[REDACTED:secret]";
    });
  }

  return { masked, count };
}

export function evaluateStaticGuard(command: string): GuardDecision {
  for (const rule of HIGH_RISK_RULES) {
    if (rule.pattern.test(command)) {
      return {
        allow: false,
        reason: rule.reason,
        riskLevel: "high",
        matchedRule: rule.name,
      };
    }
  }
  return { allow: true, riskLevel: "low" };
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}
