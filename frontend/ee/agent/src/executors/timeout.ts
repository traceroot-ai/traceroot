/**
 * The longest delay a Node timer honours. setTimeout clamps anything above it
 * (and anything below 1 ms) to 1 ms, so a larger delay fires at once.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** The longest command timeout, in seconds, that a Node timer can wait out. */
export const MAX_TIMEOUT_SECONDS = MAX_TIMER_MS / 1000;

/**
 * Normalize a command timeout given in seconds.
 *
 * `undefined`, 0, a negative number and a non-finite number all mean "no
 * timeout given": the result is undefined, and the executor applies its own
 * default. A timeout too long for a Node timer is capped at the longest one.
 */
export function normalizeTimeoutSeconds(timeout: number | undefined): number | undefined {
  if (timeout === undefined || !Number.isFinite(timeout) || timeout <= 0) return undefined;
  return Math.min(timeout, MAX_TIMEOUT_SECONDS);
}

/** {@link normalizeTimeoutSeconds}, as a setTimeout delay in milliseconds. */
export function timeoutMs(timeout: number | undefined): number | undefined {
  const seconds = normalizeTimeoutSeconds(timeout);
  return seconds === undefined ? undefined : Math.min(seconds * 1000, MAX_TIMER_MS);
}
