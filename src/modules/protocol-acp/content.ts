import type { MessageContentPart, TranscriptContentPart, UserPromptInput } from "../../core/types.js";
import { createBase64ImagePart, loadImageAsFileReferencePart, parseDataUrl } from "../multimodal/index.js";

export function extractPromptInput(prompt: unknown, cwd: string): UserPromptInput {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) {
    throw new Error("prompt must be a string or content block array");
  }
  const parts: MessageContentPart[] = [];
  let hasImage = false;
  for (const part of prompt) {
    if (typeof part === "string") {
      if (part) parts.push({ type: "input_text", text: part });
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const block = part as Record<string, unknown>;
    if (block.type === "image") {
      if (typeof block.data === "string" && block.data.trim()) {
        const mimeType = typeof block.mimeType === "string" && block.mimeType.trim() ? block.mimeType : "image/png";
        parts.push(createBase64ImagePart(block.data, mimeType));
        hasImage = true;
      } else if (typeof block.uri === "string" && block.uri.trim()) {
        parts.push(loadImageAsFileReferencePart(block.uri, { cwd }));
        hasImage = true;
      }
      continue;
    }
    if (block.type === "resource_link") {
      // Keep references in prompt order without resolving URIs or forwarding client metadata.
      if (typeof block.name !== "string" || !block.name.trim() || typeof block.uri !== "string" || !block.uri.trim()) {
        throw new Error("resource_link requires a non-empty name and URI");
      }
      const link = {
        type: "resource_link",
        name: block.name,
        uri: block.uri,
        title: typeof block.title === "string" ? block.title : undefined,
        description: typeof block.description === "string" ? block.description : undefined,
        mimeType: typeof block.mimeType === "string" ? block.mimeType : undefined,
        size: typeof block.size === "number" ? block.size : undefined,
      };
      parts.push({ type: "input_text", text: JSON.stringify(link) });
      continue;
    }
    if (block.type === "resource" && block.resource && typeof block.resource === "object") {
      const res = block.resource as Record<string, unknown>;
      if (typeof res.text === "string" && res.text) {
        parts.push({ type: "input_text", text: res.text });
      } else if (typeof res.blob === "string" && res.blob.trim() && typeof res.mimeType === "string" && res.mimeType.toLowerCase().startsWith("image/")) {
        parts.push(createBase64ImagePart(res.blob, res.mimeType));
        hasImage = true;
      }
      continue;
    }
    if (typeof block.text === "string" && block.text) {
      parts.push({ type: "input_text", text: block.text });
    }
  }
  if (!hasImage) {
    return parts.map((p) => (p.type === "input_image" ? "" : p.text)).filter(Boolean).join("\n");
  }
  return parts;
}

export function toAcpContentBlocks(
  content: string | TranscriptContentPart[],
): Array<Record<string, unknown>> {
  if (typeof content === "string") return [{ type: "text", text: content }];
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content) {
    const imageUrl = typeof part.image_url === "string"
      ? part.image_url
      : part.image_url && typeof part.image_url === "object"
        ? part.image_url.url
        : undefined;
    if (imageUrl) {
      const parsed = parseDataUrl(imageUrl);
      if (parsed) blocks.push({ type: "image", data: parsed.data, mimeType: parsed.mediaType });
      else blocks.push({ type: "image", uri: imageUrl });
    } else if (typeof part.text === "string") {
      blocks.push({ type: "text", text: part.text });
    }
  }
  return blocks;
}
