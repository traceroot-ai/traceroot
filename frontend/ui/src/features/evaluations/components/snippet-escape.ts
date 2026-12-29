/** Strip control characters (including newlines) before embedding free-form
 * text in a source snippet — they have no legitimate reason to appear in a
 * one-line string literal and would otherwise break the snippet across lines. */
export function stripControlChars(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, "");
}

/** Render as a double-quoted Python string literal. Dataset and project names are
 * free-form, so values containing `"` or `\` must be escaped or the generated
 * snippet is invalid Python or breaks out of the string literal. */
export function pyStringLiteral(value: string): string {
  const escaped = stripControlChars(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/** Render as a double-quoted TS/JS string literal. `JSON.stringify` already
 * produces a valid, fully-escaped double-quoted JS string literal. */
export function tsStringLiteral(value: string): string {
  return JSON.stringify(stripControlChars(value));
}
