/**
 * Return the largest prefix length <= `len` that does not end with an incomplete
 * valid UTF-8 multi-byte sequence. Invalid byte sequences (e.g. stray continuation
 * bytes or 0xF8..0xFF) are NOT held back so they can be decoded without stalling.
 */
export function trimIncompleteUtf8(buf: Buffer, len: number): number {
  if (len <= 0) return 0;
  let back = 0;
  while (back < 3 && len - 1 - back >= 0 && (buf[len - 1 - back]! & 0xc0) === 0x80) back++;
  const leadIdx = len - 1 - back;
  if (leadIdx < 0) return len;
  const exp = expectedUtf8Width(buf[leadIdx]!);
  return exp > 1 && back + 1 < exp ? leadIdx : len;
}

export function expectedUtf8Width(firstByte: number): number {
  if ((firstByte & 0x80) === 0) return 1;
  if ((firstByte & 0xe0) === 0xc0) return 2;
  if ((firstByte & 0xf0) === 0xe0) return 3;
  if ((firstByte & 0xf8) === 0xf0) return 4;
  return 1;
}
