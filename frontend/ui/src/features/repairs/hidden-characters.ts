/**
 * Characters that change how text reads without being seen: every Unicode format
 * character (category Cf), which covers the bidirectional embeddings, overrides,
 * isolates and marks, the zero-width characters, the byte order mark, the soft
 * hyphen and the invisible tag characters, plus the line and paragraph separators.
 * A diff a member approves shows each one as its code point instead, so the browser
 * cannot reorder or hide code (the "Trojan Source" pattern).
 */
const HIDDEN = /[\p{Cf}\u2028\u2029]/gu;

/** How many hidden characters the text holds. */
export function countHiddenCharacters(text: string): number {
  return text.match(HIDDEN)?.length ?? 0;
}

/** `U+202E`, `U+E0041`: a character's code point as people write it. */
const codePointOf = (char: string) =>
  `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

/** The text in order: visible runs (`codePoint: null`) and each hidden character alone. */
export function splitHiddenCharacters(text: string): { text: string; codePoint: string | null }[] {
  const parts: { text: string; codePoint: string | null }[] = [];
  let at = 0;
  for (const match of text.matchAll(HIDDEN)) {
    if (match.index > at) parts.push({ text: text.slice(at, match.index), codePoint: null });
    parts.push({ text: match[0], codePoint: codePointOf(match[0]) });
    at = match.index + match[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), codePoint: null });
  return parts;
}

/** The text as plain text with each hidden character written `<U+202E>`, for labels and titles. */
export function showHiddenCharacters(text: string): string {
  return splitHiddenCharacters(text)
    .map((part) => (part.codePoint === null ? part.text : `<${part.codePoint}>`))
    .join("");
}
