/**
 * The status of a published repair's required CI check, as the agent service reads
 * it from GitHub and the web app shows it.
 *
 * The check is bound at job level: workflow runs on the pull request's head commit,
 * kept only when their workflow (path and id) and event (`pull_request`) are the
 * recorded ones; in each, the job with the recorded name from the run's newest
 * attempt; and the check run that job points at (`check_run_url`). A check run
 * nothing points at, such as one created through the API with a job's token, is
 * never bound. Every bound run must succeed.
 *
 * `green` is the only "passing" answer: the bound runs all passed on the commit
 * that is still the pull request's head, the check is required by a repository
 * ruleset, the base the runs used still checks out to the attempt's pins, and no
 * other pull request comes from the attempt's branch. Everything else, including
 * a requirement TraceRoot cannot verify and a status it cannot read, is never
 * green.
 */
import { z } from "zod";
import { GitShaSchema, IdSchema, RepairReasonCodeSchema } from "./contracts.ts";
import { REPAIR_AGENT_PROTOCOL } from "./reproduction.ts";

export const REPAIR_CI_STATUS_OPERATION = "ci_status";

/** GitHub Actions' app id, as rulesets name it in `integration_id`. */
export const GITHUB_ACTIONS_APP_ID = 15368;

/**
 * - `passed`: at least one bound run, and every bound job succeeded.
 * - `pending`: a bound run or its job has not finished, and none failed.
 * - `failed`: a bound job failed, timed out or was cancelled.
 * - `blocked`: a bound job cannot pass without someone acting (it waits for an
 *   approval to run, was skipped or ended neutral).
 * - `missing`: no bound run on the head commit (the workflow did not run, for
 *   example after a merge conflict or a trigger filter).
 * - `stale`: the pull request's head is no longer the published commit.
 * - `base_moved`: the base the runs used no longer checks out to the attempt's
 *   pins, so the CI result does not map to the verified result.
 * - `unavailable`: TraceRoot cannot read the status (the installation has not
 *   granted Checks and Actions read, GitHub failed, or GitHub's rate limit stopped
 *   the read).
 */
export const REPAIR_CI_STATES = [
  "passed",
  "pending",
  "failed",
  "blocked",
  "missing",
  "stale",
  "base_moved",
  "unavailable",
] as const;
export type RepairCiState = (typeof REPAIR_CI_STATES)[number];

/**
 * Whether the base branch requires the check, read from repository rulesets only.
 * - `required`: a ruleset requires the job's name from GitHub Actions.
 * - `any_source`: a ruleset requires the name without naming a source.
 * - `other_source`: a ruleset requires the name from another app, which the gate
 *   job cannot satisfy.
 * - `not_required`: no rule requires it.
 * - `unverified_classic`: no ruleset requires the check, but GitHub marks the
 *   branch protected. That flag is set by classic branch protection and by
 *   rulesets alike, so classic protection might require the check, and TraceRoot
 *   cannot read it (that needs Administration access).
 * - `unverified_workflows`: an org or enterprise `workflows` rule applies, so the
 *   check's identity cannot be verified.
 * - `unknown`: the rules could not be read.
 */
export const REPAIR_CI_REQUIRED = [
  "required",
  "any_source",
  "other_source",
  "not_required",
  "unverified_classic",
  "unverified_workflows",
  "unknown",
] as const;
export type RepairCiRequired = (typeof REPAIR_CI_REQUIRED)[number];

/** The requirements under which a passed check may show as green. */
export const REPAIR_CI_GREEN_REQUIRED: ReadonlySet<RepairCiRequired> = new Set([
  "required",
  "any_source",
]);

/**
 * - `same_named_check_runs_ignored`: check runs with the job's name exist on the
 *   head commit that no gate job points at; GitHub's name-based merge rule may
 *   count them while TraceRoot does not.
 * - `required_any_source`: the ruleset accepts the check's name from any source.
 * - `workflows_rule_present`: an org or enterprise `workflows` rule also applies.
 * - `base_from_pull_request`: the runs did not say which base they used, so the
 *   pull request's current base was compared.
 * - `base_moved_unchanged`: the base moved, and nothing recorded changed.
 * - `base_moved_since_run`: the pull request's base moved after the runs.
 * - `merge_group_not_shown`: the workflow also runs in a merge queue; the status
 *   shown is the pull request run, not the merge queue's.
 * - `other_pull_request_on_branch`: another pull request, open or closed, comes
 *   from the attempt's branch. Its runs are on the same commit and can list this
 *   pull request too, though they merged into another base, so the status is
 *   never green.
 */
export const REPAIR_CI_NOTES = [
  "same_named_check_runs_ignored",
  "required_any_source",
  "workflows_rule_present",
  "base_from_pull_request",
  "base_moved_unchanged",
  "base_moved_since_run",
  "merge_group_not_shown",
  "other_pull_request_on_branch",
] as const;
export type RepairCiNote = (typeof REPAIR_CI_NOTES)[number];

const RunIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const GithubUrlSchema = z
  .string()
  .max(2048)
  .regex(/^https:\/\/[A-Za-z0-9.-]+\/[^\s]+$/);

export const RepairCiRunSchema = z
  .object({
    runId: RunIdSchema,
    runAttempt: z.number().int().positive().max(1000),
    jobId: RunIdSchema.nullable(),
    checkRunId: RunIdSchema.nullable(),
    status: z.string().max(32),
    conclusion: z.string().max(32).nullable(),
    url: GithubUrlSchema.nullable(),
    /** The base this run's pull request event used, when the run says so. */
    baseSha: GitShaSchema.nullable(),
  })
  .strict();
export type RepairCiRun = z.infer<typeof RepairCiRunSchema>;

export const RepairCiStatusSchema = z
  .object({
    protocol: z.literal(REPAIR_AGENT_PROTOCOL),
    attemptId: IdSchema,
    projectId: IdSchema,
    state: z.enum(REPAIR_CI_STATES),
    required: z.enum(REPAIR_CI_REQUIRED),
    green: z.boolean(),
    /** Why the status is unavailable or the base moved; null otherwise. */
    reason: RepairReasonCodeSchema.nullable(),
    detail: z.string().max(2000),
    commitSha: GitShaSchema,
    pullRequest: z
      .object({
        number: z.number().int().positive(),
        url: GithubUrlSchema,
        state: z.enum(["open", "closed", "merged"]).nullable(),
        headSha: GitShaSchema.nullable(),
      })
      .strict(),
    check: z
      .object({
        workflowPath: z.string().max(512),
        workflowId: RunIdSchema,
        jobName: z.string().max(256),
      })
      .strict(),
    runs: z.array(RepairCiRunSchema).max(50),
    /** Same-named check runs on the head commit that the binding did not use. */
    ignoredCheckRuns: z.number().int().min(0),
    base: z
      .object({
        pinned: GitShaSchema,
        compared: GitShaSchema.nullable(),
        moved: z.boolean(),
      })
      .strict(),
    notes: z.array(z.enum(REPAIR_CI_NOTES)).max(REPAIR_CI_NOTES.length),
    checkedAt: z.string().datetime(),
  })
  .strict()
  .refine(
    (s) => !s.green || repairCiGreen(s),
    "green needs a passed check on the head commit that a ruleset requires, and no other pull request from the branch",
  );
export type RepairCiStatus = z.infer<typeof RepairCiStatusSchema>;

/** Whether a status may show as green: the one rule every reader applies. */
export function repairCiGreen(status: {
  state: RepairCiState;
  required: RepairCiRequired;
  commitSha: string;
  notes: readonly RepairCiNote[];
  pullRequest: { headSha: string | null };
}): boolean {
  return (
    status.state === "passed" &&
    REPAIR_CI_GREEN_REQUIRED.has(status.required) &&
    status.pullRequest.headSha === status.commitSha &&
    !status.notes.includes("other_pull_request_on_branch")
  );
}

/**
 * The answer when nothing could be read: shown as "CI status unavailable" with the
 * pull request's link, never green.
 */
export function unavailableRepairCiStatus(params: {
  attemptId: string;
  projectId: string;
  commitSha: string;
  pullRequest: { number: number; url: string };
  check: RepairCiStatus["check"];
  pinnedBase: string;
  reason: string;
  detail: string;
  now: Date;
}): RepairCiStatus {
  return {
    protocol: REPAIR_AGENT_PROTOCOL,
    attemptId: params.attemptId,
    projectId: params.projectId,
    state: "unavailable",
    required: "unknown",
    green: false,
    reason: params.reason,
    detail: params.detail.slice(0, 2000),
    commitSha: params.commitSha,
    pullRequest: { ...params.pullRequest, state: null, headSha: null },
    check: params.check,
    runs: [],
    ignoredCheckRuns: 0,
    base: { pinned: params.pinnedBase, compared: null, moved: false },
    notes: [],
    checkedAt: params.now.toISOString(),
  };
}
