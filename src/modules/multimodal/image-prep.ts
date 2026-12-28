import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageDetail, ImageUrlValue, TranscriptItem } from "../../core/types.js";
import {
  DEFAULT_MAX_IMAGE_BYTES,
  inferImageMimeType,
  loadImageAsContentPart,
  parseDataUrl,
  SUPPORTED_IMAGE_MIME_TYPES,
} from "./index.js";

/**
 * Alignment with Claude Code (1568px optimal long edge, < 5 MiB limit) and
 * OpenAI Codex (<= 2048px, <= 2500 32px patches ~= 2.56 MP, 64 MiB LRU cache).
 */
export const DEFAULT_IMAGE_MAX_DIMENSION = 1568;
export const DEFAULT_IMAGE_MAX_PIXELS = DEFAULT_IMAGE_MAX_DIMENSION * DEFAULT_IMAGE_MAX_DIMENSION;
export const DEFAULT_IMAGE_TARGET_BYTES = Math.round(1.5 * 1024 * 1024);
export const LOW_DETAIL_MAX_DIMENSION = 1024;
export const LOW_DETAIL_MAX_PIXELS = LOW_DETAIL_MAX_DIMENSION * LOW_DETAIL_MAX_DIMENSION;
export const LOW_DETAIL_TARGET_BYTES = 512 * 1024;
export const MAX_PREPARED_IMAGE_CACHE_BYTES = 64 * 1024 * 1024;
export const MAX_RAW_IMAGE_INPUT_BYTES = 50 * 1024 * 1024;
const DATA_URL_COMPRESS_THRESHOLD_CHARS = 512 * 1024;

export interface ImagePrepLimits {
  maxDimension: number;
  maxPixels: number;
  targetMaxBytes: number;
}

export interface PreparedImageResult {
  dataUrl: string;
  mimeType: string;
  originalBytes: number;
  preparedBytes: number;
  originalWidth?: number;
  originalHeight?: number;
  preparedWidth?: number;
  preparedHeight?: number;
  resized: boolean;
  reencoded: boolean;
}

interface CacheEntry {
  dataUrl: string;
  byteCost: number;
}

type SharpFactory = (input: Buffer, options?: { pages?: number; failOn?: string }) => {
  metadata(): Promise<{ width?: number; height?: number; format?: string; hasAlpha?: boolean; orientation?: number; pages?: number }>;
  rotate(): ReturnType<SharpFactory>;
  resize(opts: { width?: number; height?: number; fit?: "inside"; withoutEnlargement?: boolean }): ReturnType<SharpFactory>;
  jpeg(opts: { quality: number; mozjpeg?: boolean }): ReturnType<SharpFactory>;
  png(opts: { compressionLevel?: number; palette?: boolean }): ReturnType<SharpFactory>;
  webp(opts: { quality: number }): ReturnType<SharpFactory>;
  toBuffer(opts: { resolveWithObject: true }): Promise<{ data: Buffer; info: { width: number; height: number; size: number } }>;
};

let sharpLoaderPromise: Promise<SharpFactory | null> | undefined;

async function loadSharp(): Promise<SharpFactory | null> {
  if (!sharpLoaderPromise) {
    sharpLoaderPromise = import("sharp")
      .then((mod) => ((mod as { default?: SharpFactory }).default ?? (mod as unknown as SharpFactory)))
      .catch(() => null);
  }
  return sharpLoaderPromise;
}

const preparedCache = new Map<string, CacheEntry>();
let preparedCacheBytes = 0;

export function clearPreparedImageCache(): void {
  preparedCache.clear();
  preparedCacheBytes = 0;
}

export function getPreparedImageCacheStats(): { entries: number; bytes: number } {
  return { entries: preparedCache.size, bytes: preparedCacheBytes };
}

function cacheGet(key: string): string | undefined {
  const entry = preparedCache.get(key);
  if (!entry) return undefined;
  // Refresh LRU recency
  preparedCache.delete(key);
  preparedCache.set(key, entry);
  return entry.dataUrl;
}

function cacheSet(key: string, dataUrl: string): void {
  const byteCost = Buffer.byteLength(dataUrl, "utf-8");
  if (byteCost > MAX_PREPARED_IMAGE_CACHE_BYTES) return;
  const existing = preparedCache.get(key);
  if (existing) {
    preparedCacheBytes -= existing.byteCost;
    preparedCache.delete(key);
  }
  while (preparedCacheBytes + byteCost > MAX_PREPARED_IMAGE_CACHE_BYTES && preparedCache.size > 0) {
    const oldestKey = preparedCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = preparedCache.get(oldestKey)!;
    preparedCacheBytes -= oldest.byteCost;
    preparedCache.delete(oldestKey);
  }
  preparedCache.set(key, { dataUrl, byteCost });
  preparedCacheBytes += byteCost;
}

export function limitsForDetail(detail?: ImageDetail): ImagePrepLimits {
  if (detail === "low") {
    return {
      maxDimension: LOW_DETAIL_MAX_DIMENSION,
      maxPixels: LOW_DETAIL_MAX_PIXELS,
      targetMaxBytes: LOW_DETAIL_TARGET_BYTES,
    };
  }
  return {
    maxDimension: DEFAULT_IMAGE_MAX_DIMENSION,
    maxPixels: DEFAULT_IMAGE_MAX_PIXELS,
    targetMaxBytes: DEFAULT_IMAGE_TARGET_BYTES,
  };
}

export function computeTargetDimensions(
  width: number,
  height: number,
  limits: Pick<ImagePrepLimits, "maxDimension" | "maxPixels">,
): { width: number; height: number; resized: boolean } {
  if (width <= 0 || height <= 0) return { width, height, resized: false };
  let w = width;
  let h = height;
  const longEdge = Math.max(w, h);
  if (longEdge > limits.maxDimension) {
    const scale = limits.maxDimension / longEdge;
    w = Math.max(1, Math.round(w * scale));
    h = Math.max(1, Math.round(h * scale));
  }
  if (w * h > limits.maxPixels) {
    const scale = Math.sqrt(limits.maxPixels / (w * h));
    w = Math.max(1, Math.floor(w * scale));
    h = Math.max(1, Math.floor(h * scale));
  }
  return { width: w, height: h, resized: w !== width || h !== height };
}

function fileCacheKey(localPath: string, stat: fs.Stats, detail?: ImageDetail): string {
  return `file:${localPath}|${stat.mtimeMs}|${stat.size}|${detail ?? "default"}`;
}

function dataUrlCacheKey(url: string, detail?: ImageDetail): string {
  const hash = crypto.createHash("sha256").update(url).digest("hex").slice(0, 16);
  return `data:${hash}|${url.length}|${detail ?? "default"}`;
}

export async function prepareImageBufferForPrompt(
  inputBuffer: Buffer,
  sourceMime: string,
  options: { detail?: ImageDetail; limits?: Partial<ImagePrepLimits> } = {},
): Promise<PreparedImageResult> {
  const base = limitsForDetail(options.detail);
  const limits: ImagePrepLimits = {
    maxDimension: options.limits?.maxDimension ?? base.maxDimension,
    maxPixels: options.limits?.maxPixels ?? base.maxPixels,
    targetMaxBytes: options.limits?.targetMaxBytes ?? base.targetMaxBytes,
  };
  const originalBytes = inputBuffer.length;
  const passthrough = (w?: number, h?: number): PreparedImageResult => ({
    dataUrl: `data:${sourceMime};base64,${inputBuffer.toString("base64")}`,
    mimeType: sourceMime,
    originalBytes,
    preparedBytes: originalBytes,
    originalWidth: w,
    originalHeight: h,
    preparedWidth: w,
    preparedHeight: h,
    resized: false,
    reencoded: false,
  });

  const sharpFn = await loadSharp();
  if (!sharpFn) return passthrough();

  let meta: { width?: number; height?: number; format?: string; hasAlpha?: boolean; orientation?: number; pages?: number };
  try {
    meta = await sharpFn(inputBuffer, { failOn: "none" }).metadata();
  } catch {
    return passthrough();
  }

  const rawW = meta.width ?? 0;
  const rawH = meta.height ?? 0;
  // Orientation 5..8 swap width and height after EXIF rotation.
  const swapsAxes = typeof meta.orientation === "number" && meta.orientation >= 5 && meta.orientation <= 8;
  const origW = swapsAxes ? rawH : rawW;
  const origH = swapsAxes ? rawW : rawH;
  const needsRotate = typeof meta.orientation === "number" && meta.orientation > 1;
  const target = computeTargetDimensions(origW, origH, limits);
  const isAnimated = (meta.pages ?? 1) > 1;

  // Fast path: already fits dimensions, pixel budget, and byte budget with no EXIF rotation.
  if (!target.resized && !needsRotate && originalBytes <= limits.targetMaxBytes && SUPPORTED_IMAGE_MIME_TYPES.has(sourceMime)) {
    return passthrough(origW || undefined, origH || undefined);
  }

  // Try encoding with quality stepping (and progressive downscale if still over byte budget).
  let curW = target.width || origW;
  let curH = target.height || origH;
  const hasAlpha = Boolean(meta.hasAlpha) && sourceMime !== "image/jpeg";
  let bestBuf: Buffer | undefined;
  let bestMime = "image/jpeg";
  let bestW = curW;
  let bestH = curH;

  for (let pass = 0; pass < 3; pass++) {
    const buildBase = () => {
      let pipeline = sharpFn(inputBuffer, { pages: isAnimated ? 1 : undefined, failOn: "none" }).rotate();
      if (curW > 0 && curH > 0 && (curW !== origW || curH !== origH)) {
        pipeline = pipeline.resize({ width: curW, height: curH, fit: "inside", withoutEnlargement: true });
      }
      return pipeline;
    };

    if (hasAlpha) {
      // Preserve alpha via WebP (or compressed PNG if smaller)
      const webpOut = await buildBase().webp({ quality: pass === 0 ? 85 : pass === 1 ? 72 : 60 }).toBuffer({ resolveWithObject: true });
      bestBuf = webpOut.data;
      bestMime = "image/webp";
      bestW = webpOut.info.width;
      bestH = webpOut.info.height;
      if (pass === 0 && bestBuf.length <= limits.targetMaxBytes && sourceMime === "image/png") {
        const pngOut = await buildBase().png({ compressionLevel: 9, palette: true }).toBuffer({ resolveWithObject: true });
        if (pngOut.data.length <= bestBuf.length) {
          bestBuf = pngOut.data;
          bestMime = "image/png";
          bestW = pngOut.info.width;
          bestH = pngOut.info.height;
        }
      }
      if (bestBuf.length <= limits.targetMaxBytes) break;
    } else {
      const qualities = pass === 0 ? [85, 75, 65] : [60, 50];
      let hitBudget = false;
      for (const q of qualities) {
        const jpgOut = await buildBase().jpeg({ quality: q, mozjpeg: true }).toBuffer({ resolveWithObject: true });
        bestBuf = jpgOut.data;
        bestMime = "image/jpeg";
        bestW = jpgOut.info.width;
        bestH = jpgOut.info.height;
        if (bestBuf.length <= limits.targetMaxBytes) {
          hitBudget = true;
          break;
        }
      }
      if (hitBudget) break;
    }
    curW = Math.max(256, Math.round(curW * 0.75));
    curH = Math.max(256, Math.round(curH * 0.75));
  }

  if (!bestBuf) return passthrough(origW || undefined, origH || undefined);

  // If no resize/rotation was required and re-encoding didn't shrink the image, keep original bytes.
  if (!target.resized && !needsRotate && bestBuf.length >= originalBytes && SUPPORTED_IMAGE_MIME_TYPES.has(sourceMime)) {
    return passthrough(origW || undefined, origH || undefined);
  }

  return {
    dataUrl: `data:${bestMime};base64,${bestBuf.toString("base64")}`,
    mimeType: bestMime,
    originalBytes,
    preparedBytes: bestBuf.length,
    originalWidth: origW || undefined,
    originalHeight: origH || undefined,
    preparedWidth: bestW,
    preparedHeight: bestH,
    resized: bestW !== origW || bestH !== origH,
    reencoded: true,
  };
}

function extractLocalPathFromUrl(url: string): string | undefined {
  if (/^data:/i.test(url) || /^https?:\/\//i.test(url)) return undefined;
  if (/^file:\/\//i.test(url)) {
    try { return fileURLToPath(`file://${url.slice(7)}`); } catch { return undefined; }
  }
  return path.isAbsolute(url) ? url : undefined;
}

export function getCachedPreparedImage(url: string, detail?: ImageDetail): string | undefined {
  if (/^data:/i.test(url)) {
    if (url.length <= DATA_URL_COMPRESS_THRESHOLD_CHARS) return undefined;
    return cacheGet(dataUrlCacheKey(url, detail));
  }
  const localPath = extractLocalPathFromUrl(url);
  if (!localPath) return undefined;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(localPath);
  } catch {
    return undefined;
  }
  if (!stat.isFile()) return undefined;
  return cacheGet(fileCacheKey(localPath, stat, detail));
}

export async function prepareImageUrlForPrompt(url: string, detail?: ImageDetail): Promise<void> {
  if (/^https?:\/\//i.test(url)) return;

  if (/^data:/i.test(url)) {
    if (url.length <= DATA_URL_COMPRESS_THRESHOLD_CHARS) return;
    const key = dataUrlCacheKey(url, detail);
    if (cacheGet(key)) return;
    const parsed = parseDataUrl(url);
    if (!parsed || !SUPPORTED_IMAGE_MIME_TYPES.has(parsed.mediaType)) return;
    const buf = Buffer.from(parsed.data, "base64");
    if (buf.length === 0 || buf.length > DEFAULT_MAX_IMAGE_BYTES) return;
    const res = await prepareImageBufferForPrompt(buf, parsed.mediaType, { detail });
    cacheSet(key, res.dataUrl);
    return;
  }

  const localPath = extractLocalPathFromUrl(url);
  if (!localPath) return;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(localPath);
  } catch {
    return;
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_RAW_IMAGE_INPUT_BYTES) return;
  const key = fileCacheKey(localPath, stat, detail);
  if (cacheGet(key)) return;

  try {
    const buf = await fs.promises.readFile(localPath);
    const mime = inferImageMimeType(localPath, buf);
    if (!mime || !SUPPORTED_IMAGE_MIME_TYPES.has(mime)) return;
    const res = await prepareImageBufferForPrompt(buf, mime, { detail });
    cacheSet(key, res.dataUrl);
  } catch {
    // Let sync wire-format resolution report structured missing/unreadable diagnostics.
  }
}

function extractImageRef(part: { image_url?: ImageUrlValue; detail?: ImageDetail }): { url: string; detail?: ImageDetail } | undefined {
  if (typeof part.image_url === "string" && part.image_url) {
    return { url: part.image_url, detail: part.detail };
  }
  if (part.image_url && typeof part.image_url === "object" && typeof part.image_url.url === "string" && part.image_url.url) {
    return { url: part.image_url.url, detail: part.image_url.detail ?? part.detail };
  }
  return undefined;
}

/**
 * Async pre-pass invoked before request serialization to resize/compress large images
 * with `sharp` and warm the bounded 64 MiB LRU cache used synchronously by wire-format.ts and gemini.ts.
 */
export async function prepareTranscriptImages(items: TranscriptItem[]): Promise<void> {
  const seen = new Set<string>();
  const tasks: Array<Promise<void>> = [];
  for (const item of items) {
    if (item.type !== "message" || typeof item.content === "string") continue;
    for (const part of item.content) {
      const ref = extractImageRef(part);
      if (!ref) continue;
      const dedup = `${ref.detail ?? ""}|${ref.url}`;
      if (seen.has(dedup)) continue;
      seen.add(dedup);
      tasks.push(prepareImageUrlForPrompt(ref.url, ref.detail));
    }
  }
  if (tasks.length > 0) await Promise.all(tasks);
}

/** Fallback helper used only by tests verifying sync resolution without sharp pre-pass. */
export function loadRawImageDataUrl(localPath: string): string {
  return loadImageAsContentPart(localPath).image_url;
}
