/**
 * Keys of a Loop's signals. Every finding a Loop records becomes a hit of the
 * Loop's hidden detector (owner "loop"), so every signal it creates carries
 * `detectorId` and the signal's provenance needs no column of its own. Pure:
 * safe in the browser.
 */

/**
 * What a Loop signal's group key starts with. The same text as the hidden
 * detector's name prefix, but a separate thing: one names a detector, the
 * other keys a signal.
 */
export const LOOP_GROUP_KEY_PREFIX = "loop:";

/**
 * A Loop signal's group key: its finding key behind LOOP_GROUP_KEY_PREFIX. A run lists
 * the finding keys it recorded, so the key links a signal to the runs that found it.
 *
 * The runner's contract (the signal panel's "Seen in N runs" reads it):
 * - Every signal a Loop creates has this group key, built from the finding's key.
 *   A signal without one is linked to no run.
 * - Every run that records finding X, or re-confirms an existing X, lists X once in
 *   `LoopRun.findingKeys` (no duplicates, so the run count is the number of runs).
 * - A merged signal keeps its group key: `mergeSignals` (ee/signals/edits.ts) only
 *   sets `mergedIntoId` on the source row, and the partial unique index on
 *   (project_id, detector_id, group_key) stops a new row taking the key. So when the
 *   runner finds X's signal with `mergedIntoId` set, it follows `mergedIntoId` to the
 *   live signal and adds the hit there, and still lists X in the run's findingKeys.
 *   Runs are matched to a signal by its own key only, so the target's panel lists
 *   the runs of its own key, not those of the keys merged into it.
 */
export function loopSignalGroupKey(findingKey: string): string {
  return `${LOOP_GROUP_KEY_PREFIX}${findingKey}`;
}

/** The finding key inside a Loop signal's group key; null for any other signal. */
export function findingKeyOfGroupKey(groupKey: string | null): string | null {
  return groupKey?.startsWith(LOOP_GROUP_KEY_PREFIX)
    ? groupKey.slice(LOOP_GROUP_KEY_PREFIX.length) || null
    : null;
}
