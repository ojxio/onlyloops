// Apply to complete display text before clipping, chunking, or building wire JSON.
// Match opaque candidates once, then classify them to keep long log lines cheap.
const MASK = "[redacted]";
const assignment = /(\b(?:[a-z0-9_]+[_-])?(?:password|passwd|(?:app|client)?secret|(?:access|refresh|id|auth)?token|private[_-]?key|api[_-]?key|access[_-]?key|cookie|session)["']?[ \t]*[=:][ \t]*)(?:\[redacted\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;"'`&<>]+)/gi;

export function redact(text: string): string {
  return text
    .replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g, MASK)
    .replace(/(\b[a-z][\w+.-]*:\/\/)[^\s/@]+@/gi, `$1${MASK}@`)
    .replace(/((?:^|[ \t])(?:-u|--user)[ \t=]+)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s`]*:[^\s`]+)/gi, `$1${MASK}`)
    .replace(/(\b(?:set-cookie|cookie):[ \t]*)[^\r\n]+/gi, `$1${MASK}`)
    .replace(/(\b(?:authorization:[ \t]*(?:basic|bearer|token|apikey)|bearer)[ \t]+)[^\s,;'"`<>]+/gi, `$1${MASK}`)
    .replace(assignment, `$1${MASK}`)
    // Keep paths useful without exposing the account or its mount point.
    .replace(/(?:(?<=file:\/\/)|(?<![\w./-]))(?:(?:\/data\d+)?\/(?:home|Users)\/[\p{L}\p{N}._-]+|\/root(?=\/|[:),;\s'"`]|$))/gu, "~")
    // Mask email addresses (preserve SCP-style git remotes like git@github.com:org/repo.git).
    .replace(/(?<![\w.%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![\w-]|\.[A-Za-z0-9])(?!:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g, MASK)
    // Mask standalone Chinese mobile numbers without touching timestamps, URL paths, or IDs.
    .replace(/(?<![\dA-Za-z_/-])(?:\+?86[- ]?)?1[3-9]\d{9}(?![\dA-Za-z_-])/g, MASK)
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, MASK)
    .replace(/\b(?:(?:sk|pk|ak|gh[pousr]|xox[abp])[-_][\w-]{16,}|AIza[\w-]{30,})/g, MASK)
    .replace(/[A-Za-z0-9+_-]{40,}={0,2}/g, value =>
      /[A-Z]/.test(value) && /[a-z]/.test(value) && /\d/.test(value) ? MASK : value);
}
