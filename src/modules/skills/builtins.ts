export interface BuiltinSkillDefinition {
  name: string;
  description: string;
  body: string;
}

export const BUILTIN_SKILLS: readonly BuiltinSkillDefinition[] = [
  {
    name: "video-understanding",
    description: "Inspect local videos via bounded frame sampling, contact sheets, and lightweight file:// transcript attachment (`onlyloops media`).",
    body: `# Video Understanding

Use \`onlyloops media\` to inspect local video files cleanly without bloating \`transcript.json\` with raw base64 payloads.

## Workflow

1. **Inspect metadata first**:
   \`\`\`bash
   onlyloops media video-meta <video_path>
   \`\`\`
   Check duration, resolution, fps, and the suggested overview sampling command.

2. **Start with a sparse overview** (8–12 low-resolution frames, or a single \`--contact-sheet\`):
   \`\`\`bash
   onlyloops media video-frames <video_path> --contact-sheet --attach
   \`\`\`
   - Keep overview sampling at \`<= 0.2\` fps for videos longer than 5 minutes and \`--width 384\`.
   - \`--attach\` appends lightweight \`file://\` \`input_image\` references to \`$ONLYLOOPS_SESSION/transcript.json\` so the next turn sees them without base64 bloat.

3. **Zoom into relevant moments**:
   - For fast action or exact transitions, narrow the window with \`--start <sec> --end <sec> --fps <higher>\`.
   - For small text (code, terminals, HUDs), increase resolution on a short window (\`--width 960 --max-frames 6 --detail high\`).

4. **Keep context clean**:
   - Only attach the frames you need; if you run many rounds of frame inspection, fold old \`input_image\` parts out of \`transcript.json\` once you have transcribed the facts.`,
  },
];
