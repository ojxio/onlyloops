import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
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

  it("resolves file:// input_image parts dynamically across wire formats and degrades on missing files", () => {
    const dir = makeTmp("ol-img-ref-");
    const pngPath = path.join(dir, "tiny.png");
    // 1x1 transparent PNG
    fs.writeFileSync(
      pngPath,
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"),
    );
    const fileUrl = pathToFileURL(pngPath).href;
    const missingUrl = pathToFileURL(path.join(dir, "deleted.png")).href;

    const respParts = serializeResponsesMessageContent("user", [
      { type: "input_text", text: "look" },
      { type: "input_image", image_url: fileUrl, detail: "low" },
      { type: "input_image", image_url: missingUrl },
    ]) as Array<Record<string, unknown>>;
    expect(respParts[1]).toMatchObject({ type: "input_image", detail: "low" });
    expect(String(respParts[1]!.image_url)).toMatch(/^data:image\/png;base64,/);
    expect(respParts[2]).toEqual({ type: "input_text", text: "[image unavailable: deleted.png]" });

    const chatMsgs = transcriptToChatMessages("sys", [
      { type: "message", role: "user", content: [{ type: "input_image", image_url: fileUrl }] },
    ]);
    const chatParts = chatMsgs[1]!.content as Array<Record<string, unknown>>;
    expect((chatParts[0]!.image_url as { url: string }).url).toMatch(/^data:image\/png;base64,/);

    const anthMsgs = transcriptToAnthropicMessages([
      { type: "message", role: "user", content: [{ type: "input_image", image_url: fileUrl }, { type: "input_image", image_url: missingUrl }] },
    ]);
    const anthBlocks = anthMsgs[0]!.content as Array<Record<string, unknown>>;
    expect(anthBlocks[0]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png" } });
    expect(anthBlocks[1]).toEqual({ type: "text", text: "[image unavailable: deleted.png]" });

    const gemBody = buildGeminiRequestBody({
      model: "gemini-2.5-pro",
      systemPrompt: "sys",
      items: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: fileUrl }, { type: "input_image", image_url: missingUrl }] }],
      tools: [],
    });
    const gemParts = ((gemBody.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!).parts;
    expect(gemParts[0]).toMatchObject({ inlineData: { mimeType: "image/png" } });
    expect(gemParts[1]).toEqual({ text: "[image unavailable: deleted.png]" });
  });

  it("inspects a synthetic MP4, extracts frames + contact sheet, and attaches lightweight file:// refs", () => {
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

    const framesRes = extractVideoFrames(mp4, { fps: 2, maxFrames: 4, width: 160, outDir: path.join(dir, "frames") });
    expect(framesRes.frames.length).toBeGreaterThanOrEqual(2);
    expect(framesRes.frames.length).toBeLessThanOrEqual(4);

    const sheetRes = extractVideoFrames(mp4, { fps: 2, maxFrames: 4, width: 160, contactSheet: true, outDir: path.join(dir, "sheet") });
    expect(sheetRes.contactSheetPath).toBeTruthy();
    expect(fs.existsSync(sheetRes.contactSheetPath!)).toBe(true);

    const transcriptPath = path.join(dir, "transcript.json");
    fs.writeFileSync(transcriptPath, JSON.stringify({ items: [] }), "utf-8");
    const attached = attachImagesToTranscript(transcriptPath, [sheetRes.contactSheetPath!], { detail: "low" });
    expect(attached.attached).toHaveLength(1);
    const saved = fs.readFileSync(transcriptPath, "utf-8");
    expect(saved.length).toBeLessThan(1024);
    expect(saved).toContain("file://");
    expect(saved).not.toContain("data:image/");
  });

  it("dispatches `onlyloops media` and `onlyloops skill show video-understanding` on the built CLI", () => {
    const cli = path.resolve("dist/cli.js");
    const help = spawnSync(process.execPath, [cli, "media", "--help"], { encoding: "utf-8", timeout: 15_000 });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("video-meta");
    expect(help.stdout).toContain("video-frames");
    expect(help.stdout).toContain("--contact-sheet");

    const show = spawnSync(process.execPath, [cli, "skill", "show", "video-understanding"], { encoding: "utf-8", timeout: 15_000 });
    expect(show.status).toBe(0);
    expect(show.stdout).toContain("# Video Understanding");
    expect(show.stdout).toContain("onlyloops media video-meta");
  });
});
