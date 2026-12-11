/**
 * Fit a JSON result into a character budget without breaking it.
 *
 * A result cut mid-string is not JSON any more: a model has to guess where the
 * data stopped, and a client cannot parse it. Instead the value is shrunk
 * structurally until its encoding fits:
 *
 * 1. every string longer than the per-value cap is cut, ending in a marker
 *    that says how many characters went;
 * 2. while still too long, the largest array with more than one item loses
 *    items from its tail, and `_truncated` at the root records how many went
 *    from which path;
 * 3. when no array can shrink, the string cap halves and the steps repeat.
 *
 * The output always parses, and `_hint` says how to ask for less. When items
 * were dropped, a `next_cursor` would page past them, so it is withheld (set to
 * null) and the hint says to call the same page again with a smaller limit.
 */

/** Strings longer than this are cut first, whatever the budget. */
export const DEFAULT_MAX_VALUE_CHARS = 10_000;

/** Added to the hint when a page lost items and its cursor was withheld. */
export const CURSOR_WITHHELD =
  "Items were dropped from this page, so next_cursor is withheld: following it would skip " +
  "them. Call this page again with a smaller limit.";

/** The string cap never goes below this; a value cut further says nothing. */
const MIN_VALUE_CHARS = 200;

/** The fitted result. `value` is what `text` encodes. */
export interface FittedResult {
  value: unknown;
  text: string;
  truncated: boolean;
}

export interface FitOptions {
  /** Per-string cap applied before anything is dropped. */
  maxValueChars?: number;
  /** Says how to ask for less; stored as `_hint` when anything was cut. */
  hint?: string;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Encode `value`, shrinking it as described above when it is longer than `limit`. */
export function fitToBudget(value: unknown, limit: number, options: FitOptions = {}): FittedResult {
  const text = JSON.stringify(value) ?? "null";
  if (text.length <= limit) {
    return { value, text, truncated: false };
  }
  const hint = options.hint ?? "Narrow the request and call again.";
  // A fresh copy to cut, from the encoding (results are JSON from the API).
  let root = JSON.parse(text) as Json;
  // A list at the root has no place for markers, so it moves under `items`.
  if (Array.isArray(root)) {
    root = { items: root };
  }
  const dropped: Record<string, number> = {};
  const finish = (): FittedResult => {
    const anyDropped = Object.keys(dropped).length > 0;
    const withheld = anyDropped && isObject(root) && root.next_cursor != null;
    const fitted = isObject(root)
      ? {
          ...root,
          ...(withheld ? { next_cursor: null } : {}),
          ...(anyDropped ? { _truncated: dropped } : {}),
          _hint: withheld ? `${hint} ${CURSOR_WITHHELD}` : hint,
        }
      : root;
    return { value: fitted, text: JSON.stringify(fitted), truncated: true };
  };

  let cap = Math.max(options.maxValueChars ?? DEFAULT_MAX_VALUE_CHARS, MIN_VALUE_CHARS);
  // What the previous pass cut, by the string it left. Only that pass's output
  // is looked up, so a field whose text equals another field's cut string is
  // never mistaken for it within the pass that produced the cut.
  let originals: CutOriginals = new Map();
  const capAll = () => {
    const next: CutOriginals = new Map();
    root = capStrings(root, cap, originals, next);
    originals = next;
  };
  capAll();
  // Each round either drops array items or halves the cap, so it terminates;
  // the bound is a guard, not the expected exit.
  for (let round = 0; round < 200; round++) {
    const attempt = finish();
    if (attempt.text.length <= limit) {
      return attempt;
    }
    const overflow = attempt.text.length - limit;
    const largest = largestArray(root);
    if (largest) {
      // The attempt already carries the markers; a new path adds its own entry.
      const entry = largest.path in dropped ? 0 : JSON.stringify(largest.path).length + 8;
      const removed = dropTail(largest, overflow + entry);
      dropped[largest.path] = (dropped[largest.path] ?? 0) + removed;
      continue;
    }
    if (cap > MIN_VALUE_CHARS) {
      cap = Math.max(Math.floor(cap / 2), MIN_VALUE_CHARS);
      capAll();
      continue;
    }
    break;
  }
  // Nothing left to shrink structurally (a huge object of short fields): say so
  // rather than return a partial object.
  const stub = {
    _truncated: true,
    _hint: `The result (${text.length} characters) was too large to return even in part. ${hint}`,
  };
  const stubText = JSON.stringify(stub);
  if (stubText.length <= limit) {
    return { value: stub, text: stubText, truncated: true };
  }
  const minimal = { _truncated: true };
  return { value: minimal, text: JSON.stringify(minimal), truncated: true };
}

function isObject(value: unknown): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Each string `capStrings` produced, mapped to the string it was cut from. */
type CutOriginals = Map<string, string>;

/**
 * Cut every string longer than `cap`, keys untouched.
 *
 * When the cap halves, a string the previous pass cut is cut again from its
 * original, found in `previous`, so the marker counts every character that
 * went rather than only those cut from the shorter string that pass left.
 * Every cut string is re-cut on each pass, so all of them are in `previous`;
 * an uncut string is no longer than the previous cap, and a cut one is longer
 * (the marker alone adds 20 characters), so the two never collide. Two cuts
 * that leave the same string share their kept text and their original length,
 * so either original gives the same result. Each cut made now goes in `next`.
 */
function capStrings(value: Json, cap: number, previous: CutOriginals, next: CutOriginals): Json {
  if (typeof value === "string") {
    const source = previous.get(value) ?? value;
    if (source.length <= cap) return value;
    // Never end on the first half of a surrogate pair: a lone surrogate is not
    // valid UTF-16 text, and strict clients refuse it.
    const end = /[\uD800-\uDBFF]/.test(source[cap - 1] ?? "") ? cap - 1 : cap;
    const cut = `${source.slice(0, end)}…[truncated ${source.length - end} chars]`;
    next.set(cut, source);
    return cut;
  }
  if (Array.isArray(value)) {
    return value.map((item) => capStrings(item, cap, previous, next));
  }
  if (isObject(value)) {
    const out: { [key: string]: Json } = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = capStrings(item, cap, previous, next);
    }
    return out;
  }
  return value;
}

interface ArrayAt {
  path: string;
  array: Json[];
  /** Encoded length of each item. */
  sizes: number[];
  size: number;
}

/** The largest array (by encoded length) that still has more than one item. */
function largestArray(root: Json): ArrayAt | undefined {
  let best: ArrayAt | undefined;
  const visit = (value: Json, path: string): number => {
    if (Array.isArray(value)) {
      const sizes = value.map((item, index) => visit(item, `${path}[${index}]`));
      const size = 2 + sizes.reduce((sum, n) => sum + n, 0) + Math.max(value.length - 1, 0);
      if (value.length > 1 && (!best || size > best.size)) {
        best = { path, array: value, sizes, size };
      }
      return size;
    }
    if (isObject(value)) {
      const entries = Object.entries(value);
      let size = 2 + Math.max(entries.length - 1, 0);
      for (const [key, item] of entries) {
        size += JSON.stringify(key).length + 1 + visit(item, path === "" ? key : `${path}.${key}`);
      }
      return size;
    }
    return JSON.stringify(value).length;
  };
  visit(root, "");
  return best;
}

/** Remove tail items worth at least `chars`, keeping the first; returns how many went. */
function dropTail(target: ArrayAt, chars: number): number {
  let removed = 0;
  let freed = 0;
  while (target.array.length > 1 && freed < chars) {
    target.array.pop();
    // The item and the comma before it.
    freed += target.sizes[target.array.length]! + 1;
    removed++;
  }
  return removed;
}
