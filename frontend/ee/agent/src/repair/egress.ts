/**
 * Which repositories may get a candidate, given what the sandbox's network
 * reaches.
 *
 * The sandbox tree leaves out the healthy dataset and the reviewed baseline,
 * but that hides them only from a sandbox without a network. GitHub is
 * reachable from a repair sandbox on every planned provider tier: Docker's
 * default network is open, and Daytona's essential services, which no
 * organisation rule removes, include github.com. A controller with bash could
 * then download a public repository's expected values and write code that
 * matches them, and the healthy gate would pass.
 *
 * So a real repository gets no candidate until the sandbox's egress excludes
 * GitHub. Today only Docker with networking off does (tests). The deployment's
 * own synthetic fixture repositories, named by GitHub repository id in
 * REPAIR_FIXTURE_REPOSITORY_IDS, may run anyway: their expected values are
 * TraceRoot's own test data. Checked before any sandbox or model call.
 */
import type { RepairSandboxProfile } from "../executors/repair-profile.js";

export const REPAIR_FIXTURE_REPOSITORIES_ENV = "REPAIR_FIXTURE_REPOSITORY_IDS";

/**
 * The deployment's synthetic fixture repositories: comma-separated GitHub
 * repository ids, kept as their digits so a long id never rounds to another.
 */
export function repairFixtureRepositoryIds(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const ids = new Set<string>();
  for (const part of (env[REPAIR_FIXTURE_REPOSITORIES_ENV] ?? "").split(",")) {
    const text = part.trim();
    if (/^[1-9][0-9]{0,15}$/.test(text)) ids.add(text);
  }
  return ids;
}

/**
 * True only when nothing in the sandbox can reach GitHub: Docker with
 * networking off. Daytona's essential services always include GitHub, and
 * Docker's open network reaches everything.
 */
export function sandboxEgressExcludesGithub(
  provider: string,
  profile: Pick<RepairSandboxProfile, "network">,
): boolean {
  return provider === "docker" && profile.network === "none";
}

/** Why this repository may not get a candidate on this sandbox network, or null. */
export function candidateEgressProblem(params: {
  provider: string;
  network: RepairSandboxProfile["network"];
  repositoryId: number;
  env?: NodeJS.ProcessEnv;
}): { reason: "egress_unrestricted"; detail: string } | null {
  if (sandboxEgressExcludesGithub(params.provider, { network: params.network })) return null;
  if (repairFixtureRepositoryIds(params.env).has(String(params.repositoryId))) return null;
  return {
    reason: "egress_unrestricted",
    detail:
      "The repair sandbox can reach GitHub, where this repository's expected values can be read; a real repository gets a candidate only once the sandbox's egress excludes GitHub",
  };
}
