import type { AcpModelInfo } from "./index.js";

export function normalizeModelList(raw: Array<string | AcpModelInfo>): AcpModelInfo[] {
  const seen = new Set<string>();
  const out: AcpModelInfo[] = [];
  for (const entry of raw) {
    const info = typeof entry === "string" ? { modelId: entry, name: entry } : entry;
    if (!info || typeof info.modelId !== "string") continue;
    const id = info.modelId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ modelId: id, name: info.name?.trim() || id, ...(info.description ? { description: info.description } : {}) });
  }
  return out;
}
