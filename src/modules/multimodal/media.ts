import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageDetail } from "../../core/types.js";
import { loadImageAsFileReferencePart } from "./index.js";

export interface VideoMetadata {
  file: string;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  videoCodec?: string;
  hasAudio: boolean;
  audioCodec?: string;
  backend: "ffprobe" | "python-cv2";
  recommendedOverview: {
    fps: number;
    width: number;
    maxFrames: number;
  };
}

export interface ExtractVideoFramesOptions {
  startSec?: number;
  endSec?: number;
  fps?: number;
  maxFrames?: number;
  width?: number;
  contactSheet?: boolean;
  outDir?: string;
}

export interface ExtractedFrame {
  path: string;
  bytes: number;
}

export interface ExtractVideoFramesResult {
  file: string;
  outDir: string;
  frames: ExtractedFrame[];
  contactSheetPath?: string;
  totalBytes: number;
  backend: "ffmpeg" | "python-cv2";
}

export interface AttachImagesResult {
  transcriptPath: string;
  attached: Array<{ path: string; url: string; bytes: number }>;
}

const DEFAULT_MAX_FRAMES = 12;
const HARD_MAX_FRAMES = 32;
const DEFAULT_FRAME_WIDTH = 384;
const HARD_MAX_WIDTH = 1280;
const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 5_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms: number): void {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
}

function hasBinary(cmd: string): boolean {
  const res = spawnSync(cmd, ["-version"], { encoding: "utf-8", timeout: 5000 });
  return !res.error && res.status === 0;
}

function parseFraction(raw: string | undefined): number {
  if (!raw) return 0;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return Number.isFinite(num) && Number.isFinite(den) && den > 0 ? Number((num / den).toFixed(3)) : 0;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? Number(n.toFixed(3)) : 0;
}

export function recommendOverviewSampling(durationSec: number): { fps: number; width: number; maxFrames: number } {
  const targetFrames = 10;
  const dur = Math.max(durationSec, 1);
  let fps = targetFrames / dur;
  if (dur > 300) fps = Math.min(fps, 0.2);
  fps = Math.max(0.02, Math.min(2, Number(fps.toFixed(3))));
  return { fps, width: DEFAULT_FRAME_WIDTH, maxFrames: DEFAULT_MAX_FRAMES };
}

export function validateVideoWindow(startSec?: number, endSec?: number): void {
  if (startSec !== undefined && (!Number.isFinite(startSec) || startSec < 0)) {
    throw new Error(`Invalid startSec: ${String(startSec)} (must be >= 0)`);
  }
  if (endSec !== undefined && (!Number.isFinite(endSec) || endSec <= 0)) {
    throw new Error(`Invalid endSec: ${String(endSec)} (must be > 0)`);
  }
  if (startSec !== undefined && endSec !== undefined && endSec <= startSec) {
    throw new Error(`Invalid time window: endSec (${endSec}) must be greater than startSec (${startSec}).`);
  }
}

function inspectVideoWithFfprobe(filePath: string): VideoMetadata | undefined {
  if (!hasBinary("ffprobe")) return undefined;
  const res = spawnSync(
    "ffprobe",
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", filePath],
    { encoding: "utf-8", timeout: 20_000 },
  );
  if (res.error || res.status !== 0) {
    throw new Error(`ffprobe failed: ${(res.stderr || res.stdout || "").trim() || String(res.error)}`);
  }
  const parsed = JSON.parse(res.stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      avg_frame_rate?: string;
      r_frame_rate?: string;
      duration?: string;
    }>;
  };
  const streams = parsed.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  const durationSec = Number(parsed.format?.duration ?? v?.duration ?? 0) || 0;
  const fps = parseFraction(v?.avg_frame_rate) || parseFraction(v?.r_frame_rate) || 0;
  return {
    file: filePath,
    durationSec: Number(durationSec.toFixed(3)),
    width: Number(v?.width ?? 0),
    height: Number(v?.height ?? 0),
    fps,
    ...(v?.codec_name ? { videoCodec: v.codec_name } : {}),
    hasAudio: Boolean(a),
    ...(a?.codec_name ? { audioCodec: a.codec_name } : {}),
    backend: "ffprobe",
    recommendedOverview: recommendOverviewSampling(durationSec),
  };
}

function inspectVideoWithPythonCv2(filePath: string): VideoMetadata {
  const py = [
    "import json, sys, cv2",
    "cap = cv2.VideoCapture(sys.argv[1])",
    "if not cap.isOpened(): raise SystemExit('cv2 could not open video')",
    "fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)",
    "frames = float(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0.0)",
    "w = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)",
    "h = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)",
    "dur = frames / fps if fps > 0 else 0.0",
    "print(json.dumps({'durationSec': round(dur, 3), 'width': w, 'height': h, 'fps': round(fps, 3)}))",
  ].join("\n");
  const res = spawnSync("python3", ["-c", py, filePath], { encoding: "utf-8", timeout: 20_000 });
  if (res.error || res.status !== 0) {
    throw new Error(
      `Video inspection requires ffprobe (ffmpeg) or python3 with opencv-python (cv2). ${(res.stderr || "").trim()}`.trim(),
    );
  }
  const info = JSON.parse(res.stdout.trim()) as { durationSec: number; width: number; height: number; fps: number };
  return {
    file: filePath,
    durationSec: info.durationSec,
    width: info.width,
    height: info.height,
    fps: info.fps,
    hasAudio: false,
    backend: "python-cv2",
    recommendedOverview: recommendOverviewSampling(info.durationSec),
  };
}

export function inspectVideo(rawPath: string): VideoMetadata {
  const filePath = path.resolve(rawPath);
  if (!fs.existsSync(filePath)) throw new Error(`Video file not found: ${filePath}`);
  return inspectVideoWithFfprobe(filePath) ?? inspectVideoWithPythonCv2(filePath);
}

function makeDefaultOutDir(filePath: string): string {
  const hash = crypto.createHash("sha1").update(`${filePath}:${Date.now()}:${Math.random()}`).digest("hex").slice(0, 10);
  return path.join(os.tmpdir(), `onlyloops-media-${hash}`);
}

function extractFramesWithFfmpeg(filePath: string, outDir: string, opts: {
  startSec?: number;
  endSec?: number;
  fps: number;
  maxFrames: number;
  width: number;
  contactSheet: boolean;
}): ExtractVideoFramesResult {
  const frameDir = opts.contactSheet ? path.join(outDir, `.frames-${crypto.randomBytes(4).toString("hex")}`) : outDir;
  fs.mkdirSync(frameDir, { recursive: true });
  try {
    const args: string[] = ["-hide_banner", "-loglevel", "error", "-y"];
    if (opts.startSec !== undefined && opts.startSec > 0) args.push("-ss", String(opts.startSec));
    args.push("-i", filePath);
    if (opts.endSec !== undefined) {
      const dur = opts.startSec !== undefined ? opts.endSec - opts.startSec : opts.endSec;
      args.push("-t", String(dur));
    }
    const scaleFilter = `scale='min(${opts.width},iw)':-2`;
    const pattern = path.join(frameDir, "frame-%03d.jpg");
    args.push(
      "-vf", `fps=${opts.fps},${scaleFilter}`,
      "-frames:v", String(opts.maxFrames),
      "-q:v", "4",
      pattern,
    );
    const res = spawnSync("ffmpeg", args, { encoding: "utf-8", timeout: 60_000 });
    if (res.error || res.status !== 0) {
      throw new Error(`ffmpeg frame extraction failed: ${(res.stderr || res.stdout || "").trim() || String(res.error)}`);
    }
    const files = fs.readdirSync(frameDir).filter((f) => /^frame-\d+\.jpg$/.test(f)).sort();
    if (!opts.contactSheet) {
      const frames: ExtractedFrame[] = files.map((f) => {
        const full = path.join(frameDir, f);
        return { path: full, bytes: fs.statSync(full).size };
      });
      return {
        file: filePath,
        outDir,
        frames,
        totalBytes: frames.reduce((acc, f) => acc + f.bytes, 0),
        backend: "ffmpeg",
      };
    }

    if (files.length === 0) {
      return { file: filePath, outDir, frames: [], totalBytes: 0, backend: "ffmpeg" };
    }
    // Size the contact-sheet grid to the exact extracted frame count so short clips never pad empty black tiles.
    const cols = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(files.length))));
    const rows = Math.max(1, Math.ceil(files.length / cols));
    const sheetPath = path.join(outDir, "contact-sheet.jpg");
    const stitch = spawnSync(
      "ffmpeg",
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-framerate", "1",
        "-i", pattern,
        "-vf", `tile=${cols}x${rows}`,
        "-frames:v", "1",
        "-q:v", "4",
        sheetPath,
      ],
      { encoding: "utf-8", timeout: 30_000 },
    );
    if (stitch.error || stitch.status !== 0) {
      throw new Error(`ffmpeg contact-sheet failed: ${(stitch.stderr || stitch.stdout || "").trim() || String(stitch.error)}`);
    }
    const bytes = fs.existsSync(sheetPath) ? fs.statSync(sheetPath).size : 0;
    return {
      file: filePath,
      outDir,
      frames: bytes > 0 ? [{ path: sheetPath, bytes }] : [],
      ...(bytes > 0 ? { contactSheetPath: sheetPath } : {}),
      totalBytes: bytes,
      backend: "ffmpeg",
    };
  } finally {
    if (opts.contactSheet) {
      try { fs.rmSync(frameDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

function extractFramesWithPythonCv2(filePath: string, outDir: string, opts: {
  startSec?: number;
  endSec?: number;
  fps: number;
  maxFrames: number;
  width: number;
  contactSheet: boolean;
}): ExtractVideoFramesResult {
  const py = [
    "import json, math, os, sys, cv2, numpy as np",
    "cfg = json.loads(sys.argv[1])",
    "cap = cv2.VideoCapture(cfg['file'])",
    "if not cap.isOpened(): raise SystemExit('cv2 could not open video')",
    "vfps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)",
    "total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)",
    "dur = total / vfps if vfps > 0 else 0.0",
    "start = max(0.0, float(cfg['startSec'])) if cfg.get('startSec') is not None else 0.0",
    "end = float(cfg['endSec']) if cfg.get('endSec') is not None else (dur if dur > 0 else 1e9)",
    "step = 1.0 / max(0.01, float(cfg['fps']))",
    "max_n = int(cfg['maxFrames'])",
    "max_w = int(cfg['width'])",
    "imgs = []",
    "t = start",
    "while len(imgs) < max_n and t <= end + 1e-6:",
    "    cap.set(cv2.CAP_PROP_POS_MSEC, t * 1000.0)",
    "    ok, frame = cap.read()",
    "    if not ok: break",
    "    h, w = frame.shape[:2]",
    "    if w > max_w:",
    "        nh = max(2, int(round(h * max_w / w)) & ~1)",
    "        frame = cv2.resize(frame, (max_w, nh), interpolation=cv2.INTER_AREA)",
    "    imgs.append(frame)",
    "    t += step",
    "out_dir = cfg['outDir']",
    "out_paths = []",
    "if cfg['contactSheet'] and imgs:",
    "    cols = min(4, max(1, math.ceil(math.sqrt(len(imgs)))))",
    "    rows = math.ceil(len(imgs) / cols)",
    "    fh, fw = imgs[0].shape[:2]",
    "    canvas = np.zeros((rows * fh, cols * fw, 3), dtype=np.uint8)",
    "    for idx, im in enumerate(imgs):",
    "        r, c = divmod(idx, cols)",
    "        im2 = cv2.resize(im, (fw, fh)) if im.shape[:2] != (fh, fw) else im",
    "        canvas[r*fh:(r+1)*fh, c*fw:(c+1)*fw] = im2",
    "    p = os.path.join(out_dir, 'contact-sheet.jpg')",
    "    cv2.imwrite(p, canvas, [int(cv2.IMWRITE_JPEG_QUALITY), 82])",
    "    out_paths.append(p)",
    "else:",
    "    for idx, im in enumerate(imgs, 1):",
    "        p = os.path.join(out_dir, f'frame-{idx:03d}.jpg')",
    "        cv2.imwrite(p, im, [int(cv2.IMWRITE_JPEG_QUALITY), 82])",
    "        out_paths.append(p)",
    "print(json.dumps(out_paths))",
  ].join("\n");
  const payload = JSON.stringify({ file: filePath, outDir, ...opts });
  const res = spawnSync("python3", ["-c", py, payload], { encoding: "utf-8", timeout: 60_000 });
  if (res.error || res.status !== 0) {
    throw new Error(
      `Video frame extraction requires ffmpeg or python3 with opencv-python (cv2). ${(res.stderr || "").trim()}`.trim(),
    );
  }
  const paths = JSON.parse(res.stdout.trim()) as string[];
  const frames: ExtractedFrame[] = paths.map((p) => ({ path: p, bytes: fs.statSync(p).size }));
  return {
    file: filePath,
    outDir,
    frames,
    ...(opts.contactSheet && frames[0] ? { contactSheetPath: frames[0].path } : {}),
    totalBytes: frames.reduce((acc, f) => acc + f.bytes, 0),
    backend: "python-cv2",
  };
}

export function extractVideoFrames(rawPath: string, options: ExtractVideoFramesOptions = {}): ExtractVideoFramesResult {
  const filePath = path.resolve(rawPath);
  if (!fs.existsSync(filePath)) throw new Error(`Video file not found: ${filePath}`);
  validateVideoWindow(options.startSec, options.endSec);
  const maxFrames = Math.max(1, Math.min(HARD_MAX_FRAMES, Math.floor(options.maxFrames ?? DEFAULT_MAX_FRAMES)));
  const width = Math.max(64, Math.min(HARD_MAX_WIDTH, Math.floor(options.width ?? DEFAULT_FRAME_WIDTH)));
  let fps = options.fps;
  if (fps === undefined) {
    try {
      const meta = inspectVideo(filePath);
      const windowDur = options.endSec !== undefined
        ? Math.max(0.5, options.endSec - (options.startSec ?? 0))
        : Math.max(0.5, meta.durationSec - (options.startSec ?? 0));
      fps = recommendOverviewSampling(windowDur).fps;
    } catch {
      fps = 0.5;
    }
  }
  if (!Number.isFinite(fps) || fps <= 0) throw new Error(`Invalid fps: ${String(fps)}`);
  const outDir = options.outDir ? path.resolve(options.outDir) : makeDefaultOutDir(filePath);
  fs.mkdirSync(outDir, { recursive: true });
  const norm = {
    startSec: options.startSec,
    endSec: options.endSec,
    fps,
    maxFrames,
    width,
    contactSheet: Boolean(options.contactSheet),
  };
  return hasBinary("ffmpeg")
    ? extractFramesWithFfmpeg(filePath, outDir, norm)
    : extractFramesWithPythonCv2(filePath, outDir, norm);
}

function withTranscriptLock<T>(transcriptPath: string, fn: () => T): T {
  const lockPath = `${transcriptPath}.attach.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
          try {
            fs.renameSync(lockPath, stalePath);
            fs.rmSync(stalePath, { force: true });
          } catch { /* another waiter won the stale rename */ }
        }
      } catch { /* lock released concurrently */ }
      sleepMs(15);
    }
  }
  if (!acquired) {
    throw new Error(`Timed out waiting for transcript attach lock: ${lockPath}`);
  }
  try {
    return fn();
  } finally {
    try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
  }
}

export function attachImagesToTranscript(
  transcriptPath: string,
  imageSources: string[],
  options: { detail?: ImageDetail; text?: string; cwd?: string } = {},
): AttachImagesResult {
  if (imageSources.length === 0) throw new Error("At least one image path is required.");
  const resolvedTranscript = path.resolve(transcriptPath);
  if (!fs.existsSync(resolvedTranscript)) {
    throw new Error(`Transcript file not found: ${resolvedTranscript}`);
  }
  const attached: Array<{ path: string; url: string; bytes: number }> = [];
  for (const raw of imageSources) {
    const part = loadImageAsFileReferencePart(raw, { cwd: options.cwd, detail: options.detail });
    let resolvedPath = raw;
    let bytes = 0;
    if (/^file:\/\//i.test(part.image_url)) {
      resolvedPath = fileURLToPath(`file://${part.image_url.slice(7)}`);
      bytes = fs.statSync(resolvedPath).size;
    } else if (/^data:/i.test(part.image_url)) {
      bytes = Buffer.byteLength(part.image_url, "utf-8");
    }
    attached.push({ path: resolvedPath, url: part.image_url, bytes });
  }

  return withTranscriptLock(resolvedTranscript, () => {
    const rawParsed = JSON.parse(fs.readFileSync(resolvedTranscript, "utf-8")) as unknown;
    const isTopLevelArray = Array.isArray(rawParsed);
    const items = isTopLevelArray
      ? (rawParsed as unknown[])
      : rawParsed && typeof rawParsed === "object" && Array.isArray((rawParsed as { items?: unknown[] }).items)
        ? (rawParsed as { items: unknown[] }).items
        : undefined;
    if (!items) {
      throw new Error(`Invalid transcript JSON (expected {"items": [...]} or top-level array): ${resolvedTranscript}`);
    }
    const parts: Array<Record<string, unknown>> = [];
    const caption = options.text?.trim() || `Attached ${attached.length} local image(s): ${attached.map((a) => path.basename(a.path)).join(", ")}`;
    parts.push({ type: "input_text", text: caption });
    for (const a of attached) {
      parts.push({
        type: "input_image",
        image_url: a.url,
        ...(options.detail ? { detail: options.detail } : {}),
      });
    }
    items.push({ type: "message", role: "user", content: parts });
    const serialized = JSON.stringify(isTopLevelArray ? items : rawParsed, null, 2) + "\n";
    const tmp = `${resolvedTranscript}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.writeFileSync(tmp, serialized, "utf-8");
      fs.renameSync(tmp, resolvedTranscript);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
    return { transcriptPath: resolvedTranscript, attached };
  });
}
