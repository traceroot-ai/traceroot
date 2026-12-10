/**
 * The rollout switch for repair attempts. Every route or job that gives an attempt
 * authority (start, advance, approve, publish) checks it; reading an attempt never
 * does, so turning repairs off keeps every attempt readable.
 *
 * Two variables, both required: REPAIR_ATTEMPTS_ENABLED turns repairs on for the
 * deployment ("true", "1", "yes" or "on"), and REPAIR_ATTEMPTS_PROJECT_IDS lists the
 * projects allowed to use them, comma-separated. An empty list allows no project:
 * repairs are enabled deliberately, project by project.
 */

const TRUTHY = ["true", "1", "yes", "on"];

export interface RepairRolloutEnv {
  REPAIR_ATTEMPTS_ENABLED?: string;
  REPAIR_ATTEMPTS_PROJECT_IDS?: string;
}

/** The projects on the allowlist, without blanks. */
export function repairAttemptProjectAllowlist(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
}

/**
 * Whether the deployment switch is on, whatever the allowlist says. The one reader
 * of `REPAIR_ATTEMPTS_ENABLED`, for every service. Read at call time.
 */
export function repairAttemptsSwitchedOn(
  env: Pick<RepairRolloutEnv, "REPAIR_ATTEMPTS_ENABLED"> = process.env as RepairRolloutEnv,
): boolean {
  return TRUTHY.includes((env.REPAIR_ATTEMPTS_ENABLED ?? "").trim().toLowerCase());
}

/** Whether repairs may act for `projectId` in this deployment. Read at call time. */
export function repairAttemptsEnabledFor(
  projectId: string,
  env: RepairRolloutEnv = process.env as RepairRolloutEnv,
): boolean {
  if (!repairAttemptsSwitchedOn(env)) return false;
  return repairAttemptProjectAllowlist(env.REPAIR_ATTEMPTS_PROJECT_IDS).has(projectId);
}
