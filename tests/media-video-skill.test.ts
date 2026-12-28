import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadImageAsFileReferencePart } from "../src/modules/multimodal/index.js";
import {
  clearPreparedImageCache,
  getCachedPreparedImage,
  getPreparedImageCacheStats,
  prepareImageBufferForPrompt,
  prepareTranscriptImages,
} from "../src/modules/multimodal/image-prep.js";
import {
  attachImagesToTranscript,
  extractVideoFrames,
  inspectVideo,
} from "../src/modules/multimodal/media.js";
import {
  createSkillsModule,
  discoverSkills,
  formatCompactSkillsHint,
  loadSkillContent,
} from "../src/modules/skills/index.js";
import { buildGeminiRequestBody } from "../src/providers/gemini.js";
import {
  resolveLocalImageUrl,
  serializeResponsesMessageContent,
  transcriptToAnthropicMessages,
  transcriptToChatMessages,
} from "../src/providers/wire-format.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function hasFfmpeg(): boolean {
  const r = spawnSync("ffmpeg", ["-version"], { encoding: "utf-8", timeout: 5000 });
  return !r.error && r.status === 0;
}

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

describe("builtin video-understanding skill & media helper", () => {
  it("exposes builtin video-understanding skill with tiny compact prompt footprint", () => {
    const res = discoverSkills({ includeDefaults: false, includeBuiltins: true });
    expect(res.skills.map((s) => s.name)).toContain("video-understanding");
    const loaded = loadSkillContent("video-understanding", { includeDefaults: false, includeBuiltins: true });
    expect(loaded?.body).toContain("onlyloops media video-meta");
    expect(loaded?.body).toContain("--contact-sheet --attach");

    const hint = formatCompactSkillsHint(res.skills);
    expect(hint).toContain("video-understanding");
    expect(hint.length).toBeLessThan(260);

    const mod = createSkillsModule({
      includeDefaults: false,
      includeBuiltins: true,
      includeCatalogInPrompt: true,
      catalogFormat: "compact",
    });
    expect(mod.promptFragment?.({} as never)).toBe(hint);
  });

  it("resolves file:// (case-insensitive) input_image parts across all 4 wire formats and distinguishes missing vs unreadable", () => {
    const dir = makeTmp("ol-img-ref-");
    const pngPath = path.join(dir, "tiny.png");
    const badPath = path.join(dir, "not-an-image.txt");
    fs.writeFileSync(pngPath, TINY_PNG);
    fs.writeFileSync(badPath, "plain text content", "utf-8");

    const fileUrl = pathToFileURL(pngPath).href;
    const upperFileUrl = `FILE://${fileUrl.slice("file://".length)}`;
    const missingUrl = pathToFileURL(path.join(dir, "deleted.png")).href;
    const badUrl = pathToFileURL(badPath).href;

    // Uppercase schemes resolve identically
    expect(resolveLocalImageUrl(upperFileUrl).url).toMatch(/^data:image\/png;base64,/);
    expect(resolveLocalImageUrl("DATA:image/png;base64,AAAA").url).toBe("DATA:image/png;base64,AAAA");
    expect(resolveLocalImageUrl("HTTPS://example.com/a.png").url).toBe("HTTPS://example.com/a.png");
    expect(resolveLocalImageUrl(missingUrl)).toEqual({ missing: "deleted.png" });
    expect(resolveLocalImageUrl(badUrl).error).toContain("not-an-image.txt");

    const respParts = serializeResponsesMessageContent("user", [
      { type: "input_text", text: "look" },
      { type: "input_image", image_url: upperFileUrl, detail: "low" },
      { type: "input_image", image_url: missingUrl },
      { type: "input_image", image_url: badUrl },
    ]) as Array<Record<string, unknown>>;
    expect(respParts[1]).toMatchObject({ type: "input_image", detail: "low" });
    expect(String(respParts[1]!.image_url)).toMatch(/^data:image\/png;base64,/);
    expect(respParts[2]).toEqual({ type: "input_text", text: "[image unavailable: deleted.png]" });
    expect(String(respParts[3]!.text)).toMatch(/^\[image unreadable: not-an-image\.txt:/);

    const chatMsgs = transcriptToChatMessages("sys", [
      { type: "message", role: "user", content: [{ type: "input_image", image_url: upperFileUrl }, { type: "input_image", image_url: badUrl }] },
    ]);
    const chatParts = chatMsgs[1]!.content as Array<Record<string, unknown>>;
    expect((chatParts[0]!.image_url as { url: string }).url).toMatch(/^data:image\/png;base64,/);
    expect(String(chatParts[1]!.text)).toMatch(/^\[image unreadable: not-an-image\.txt:/);

    const anthMsgs = transcriptToAnthropicMessages([
      { type: "message", role: "user", content: [{ type: "input_image", image_url: upperFileUrl }, { type: "input_image", image_url: missingUrl }, { type: "input_image", image_url: badUrl }] },
    ]);
    const anthBlocks = anthMsgs[0]!.content as Array<Record<string, unknown>>;
    expect(anthBlocks[0]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png" } });
    expect(anthBlocks[1]).toEqual({ type: "text", text: "[image unavailable: deleted.png]" });
    expect(String(anthBlocks[2]!.text)).toMatch(/^\[image unreadable: not-an-image\.txt:/);

    const gemBody = buildGeminiRequestBody({
      model: "gemini-2.5-pro",
      systemPrompt: "sys",
      items: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: upperFileUrl }, { type: "input_image", image_url: missingUrl }, { type: "input_image", image_url: badUrl }] }],
      tools: [],
    });
    const gemParts = ((gemBody.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!).parts;
    expect(gemParts[0]).toMatchObject({ inlineData: { mimeType: "image/png" } });
    expect(gemParts[1]).toEqual({ text: "[image unavailable: deleted.png]" });
    expect(String(gemParts[2]!.text)).toMatch(/^\[image unreadable: not-an-image\.txt:/);
  });

  it("supports top-level array transcripts, file:// inputs, and concurrent parallel attaches without data loss", async () => {
    const dir = makeTmp("ol-attach-par-");
    const imgs = [0, 1, 2, 3].map((i) => {
      const p = path.join(dir, `img_${i}.png`);
      fs.writeFileSync(p, TINY_PNG);
      return p;
    });

    // Top-level array transcript + file:// input
    const arrTranscript = path.join(dir, "array-transcript.json");
    fs.writeFileSync(arrTranscript, "[]\n", "utf-8");
    const arrRes = attachImagesToTranscript(arrTranscript, [pathToFileURL(imgs[0]!).href], { detail: "low" });
    expect(arrRes.attached[0]!.url).toBe(pathToFileURL(imgs[0]!).href);
    const arrSaved = JSON.parse(fs.readFileSync(arrTranscript, "utf-8")) as unknown[];
    expect(Array.isArray(arrSaved)).toBe(true);
    expect(arrSaved).toHaveLength(1);

    // Parallel CLI invocations attaching to the same transcript.json
    const objTranscript = path.join(dir, "transcript.json");
    fs.writeFileSync(objTranscript, JSON.stringify({ items: [] }), "utf-8");
    const cli = path.resolve("dist/cli.js");
    await Promise.all(
      imgs.map(
        (img) =>
          new Promise<void>((resolve, reject) => {
            const child = spawn(process.execPath, [cli, "media", "attach", pathToFileURL(img).href, "--transcript", objTranscript, "--json"], {
              stdio: "pipe",
            });
            let stderr = "";
            child.stderr.on("data", (d) => { stderr += String(d); });
            child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}`))));
          }),
      ),
    );
    const merged = JSON.parse(fs.readFileSync(objTranscript, "utf-8")) as { items: unknown[] };
    expect(merged.items).toHaveLength(4);
    const mergedText = JSON.stringify(merged);
    for (const img of imgs) expect(mergedText).toContain(path.basename(img));
  });

  it("inspects a synthetic MP4, rejects invalid windows, sizes contact sheets tightly, and validates CLI flags before running ffmpeg", () => {
    if (!hasFfmpeg()) return;
    const dir = makeTmp("ol-vid-");
    const mp4 = path.join(dir, "sample.mp4");
    const mk = spawnSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10",
      "-pix_fmt", "yuv420p", mp4,
    ], { encoding: "utf-8", timeout: 20_000 });
    expect(mk.status).toBe(0);

    const meta = inspectVideo(mp4);
    expect(meta.durationSec).toBeGreaterThanOrEqual(1.8);
    expect(meta.width).toBe(320);
    expect(meta.height).toBe(240);

    // Inverted window must fail rather than silently returning 0 frames
    expect(() => extractVideoFrames(mp4, { startSec: 5, endSec: 2 })).toThrow(/Invalid time window/i);
    expect(() => extractVideoFrames(mp4, { endSec: 0 })).toThrow(/Invalid endSec/i);

    const framesRes = extractVideoFrames(mp4, { fps: 2, maxFrames: 4, width: 160, outDir: path.join(dir, "frames") });
    expect(framesRes.frames.length).toBeGreaterThanOrEqual(2);
    expect(framesRes.frames.length).toBeLessThanOrEqual(4);

    // Contact sheet on 2s video with maxFrames=12 must size to actual 4 extracted frames (2x2 -> 320x240), not 4x3 (640x360)
    const sheetRes = extractVideoFrames(mp4, { fps: 2, maxFrames: 12, width: 160, contactSheet: true, outDir: path.join(dir, "sheet") });
    expect(sheetRes.contactSheetPath).toBeTruthy();
    const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", sheetRes.contactSheetPath!], { encoding: "utf-8" });
    expect(probe.stdout.trim()).toBe("320,240");

    const cli = path.resolve("dist/cli.js");
    // --attach before positional <file> must not swallow <file>
    const sessionDir = path.join(dir, "sess");
    fs.mkdirSync(sessionDir, { recursive: true });
    const txPath = path.join(sessionDir, "transcript.json");
    fs.writeFileSync(txPath, JSON.stringify({ items: [] }), "utf-8");
    const flagBeforeFile = spawnSync(
      process.execPath,
      [cli, "media", "video-frames", "--attach", "--contact-sheet", "--fps", "2", "--width", "160", mp4, "--json"],
      { encoding: "utf-8", env: { ...process.env, ONLYLOOPS_SESSION: sessionDir }, timeout: 20_000 },
    );
    expect(flagBeforeFile.status).toBe(0);
    const saved = fs.readFileSync(txPath, "utf-8");
    expect(saved.length).toBeLessThan(1024);
    expect(saved).toContain("file://");
    expect(saved).not.toContain("data:image/");

    // Invalid --detail or missing ONLYLOOPS_SESSION must fail before creating --out directory
    const unusedOut1 = path.join(dir, "never-created-1");
    const badDetail = spawnSync(
      process.execPath,
      [cli, "media", "video-frames", mp4, "--detail", "bogus", "--out", unusedOut1],
      { encoding: "utf-8", timeout: 15_000 },
    );
    expect(badDetail.status).not.toBe(0);
    expect(fs.existsSync(unusedOut1)).toBe(false);

    const unusedOut2 = path.join(dir, "never-created-2");
    const envNoSession = { ...process.env };
    delete envNoSession.ONLYLOOPS_SESSION;
    const missingSess = spawnSync(
      process.execPath,
      [cli, "media", "video-frames", mp4, "--attach", "--out", unusedOut2],
      { encoding: "utf-8", env: envNoSession, timeout: 15_000 },
    );
    expect(missingSess.status).not.toBe(0);
    expect(missingSess.stderr).toContain("--transcript");
    expect(fs.existsSync(unusedOut2)).toBe(false);

    // Inverted window via CLI exits non-zero
    const badWin = spawnSync(
      process.execPath,
      [cli, "media", "video-frames", mp4, "--start", "5", "--end", "2"],
      { encoding: "utf-8", timeout: 15_000 },
    );
    expect(badWin.status).not.toBe(0);
  });

  it("dispatches `onlyloops media` and `onlyloops skill show video-understanding` on the built CLI", () => {
    const cli = path.resolve("dist/cli.js");
    const help = spawnSync(process.execPath, [cli, "media", "--help"], { encoding: "utf-8", timeout: 15_000 });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("video-meta");
    expect(help.stdout).toContain("video-frames");
    expect(help.stdout).toContain("--transcript");

    const show = spawnSync(process.execPath, [cli, "skill", "show", "video-understanding"], { encoding: "utf-8", timeout: 15_000 });
    expect(show.status).toBe(0);
    expect(show.stdout).toContain("# Video Understanding");
    expect(show.stdout).toContain("onlyloops media video-meta");
  });

  it("compresses oversized 4K PNGs with sharp to Codex/Claude limits, preserves alpha, and caches by file mtime/size", async () => {
    clearPreparedImageCache();
    let sharp: (typeof import("sharp"))["default"];
    try {
      sharp = (await import("sharp")).default;
    } catch {
      return;
    }
    const dir = makeTmp("ol-img-prep-");

    // 1. Small 1x1 PNG passes through untouched (no re-encoding)
    const smallRes = await prepareImageBufferForPrompt(TINY_PNG, "image/png");
    expect(smallRes.resized).toBe(false);
    expect(smallRes.reencoded).toBe(false);
    expect(smallRes.preparedBytes).toBe(TINY_PNG.length);

    // 2. Oversized 4K opaque PNG (3840x2160 noisy pattern -> multi-MB PNG)
    const w = 3840;
    const h = 2160;
    const rawRgb = Buffer.allocUnsafe(w * h * 3);
    for (let i = 0; i < rawRgb.length; i += 3) {
      const px = i / 3;
      rawRgb[i] = (px * 37) & 0xff;
      rawRgb[i + 1] = ((px >> 3) * 53) & 0xff;
      rawRgb[i + 2] = ((px >> 6) * 97) & 0xff;
    }
    const bigPng = await sharp(rawRgb, { raw: { width: w, height: h, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer();
    expect(bigPng.length).toBeGreaterThan(2 * 1024 * 1024);

    const prepared = await prepareImageBufferForPrompt(bigPng, "image/png");
    expect(prepared.resized).toBe(true);
    expect(prepared.reencoded).toBe(true);
    expect(prepared.preparedWidth).toBeLessThanOrEqual(1568);
    expect(prepared.preparedHeight).toBeLessThanOrEqual(1568);
    expect(prepared.preparedBytes).toBeLessThanOrEqual(Math.round(1.5 * 1024 * 1024));
    expect(prepared.mimeType).toBe("image/jpeg");

    // Low detail clamps further to <= 1024px and <= 512 KiB
    const preparedLow = await prepareImageBufferForPrompt(bigPng, "image/png", { detail: "low" });
    expect(preparedLow.preparedWidth).toBeLessThanOrEqual(1024);
    expect(preparedLow.preparedBytes).toBeLessThanOrEqual(512 * 1024);

    // 3. Oversized RGBA PNG preserves alpha channel via WebP/PNG
    const alphaPng = await sharp({
      create: { width: 2200, height: 1100, channels: 4, background: { r: 40, g: 120, b: 220, alpha: 0.5 } },
    }).png().toBuffer();
    const alphaRes = await prepareImageBufferForPrompt(alphaPng, "image/png");
    expect(alphaRes.resized).toBe(true);
    expect(alphaRes.preparedWidth).toBeLessThanOrEqual(1568);
    expect(["image/webp", "image/png"]).toContain(alphaRes.mimeType);

    // 4. prepareTranscriptImages populates LRU cache used by resolveLocalImageUrl
    const bigPath = path.join(dir, "4k.png");
    fs.writeFileSync(bigPath, bigPng);
    const fileUrl = pathToFileURL(bigPath).href;
    expect(getCachedPreparedImage(fileUrl)).toBeUndefined();
    await prepareTranscriptImages([
      { type: "message", role: "user", content: [{ type: "input_image", image_url: fileUrl }] },
    ]);
    expect(getPreparedImageCacheStats().entries).toBeGreaterThanOrEqual(1);
    const cachedUrl = getCachedPreparedImage(fileUrl);
    expect(cachedUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(resolveLocalImageUrl(fileUrl).url).toBe(cachedUrl);
    expect(cachedUrl!.length).toBeLessThan(bigPng.length);

    // 5. Real >20 MiB (21+ MiB) local image is accepted by loadImageAsFileReferencePart and compressed under budget
    const rawRgba = Buffer.allocUnsafe(w * h * 4);
    for (let i = 0; i < rawRgba.length; i += 4) {
      const px = i / 4;
      rawRgba[i] = ((px * 73) ^ (px >> 7)) & 0xff;
      rawRgba[i + 1] = ((px * 139) ^ (px >> 5)) & 0xff;
      rawRgba[i + 2] = ((px * 197) ^ (px >> 3)) & 0xff;
      rawRgba[i + 3] = 255;
    }
    const huge21m = await sharp(rawRgba, { raw: { width: w, height: h, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer();
    expect(huge21m.length).toBeGreaterThan(20 * 1024 * 1024);
    const hugePath = path.join(dir, "huge_21m.png");
    fs.writeFileSync(hugePath, huge21m);
    const refPart = loadImageAsFileReferencePart(hugePath);
    expect(refPart.image_url).toBe(pathToFileURL(hugePath).href);
    await prepareTranscriptImages([
      { type: "message", role: "user", content: [refPart] },
    ]);
    const hugeResolved = resolveLocalImageUrl(refPart.image_url);
    expect(hugeResolved.url).toMatch(/^data:image\/(webp|jpeg|png);base64,/);
    expect(hugeResolved.url!.length).toBeLessThan(2.5 * 1024 * 1024);

    // 6. Corrupt >20 MiB PNG (valid signature + garbage) must NOT be cached and must fail with structured error
    const corruptPath = path.join(dir, "corrupt_21m.png");
    const corruptBuf = Buffer.alloc(21 * 1024 * 1024, 0x41);
    TINY_PNG.subarray(0, 12).copy(corruptBuf, 0);
    fs.writeFileSync(corruptPath, corruptBuf);
    const corruptUrl = pathToFileURL(corruptPath).href;
    await prepareTranscriptImages([
      { type: "message", role: "user", content: [{ type: "input_image", image_url: corruptUrl }] },
    ]);
    expect(getCachedPreparedImage(corruptUrl)).toBeUndefined();
    const corruptResolved = resolveLocalImageUrl(corruptUrl);
    expect(corruptResolved.url).toBeUndefined();
    expect(corruptResolved.error).toContain("exceeds max size");

    // 7. Oversized data: URL branch is compressed and cached cleanly
    const bigDataUrl = `data:image/png;base64,${bigPng.toString("base64")}`;
    await prepareTranscriptImages([
      { type: "message", role: "user", content: [{ type: "input_image", image_url: bigDataUrl }] },
    ]);
    const dataCached = getCachedPreparedImage(bigDataUrl);
    expect(dataCached).toMatch(/^data:image\/jpeg;base64,/);
    expect(dataCached!.length).toBeLessThan(bigDataUrl.length);
  });
});
