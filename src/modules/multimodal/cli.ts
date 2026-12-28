import fs from "node:fs";
import path from "node:path";
import type { ImageDetail } from "../../core/types.js";
import { attachImagesToTranscript, extractVideoFrames, inspectVideo, validateVideoWindow } from "./media.js";

const MEDIA_HELP = `Usage: onlyloops media <command> [options]

Local media inspection, bounded video frame sampling, and lightweight file:// transcript attachment.

Commands
  video-meta <file> [--json]
      Inspect duration, dimensions, fps, codec, audio stream, and recommended overview sampling.

  video-frames <file> [options]
      Extract bounded, compressed JPEG frames (or a contact sheet) via ffmpeg (or python3 cv2 fallback).
      --start <sec>            Window start in seconds
      --end <sec>              Window end in seconds (must be > --start)
      --fps <n>                Sampling rate in frames/sec (default: auto overview ~8-12 frames)
      --max-frames <n>         Frame cap (default 12, max 32)
      --width <px>             Max frame width in pixels (default 384, max 1280)
      --contact-sheet          Stitch sampled frames into a single grid JPEG
      --out <dir>              Output directory (default: temporary directory)
      --attach                 Append lightweight file:// input_image parts to transcript.json
                               (uses --transcript <path>, --attach=<path>, or $ONLYLOOPS_SESSION/transcript.json)
      --transcript <path>      Target transcript.json when --attach is set
      --detail <low|high|auto> Image detail hint when attaching
      --text <caption_text>    Optional text caption when attaching
      --json                   Emit structured JSON

  attach <img1> [img2...] [--transcript <path>] [--detail low|high|auto] [--text <caption_text>] [--json]
      Append local image file:// references to transcript.json without base64 bloat.`;

function parseNum(raw: string | undefined, name: string): number {
  const n = Number(raw);
  if (!raw || !Number.isFinite(n) || n < 0) throw new Error(`Invalid numeric value for ${name}: ${String(raw)}`);
  return n;
}

function defaultTranscriptPath(): string {
  const sessionDir = process.env.ONLYLOOPS_SESSION?.trim();
  if (!sessionDir) throw new Error("Missing transcript path. Pass --transcript <path> or run inside an OnlyLoops session.");
  return path.join(sessionDir, "transcript.json");
}

function parseDetail(raw: string | undefined): ImageDetail | undefined {
  if (!raw) return undefined;
  if (raw === "auto" || raw === "low" || raw === "high") return raw;
  throw new Error(`Invalid --detail "${raw}". Expected auto | low | high.`);
}

export async function mediaCliCommand(argv: string[]): Promise<void> {
  const sub = argv[0];
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    console.log(MEDIA_HELP);
    return;
  }
  const rest = argv.slice(1);
  let asJson = false;
  const positionals: string[] = [];
  const opts: Record<string, string | boolean> = {};

  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "-h" || tok === "--help") { console.log(MEDIA_HELP); return; }
    if (tok === "--json") { asJson = true; continue; }
    if (tok === "--contact-sheet") { opts.contactSheet = true; continue; }
    if (tok === "--attach") { opts.attach = true; continue; }
    if (tok.startsWith("--attach=")) {
      const val = tok.slice("--attach=".length).trim();
      if (!val) throw new Error("Missing value for --attach=");
      opts.attach = val;
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        const key = tok.slice(2, eq);
        const val = tok.slice(eq + 1);
        if (!val) throw new Error(`Missing value for --${key}`);
        opts[key] = val;
        continue;
      }
      const key = tok.slice(2);
      const next = rest[i + 1];
      if (next === undefined) throw new Error(`Missing value for --${key}`);
      opts[key] = next;
      i++;
      continue;
    }
    positionals.push(tok);
  }

  if (sub === "video-meta") {
    const file = positionals[0];
    if (!file) throw new Error("Usage: onlyloops media video-meta <file> [--json]");
    const meta = inspectVideo(file);
    if (asJson) { console.log(JSON.stringify(meta, null, 2)); return; }
    console.log(
      `file: ${meta.file}\nduration: ${meta.durationSec}s | ${meta.width}x${meta.height} @ ${meta.fps} fps | video: ${meta.videoCodec ?? "unknown"} | audio: ${meta.hasAudio ? (meta.audioCodec ?? "yes") : "none"} | backend: ${meta.backend}\n` +
      `overview: onlyloops media video-frames ${JSON.stringify(meta.file)} --fps ${meta.recommendedOverview.fps} --width ${meta.recommendedOverview.width} --max-frames ${meta.recommendedOverview.maxFrames} --contact-sheet --attach`,
    );
    return;
  }

  if (sub === "video-frames") {
    const file = positionals[0];
    if (!file) throw new Error("Usage: onlyloops media video-frames <file> [options]");
    const startSec = typeof opts.start === "string" ? parseNum(opts.start, "--start") : undefined;
    const endSec = typeof opts.end === "string" ? parseNum(opts.end, "--end") : undefined;
    validateVideoWindow(startSec, endSec);
    const fps = typeof opts.fps === "string" ? parseNum(opts.fps, "--fps") : undefined;
    if (fps !== undefined && fps <= 0) throw new Error(`Invalid numeric value for --fps: ${String(opts.fps)}`);
    const maxFrames = typeof opts["max-frames"] === "string" ? parseNum(opts["max-frames"], "--max-frames") : undefined;
    const width = typeof opts.width === "string" ? parseNum(opts.width, "--width") : undefined;
    const detail = parseDetail(typeof opts.detail === "string" ? opts.detail : undefined);

    // Validate attach target up front so bad flags never waste ffmpeg work or orphan temp dirs.
    let targetTranscript: string | undefined;
    if (opts.attach) {
      targetTranscript = typeof opts.attach === "string"
        ? path.resolve(opts.attach)
        : typeof opts.transcript === "string"
          ? path.resolve(opts.transcript)
          : path.resolve(defaultTranscriptPath());
      if (!fs.existsSync(targetTranscript)) {
        throw new Error(`Transcript file not found: ${targetTranscript}`);
      }
    }

    const res = extractVideoFrames(file, {
      startSec,
      endSec,
      fps,
      maxFrames,
      width,
      contactSheet: Boolean(opts.contactSheet),
      outDir: typeof opts.out === "string" ? opts.out : undefined,
    });
    let attachment: ReturnType<typeof attachImagesToTranscript> | undefined;
    if (targetTranscript && res.frames.length > 0) {
      attachment = attachImagesToTranscript(targetTranscript, res.frames.map((f) => f.path), {
        detail,
        text: typeof opts.text === "string" ? opts.text : `Video frames from ${path.basename(res.file)} (${res.frames.length} image(s))`,
      });
    }
    const payload = { ...res, ...(attachment ? { attachment } : {}) };
    if (asJson) { console.log(JSON.stringify(payload, null, 2)); return; }
    console.log(`Extracted ${res.frames.length} image(s) (${res.totalBytes} B, backend=${res.backend}) into ${res.outDir}`);
    for (const f of res.frames) console.log(`- ${f.path} (${f.bytes} B)`);
    if (attachment) console.log(`Attached ${attachment.attached.length} file:// image(s) to ${attachment.transcriptPath}`);
    return;
  }

  if (sub === "attach") {
    if (positionals.length === 0) throw new Error("Usage: onlyloops media attach <img1> [img2...] [--transcript <path>] [--detail low|high|auto] [--text <caption_text>]");
    const detail = parseDetail(typeof opts.detail === "string" ? opts.detail : undefined);
    const tPath = typeof opts.transcript === "string" ? opts.transcript : defaultTranscriptPath();
    const res = attachImagesToTranscript(tPath, positionals, {
      detail,
      text: typeof opts.text === "string" ? opts.text : undefined,
    });
    if (asJson) { console.log(JSON.stringify(res, null, 2)); return; }
    console.log(`Attached ${res.attached.length} file:// image(s) to ${res.transcriptPath}`);
    return;
  }

  throw new Error(`Unknown media subcommand "${sub}". Run "onlyloops media --help".`);
}
