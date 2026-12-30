/**
 * Minimal zero-dependency QR Code (ISO/IEC 18004) Byte-mode EC-Level-L encoder
 * supporting versions 1..6 (up to 134 UTF-8 bytes) plus UTF-8 half-block
 * terminal rendering.
 */

interface VersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecPerBlock: number;
  blocks: number;
  alignment: readonly number[];
  remainderBits: number;
}

const VERSIONS: readonly VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 19, ecPerBlock: 7, blocks: 1, alignment: [], remainderBits: 0 },
  { version: 2, size: 25, dataCodewords: 34, ecPerBlock: 10, blocks: 1, alignment: [6, 18], remainderBits: 7 },
  { version: 3, size: 29, dataCodewords: 55, ecPerBlock: 15, blocks: 1, alignment: [6, 22], remainderBits: 7 },
  { version: 4, size: 33, dataCodewords: 80, ecPerBlock: 20, blocks: 1, alignment: [6, 26], remainderBits: 7 },
  { version: 5, size: 37, dataCodewords: 108, ecPerBlock: 26, blocks: 1, alignment: [6, 30], remainderBits: 7 },
  { version: 6, size: 41, dataCodewords: 136, ecPerBlock: 18, blocks: 2, alignment: [6, 34], remainderBits: 7 },
];

// GF(256) exp/log tables with primitive polynomial 0x11d.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j++) {
      rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor);
    }
  }
  return rem;
}

function buildCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = spec.dataCodewords * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataCodewords);
  for (let i = 0; i < bits.length / 8; i++) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i * 8 + j]!;
    data[i] = val;
  }
  let padIdx = 0;
  for (let i = bits.length / 8; i < spec.dataCodewords; i++) {
    data[i] = padIdx++ % 2 === 0 ? 0xec : 0x11;
  }

  const blockSize = spec.dataCodewords / spec.blocks;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = data.subarray(b * blockSize, (b + 1) * blockSize);
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
  }

  const out: number[] = [];
  for (let i = 0; i < blockSize; i++) {
    for (const blk of dataBlocks) out.push(blk[i]!);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const blk of ecBlocks) out.push(blk[i]!);
  }
  return Uint8Array.from(out);
}

function formatBits(mask: number): number {
  const data = (0b01 << 3) | mask; // EC Level L = 01
  let rem = data << 10;
  const gen = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= gen << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function drawFinder(grid: number[][], reserved: boolean[][], top: number, left: number): void {
  const n = grid.length;
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || c < 0 || r >= n || c >= n) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const border = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const center = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      grid[r]![c] = inOuter && (border || center) ? 1 : 0;
      reserved[r]![c] = true;
    }
  }
}

function drawAlignment(grid: number[][], reserved: boolean[][], centerR: number, centerC: number): void {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      grid[centerR + dr]![centerC + dc] = dist === 2 || dist === 0 ? 1 : 0;
      reserved[centerR + dr]![centerC + dc] = true;
    }
  }
}

function applyFormat(grid: number[][], mask: number): void {
  const n = grid.length;
  const bits = formatBits(mask);
  for (let i = 0; i < 15; i++) {
    const bit = (bits >>> i) & 1;
    // Left/top copy
    if (i < 6) grid[i]![8] = bit;
    else if (i < 8) grid[i + 1]![8] = bit;
    else grid[n - 15 + i]![8] = bit;
    // Top/right copy
    if (i < 8) grid[8]![n - i - 1] = bit;
    else if (i < 9) grid[8]![15 - i] = bit;
    else grid[8]![15 - i - 1] = bit;
  }
}

function scorePenalty(grid: number[][]): number {
  const n = grid.length;
  let score = 0;
  let dark = 0;
  for (let r = 0; r < n; r++) {
    let runR = 1;
    let runC = 1;
    for (let c = 0; c < n; c++) {
      if (grid[r]![c] === 1) dark++;
      if (c > 0) {
        if (grid[r]![c] === grid[r]![c - 1]) runR++;
        else { if (runR >= 5) score += 3 + (runR - 5); runR = 1; }
        if (grid[c]![r] === grid[c - 1]![r]) runC++;
        else { if (runC >= 5) score += 3 + (runC - 5); runC = 1; }
      }
      if (r + 1 < n && c + 1 < n) {
        const v = grid[r]![c]!;
        if (v === grid[r]![c + 1] && v === grid[r + 1]![c] && v === grid[r + 1]![c + 1]) {
          score += 3;
        }
      }
    }
    if (runR >= 5) score += 3 + (runR - 5);
    if (runC >= 5) score += 3 + (runC - 5);
  }
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

/** Encode a UTF-8 string into a QR Code boolean matrix (`true` = dark module). */
export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSIONS.find((v) => bytes.length + 2 <= v.dataCodewords);
  if (!spec) {
    throw new Error(`QR payload too large (${bytes.length} bytes; max 134 bytes).`);
  }
  const n = spec.size;
  const codewords = buildCodewords(bytes, spec);
  const dataBits: number[] = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) dataBits.push((cw >>> i) & 1);
  }
  for (let i = 0; i < spec.remainderBits; i++) dataBits.push(0);

  const base: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const reserved: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));

  drawFinder(base, reserved, 0, 0);
  drawFinder(base, reserved, 0, n - 7);
  drawFinder(base, reserved, n - 7, 0);

  for (let i = 8; i < n - 8; i++) {
    base[6]![i] = i % 2 === 0 ? 1 : 0;
    reserved[6]![i] = true;
    base[i]![6] = i % 2 === 0 ? 1 : 0;
    reserved[i]![6] = true;
  }

  for (const r of spec.alignment) {
    for (const c of spec.alignment) {
      if ((r === 6 && c === 6) || (r === 6 && c === n - 7) || (r === n - 7 && c === 6)) continue;
      drawAlignment(base, reserved, r, c);
    }
  }

  // Reserve format info strips + dark module.
  for (let i = 0; i < 9; i++) {
    reserved[8]![i] = true;
    reserved[i]![8] = true;
  }
  for (let i = n - 8; i < n; i++) {
    reserved[8]![i] = true;
    reserved[i]![8] = true;
  }
  base[4 * spec.version + 9]![8] = 1;
  reserved[4 * spec.version + 9]![8] = true;

  // Place data bits in zig-zag order.
  let bitIdx = 0;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < n; i++) {
      const r = upward ? n - 1 - i : i;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!reserved[r]![c]) {
          base[r]![c] = bitIdx < dataBits.length ? dataBits[bitIdx++]! : 0;
        }
      }
    }
    upward = !upward;
  }

  let bestGrid = base;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) =>
      row.map((val, c) => (reserved[r]![c] ? val : maskBit(mask, r, c) ? val ^ 1 : val)),
    );
    applyFormat(candidate, mask);
    const score = scorePenalty(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestGrid = candidate;
    }
  }
  return bestGrid.map((row) => row.map((v) => v === 1));
}

/**
 * Render a QR matrix using UTF-8 half-block characters with explicit
 * black-on-white ANSI colors so mobile scanners read it on dark or light terminals.
 */
export function renderTerminalQr(text: string, quietZone = 2): string {
  const matrix = encodeQrMatrix(text);
  const size = matrix.length + quietZone * 2;
  const darkAt = (r: number, c: number): boolean => {
    const mr = r - quietZone;
    const mc = c - quietZone;
    if (mr < 0 || mc < 0 || mr >= matrix.length || mc >= matrix.length) return false;
    return matrix[mr]![mc]!;
  };
  const lines: string[] = [];
  for (let r = 0; r < size; r += 2) {
    let row = "\x1b[47m\x1b[30m";
    for (let c = 0; c < size; c++) {
      const top = darkAt(r, c);
      const bot = r + 1 < size ? darkAt(r + 1, c) : false;
      if (top && bot) row += "█";
      else if (top) row += "▀";
      else if (bot) row += "▄";
      else row += " ";
    }
    row += "\x1b[0m";
    lines.push(row);
  }
  return lines.join("\n");
}
