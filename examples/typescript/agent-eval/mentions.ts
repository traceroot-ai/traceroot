/**
 * True if `text` contains the number `value`.
 *
 * Tolerates formatting: thousands separators are stripped, and trailing-zero
 * differences match (1136.7, 1136.70, "$1,136.70" all match 1136.70).
 */
export function mentions(text: string, value: number): boolean {
  // Match whole amounts before removing commas so "495.20,378.90" stays two prices.
  const tokens = String(text).match(/-?(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?/g) ?? [];
  return tokens.some((token) => Math.abs(parseFloat(token.replace(/,/g, '')) - value) < 1e-6);
}
