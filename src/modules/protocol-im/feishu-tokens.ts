/** Platform separators, including zero-width characters inserted around mentions. */
export function trimMentionPrefix(text: string) {
  let i = 0;
  while (i < text.length && (!text[i]!.trim() || "\u200b\u200c\u200d\u200e\u200f\u2060".includes(text[i]!))) i++;
  return text.slice(i);
}

export function mentionBoundary(rest: string) {
  return !rest || !rest[0]!.trim() || ",.;:!?，。；：！？)）]】/\u200b\u200c\u200d\u200e\u200f\u2060".includes(rest[0]!);
}

export function mentionKey(text: string, offset = 0) {
  const prefix = "@_user_";
  if (!text.startsWith(prefix, offset)) return;
  let end = offset + prefix.length;
  while (end < text.length && text[end]! >= "0" && text[end]! <= "9") end++;
  if (end > offset + prefix.length) return text.slice(offset, end);
}

export function startsWithToken(text: string, name: string) {
  return text === name || (text.startsWith(name) && !text[name.length]?.trim());
}
