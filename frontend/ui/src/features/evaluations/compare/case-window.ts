import type { Range } from "@tanstack/react-virtual";

/**
 * The comparison table draws only the case groups near the screen. A case group is a line
 * per run, so its height grows with the runs compared; these are the window's measures.
 */

/** A first guess at one line's height, until a group is drawn and measured. */
export const LINE_HEIGHT_ESTIMATE = 24;

/** About how many lines the window draws past each edge of the screen. */
const OVERSCAN_LINES = 20;

/** A case group's height before it is measured. */
export const groupHeightEstimate = (runs: number) => Math.max(1, runs) * LINE_HEIGHT_ESTIMATE;

/** How many case groups the window draws past each edge of the screen: about
 *  `OVERSCAN_LINES` lines' worth, and always at least one, so moving focus to the next
 *  case finds it drawn. */
export const overscanFor = (runs: number) => Math.max(1, Math.ceil(OVERSCAN_LINES / runs));

/**
 * The case groups the window draws, by index, in table order: those on screen and
 * `overscan` more past each edge, plus `kept`, cases that stay drawn wherever the table
 * scrolls (the case open in the trace panel, the case holding focus).
 */
export function windowIndexes(range: Range, kept: readonly number[]): number[] {
  const first = Math.max(range.startIndex - range.overscan, 0);
  const last = Math.min(range.endIndex + range.overscan, range.count - 1);
  const drawn = new Set<number>();
  for (let i = first; i <= last; i += 1) drawn.add(i);
  for (const i of kept) if (i >= 0 && i < range.count) drawn.add(i);
  return [...drawn].sort((a, b) => a - b);
}
