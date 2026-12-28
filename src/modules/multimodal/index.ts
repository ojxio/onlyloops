import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { MessageContentPart, UserPromptInput } from "../../core/types.js";

export const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export interface LoadImageOptions {
  /** Base directory for resolving relative local file paths (defaults to `process.cwd()`). */
  cwd?: string;
  /** Maximum allowed image payload size in bytes (default: 20 MiB). */
  maxBytes?: number;
  /** Optional OpenAI-style image detail hint. */
  detail?: "auto" | "low" | "high";
}

export function inferImageMimeType(filePath?: string, buffer?: Buffer): string | undefined {
  if (buffer && buffer.length >= 12) {
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return "image/png";
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return "image/jpeg";
    }
    const sig6 = buffer.subarray(0, 6).toString("ascii");
    if (sig6 === "GIF87a" || sig6 === "GIF89a") {
      return "image/gif";
    }
    if (
      buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      return "image/webp";
    }
  }
  if (filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".png") return "image/png";
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
    if (ext === ".gif") return "image/gif";
    if (ext === ".webp") return "image/webp";
  }
  return undefined;
}

export function parseDataUrl(url: string): { mediaType: string; data: string } | undefined {
  if (!url.startsWith("data:")) return undefined;
  const marker = ";base64,";
  const idx = url.indexOf(marker);
  if (idx === -1) return undefined;
  const mediaType = url.slice(5, idx).trim().toLowerCase();
  const data = url.slice(idx + marker.length).trim();
  if (!mediaType || !data) return undefined;
  return { mediaType, data };
}

export function createBase64ImagePart(
  data: string,
  mimeType: string,
  options: Pick<LoadImageOptions, "maxBytes" | "detail"> = {},
): Extract<MessageContentPart, { type: "input_image" }> {
  const normalizedMime = mimeType.trim().toLowerCase();
  if (!SUPPORTED_IMAGE_MIME_TYPES.has(normalizedMime)) {
    throw new Error(`Unsupported image MIME type: ${mimeType}`);
  }
  const cleaned = data.replace(/\s+/g, "");
  if (!cleaned) throw new Error("Image base64 payload is empty");
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const approxBytes = Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding);
  if (approxBytes > maxBytes) {
    throw new Error(`Image exceeds max size of ${maxBytes} bytes`);
  }
  return {
    type: "input_image",
    image_url: `data:${normalizedMime};base64,${cleaned}`,
    ...(options.detail ? { detail: options.detail } : {}),
  };
}

export function loadImageAsContentPart(
  source: string,
  options: LoadImageOptions = {},
): Extract<MessageContentPart, { type: "input_image" }> {
  const trimmed = source.trim();
  if (!trimmed) throw new Error("Image source must be non-empty");
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;

  if (trimmed.startsWith("data:")) {
    const parsed = parseDataUrl(trimmed);
    if (!parsed) throw new Error("Invalid base64 image data URL");
    return createBase64ImagePart(parsed.data, parsed.mediaType, { maxBytes, detail: options.detail });
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return {
      type: "input_image",
      image_url: trimmed,
      ...(options.detail ? { detail: options.detail } : {}),
    };
  }

  const localPath = trimmed.startsWith("file://")
    ? fileURLToPath(trimmed)
    : path.resolve(options.cwd ?? process.cwd(), trimmed);
  if (!fs.existsSync(localPath)) {
    throw new Error(`Image file not found: ${localPath}`);
  }
  const stat = fs.statSync(localPath);
  if (!stat.isFile()) {
    throw new Error(`Image path is not a regular file: ${localPath}`);
  }
  if (stat.size === 0) {
    throw new Error(`Image file is empty: ${localPath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(`Image file exceeds max size of ${maxBytes} bytes: ${localPath}`);
  }
  const buf = fs.readFileSync(localPath);
  const mimeType = inferImageMimeType(localPath, buf);
  if (!mimeType || !SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
    throw new Error(`Unsupported or unrecognized image format: ${localPath}`);
  }
  return {
    type: "input_image",
    image_url: `data:${mimeType};base64,${buf.toString("base64")}`,
    ...(options.detail ? { detail: options.detail } : {}),
  };
}

export function loadImageAsFileReferencePart(
  source: string,
  options: LoadImageOptions = {},
): Extract<MessageContentPart, { type: "input_image" }> {
  const trimmed = source.trim();
  if (!trimmed) throw new Error("Image source must be non-empty");
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;

  if (trimmed.startsWith("data:")) {
    const parsed = parseDataUrl(trimmed);
    if (!parsed) throw new Error("Invalid base64 image data URL");
    return createBase64ImagePart(parsed.data, parsed.mediaType, { maxBytes, detail: options.detail });
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return {
      type: "input_image",
      image_url: trimmed,
      ...(options.detail ? { detail: options.detail } : {}),
    };
  }

  const localPath = trimmed.startsWith("file://")
    ? fileURLToPath(trimmed)
    : path.resolve(options.cwd ?? process.cwd(), trimmed);
  if (!fs.existsSync(localPath)) {
    throw new Error(`Image file not found: ${localPath}`);
  }
  const stat = fs.statSync(localPath);
  if (!stat.isFile()) {
    throw new Error(`Image path is not a regular file: ${localPath}`);
  }
  if (stat.size === 0) {
    throw new Error(`Image file is empty: ${localPath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(`Image exceeds max size of ${maxBytes} bytes: ${localPath}`);
  }
  const head = Buffer.alloc(16);
  const fd = fs.openSync(localPath, "r");
  try {
    fs.readSync(fd, head, 0, 16, 0);
  } finally {
    fs.closeSync(fd);
  }
  const mimeType = inferImageMimeType(localPath, head);
  if (!mimeType || !SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
    throw new Error(`Unsupported image file format: ${localPath}`);
  }
  return {
    type: "input_image",
    image_url: pathToFileURL(localPath).href,
    ...(options.detail ? { detail: options.detail } : {}),
  };
}

export function buildUserPromptInput(
  text: string | undefined,
  images?: string[],
  options: LoadImageOptions = {},
): UserPromptInput {
  const trimmed = text?.trim() ?? "";
  if (!images || images.length === 0) return trimmed;
  const parts: MessageContentPart[] = [];
  if (trimmed) parts.push({ type: "input_text", text: trimmed });
  for (const img of images) {
    parts.push(loadImageAsFileReferencePart(img, options));
  }
  return parts;
}

export function summarizeUserPrompt(input: UserPromptInput): string {
  if (typeof input === "string") return input;
  const texts: string[] = [];
  let imageCount = 0;
  for (const part of input) {
    if ((part.type === "input_text" || part.type === "text") && part.text) {
      texts.push(part.text);
    } else if (part.type === "input_image") {
      imageCount += 1;
    }
  }
  const body = texts.join("\n").trim();
  if (body && imageCount > 0) return `${body} [${imageCount} image${imageCount > 1 ? "s" : ""}]`;
  if (body) return body;
  return imageCount > 0 ? `[${imageCount} image${imageCount > 1 ? "s" : ""}]` : "";
}

export * from "./media.js";
