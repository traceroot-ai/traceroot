/**
 * How many runs one comparison holds. Every run compared is a full read of its results, and
 * the table draws a line for it in every case, all at once, so the page's work grows with
 * runs times cases, all of it on the browser's main thread. Each way into a comparison stops
 * at this number: the runs list's Compare, the comparison's Add runs, and a link naming more.
 */
export const MAX_COMPARED_RUNS = 10;

/** Where a run would join a comparison that holds the most it can. */
export const FULL_COMPARISON_TEXT = `Up to ${MAX_COMPARED_RUNS} runs can be compared at once. Remove one to add another.`;

/** The runs a link naming more than a comparison holds compares instead: the first ones it
 *  names, its baseline among them, in the link's order. */
export function runsWithinLimit(runIds: readonly string[], baselineId: string | null): string[] {
  const hasBaseline = baselineId !== null && runIds.includes(baselineId);
  const kept = new Set(
    runIds.filter((id) => id !== baselineId).slice(0, MAX_COMPARED_RUNS - (hasBaseline ? 1 : 0)),
  );
  if (hasBaseline) kept.add(baselineId);
  return runIds.filter((id) => kept.has(id));
}
