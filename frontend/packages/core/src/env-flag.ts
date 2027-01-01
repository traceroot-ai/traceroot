/** The spellings an on/off switch in the environment reads as on. */
export const TRUTHY_ENV_VALUES: readonly string[] = ["true", "1", "yes", "on"];

/** Trimmed and case-insensitive; anything else, unset included, is not on. */
export function isTruthyEnvValue(value: string | undefined): boolean {
  return TRUTHY_ENV_VALUES.includes((value ?? "").trim().toLowerCase());
}

/** A positive integer setting, or `fallback` when it is unset, blank or not one. */
export function positiveIntEnv(value: string | undefined, fallback: number): number {
  const parsed = Number((value ?? "").trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
