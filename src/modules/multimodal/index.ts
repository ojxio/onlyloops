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
export const MAX_RAW_IMAGE_INPUT_BYTES = 50 * 1024 * 1024;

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
  if (!/^data:/i.test(url)) return undefined;
  const marker = ";base64,";
  const lower = url.toLowerCase();
  const idx = lower.indexOf(marker);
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

type ValidatedImageSource =
  | { kind: "passthrough"; part: Extract<MessageContentPart, { type: "input_image" }> }
  | { kind: "local"; localPath: string; mimeType: string; size: number };

function validateImageSource(source: string, options: LoadImageOptions = {}, defaultLocalMaxBytes = DEFAULT_MAX_IMAGE_BYTES): ValidatedImageSource {
  const trimmed = source.trim();
  if (!trimmed) throw new Error("Image source must be non-empty");
  const inlineMaxBytes = options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const localMaxBytes = options.maxBytes ?? defaultLocalMaxBytes;

  if (/^data:/i.test(trimmed)) {
    const parsed = parseDataUrl(trimmed);
    if (!parsed) throw new Error("Invalid base64 image data URL");
    return {
      kind: "passthrough",
      part: createBase64ImagePart(parsed.data, parsed.mediaType, { maxBytes: inlineMaxBytes, detail: options.detail }),
    };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return {
      kind: "passthrough",
      part: {
        type: "input_image",
        image_url: trimmed,
        ...(options.detail ? { detail: options.detail } : {}),
      },
    };
  }

  const localPath = /^file:\/\//i.test(trimmed)
    ? fileURLToPath(`file://${trimmed.slice(7)}`)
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
  if (stat.size > localMaxBytes) {
    throw new Error(`Image exceeds max size of ${localMaxBytes} bytes: ${localPath}`);
  }

  const head = Buffer.alloc(Math.min(16, stat.size));
  const fd = fs.openSync(localPath, "r");
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const mimeType = inferImageMimeType(localPath, head);
  if (!mimeType || !SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
    throw new Error(`Unsupported image file format: ${localPath}`);
  }
  return { kind: "local", localPath, mimeType, size: stat.size };
}

export function loadImageAsContentPart(
  source: string,
  options: LoadImageOptions = {},
): Extract<MessageContentPart, { type: "input_image" }> {
  const checked = validateImageSource(source, options);
  if (checked.kind === "passthrough") return checked.part;
  const buf = fs.readFileSync(checked.localPath);
  return {
    type: "input_image",
    image_url: `data:${checked.mimeType};base64,${buf.toString("base64")}`,
    ...(options.detail ? { detail: options.detail } : {}),
  };
}

export function loadImageAsFileReferencePart(
  source: string,
  options: LoadImageOptions = {},
): Extract<MessageContentPart, { type: "input_image" }> {
  const checked = validateImageSource(source, options, MAX_RAW_IMAGE_INPUT_BYTES);
  if (checked.kind === "passthrough") return checked.part;
  return {
    type: "input_image",
    image_url: pathToFileURL(checked.localPath).href,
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
  const textPart = texts.join("\n").trim();
  if (imageCount === 0) return textPart;
  const imgLabel = imageCount === 1 ? "[1 image]" : `[${imageCount} images]`;
  return textPart ? `${textPart} ${imgLabel}` : imgLabel;
}

export * from "./media.js";
export * from "./image-prep.js";
