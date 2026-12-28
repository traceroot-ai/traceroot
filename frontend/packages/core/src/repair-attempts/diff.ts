/**
 * A unified diff of one text file, for showing a repair candidate to a person.
 * The diff is a view: the candidate manifest (file bytes and digests) is what
 * is verified and published, never this text.
 *
 * Lines are compared with Myers' algorithm. Past a size or edit-distance bound,
 * the file is shown as removed and re-added whole, which is still a correct
 * diff, only a longer one. Pure: no I/O.
 */

/** Context lines around each change, as `git diff` shows by default. */
const CONTEXT = 3;
/** Above this many lines on both sides together, or this many edits, a file is shown whole. */
const MAX_LINES = 20_000;
const MAX_EDITS = 2_000;

type Op = { kind: " " | "-" | "+"; line: string };

function splitLines(text: string): { lines: string[]; endsWithNewline: boolean } {
  if (text === "") return { lines: [], endsWithNewline: true };
  const endsWithNewline = text.endsWith("\n");
  const lines = (endsWithNewline ? text.slice(0, -1) : text).split("\n");
  return { lines, endsWithNewline };
}

/** The shortest edit script from `a` to `b`, or null past the bounds. */
function myers(a: readonly string[], b: readonly string[]): Op[] | null {
  const n = a.length;
  const m = b.length;
  if (n + m > MAX_LINES) return null;
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
          ? v[offset + k + 1]
          : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      next[offset + k] = x;
      if (x >= n && y >= m) {
        trace.push(next);
        return backtrack(trace, a, b, offset, d);
      }
    }
    v = next;
  }
  return null;
}

function backtrack(
  trace: Int32Array[],
  a: readonly string[],
  b: readonly string[],
  offset: number,
  depth: number,
): Op[] {
  const ops: Op[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = depth; d > 0; d -= 1) {
    const v = trace[d];
    const k = x - y;
    const down = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]);
    const prevK = down ? k + 1 : k - 1;
    const prevX = v[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ kind: " ", line: a[x - 1] });
      x -= 1;
      y -= 1;
    }
    if (down) ops.push({ kind: "+", line: b[y - 1] });
    else ops.push({ kind: "-", line: a[x - 1] });
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push({ kind: " ", line: a[x - 1] });
    x -= 1;
    y -= 1;
  }
  return ops.reverse();
}

function wholeFile(a: readonly string[], b: readonly string[]): Op[] {
  return [
    ...a.map((line) => ({ kind: "-" as const, line })),
    ...b.map((line) => ({ kind: "+" as const, line })),
  ];
}

const range = (start: number, count: number) =>
  count === 1 ? `${start}` : `${count === 0 ? start - 1 : start},${count}`;

/**
 * The unified diff of one file from `before` to `after`, with `git diff`'s
 * headers. `null` on one side is a file that does not exist there (added or
 * deleted). An unchanged file gives an empty string.
 */
export function unifiedFileDiff(path: string, before: string | null, after: string | null): string {
  if (before === after) return "";
  const a = splitLines(before ?? "");
  const b = splitLines(after ?? "");
  // A last line with and without its newline differs, as in git: compare with a marker.
  const keys = (side: { lines: string[]; endsWithNewline: boolean }) =>
    side.endsWithNewline
      ? side.lines
      : side.lines.map((l, i, all) => (i === all.length - 1 ? `${l}\0` : l));
  const ops = (myers(keys(a), keys(b)) ?? wholeFile(keys(a), keys(b))).map((op) => ({
    kind: op.kind,
    line: op.line.endsWith("\0") ? op.line.slice(0, -1) : op.line,
    noNewline: op.line.endsWith("\0"),
  }));
  const header = [
    `diff --git a/${path} b/${path}`,
    ...(before === null ? ["new file mode 100644"] : []),
    ...(after === null ? ["deleted file mode 100644"] : []),
    `--- ${before === null ? "/dev/null" : `a/${path}`}`,
    `+++ ${after === null ? "/dev/null" : `b/${path}`}`,
  ];

  // Line numbers before each op, then hunks of changes with their context.
  const changed = ops.map((op) => op.kind !== " ");
  const out: string[] = [];
  let i = 0;
  let aLine = 1;
  let bLine = 1;
  const positions = ops.map((op) => {
    const at = { a: aLine, b: bLine };
    if (op.kind !== "+") aLine += 1;
    if (op.kind !== "-") bLine += 1;
    return at;
  });
  while (i < ops.length) {
    if (!changed[i]) {
      i += 1;
      continue;
    }
    let start = Math.max(0, i - CONTEXT);
    let end = i;
    // Extend while another change is within twice the context.
    for (;;) {
      while (end < ops.length && changed[end]) end += 1;
      let next = end;
      while (next < ops.length && !changed[next] && next - end < 2 * CONTEXT) next += 1;
      if (next < ops.length && changed[next]) {
        end = next;
        continue;
      }
      break;
    }
    const stop = Math.min(ops.length, end + CONTEXT);
    start = Math.max(0, start);
    const slice = ops.slice(start, stop);
    const aCount = slice.filter((op) => op.kind !== "+").length;
    const bCount = slice.filter((op) => op.kind !== "-").length;
    out.push(`@@ -${range(positions[start].a, aCount)} +${range(positions[start].b, bCount)} @@`);
    for (let j = start; j < stop; j += 1) {
      out.push(`${ops[j].kind}${ops[j].line}`);
      // The last line of a side without a final newline is marked, as git does.
      if (ops[j].noNewline) out.push("\\ No newline at end of file");
    }
    i = stop;
  }
  return `${[...header, ...out].join("\n")}\n`;
}
