/** Strip control characters (including newlines) before embedding free-form
 * text in a single-line `#`/`//` comment so it cannot break onto a new line. */
export function stripControlChars(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, "");
}

/** Render as a double-quoted Python string literal, escaping backslashes,
 * quotes, and control characters so the literal preserves the exact identifier
 * value while staying single-line and syntactically valid Python. */
export function pyStringLiteral(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/g,
      (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`,
    );
  return `"${escaped}"`;
}

/** Render as a double-quoted TS/JS string literal. `JSON.stringify` escapes
 * quotes, backslashes, and control characters while preserving the exact value. */
export function tsStringLiteral(value: string): string {
  return JSON.stringify(value);
}
