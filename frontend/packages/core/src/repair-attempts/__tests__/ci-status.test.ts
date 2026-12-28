/**
 * The CI status contract: only a passed check on the pull request's current head,
 * required by a ruleset, may be green, and an unreadable status is never green.
 */
import { describe, expect, it } from "vitest";
import {
  repairCiGreen,
  RepairCiStatusSchema,
  REPAIR_CI_REQUIRED,
  REPAIR_CI_STATES,
  unavailableRepairCiStatus,
  type RepairCiStatus,
} from "../index.ts";

const COMMIT = "b".repeat(40);
const STATUS: RepairCiStatus = {
  protocol: 1,
  attemptId: "att_1",
  projectId: "proj_1",
  state: "passed",
  required: "required",
  green: true,
  reason: null,
  detail: "Every bound run passed",
  commitSha: COMMIT,
  pullRequest: {
    number: 1,
    url: "https://github.com/acme/support-agent/pull/1",
    state: "open",
    headSha: COMMIT,
  },
  check: { workflowPath: ".github/workflows/repair-gate.yml", workflowId: 7001, jobName: "gate" },
  runs: [
    {
      runId: 501,
      runAttempt: 1,
      jobId: 801,
      checkRunId: 9001,
      status: "completed",
      conclusion: "success",
      url: "https://github.com/acme/support-agent/actions/runs/501/job/801",
      baseSha: "1".repeat(40),
    },
  ],
  ignoredCheckRuns: 0,
  base: { pinned: "1".repeat(40), compared: "1".repeat(40), moved: false },
  notes: [],
  checkedAt: "2026-12-27T12:00:00.000Z",
};

describe("the CI status contract", () => {
  it("accepts a green passed status", () => {
    expect(RepairCiStatusSchema.safeParse(STATUS).success).toBe(true);
    expect(repairCiGreen(STATUS)).toBe(true);
  });

  it.each(REPAIR_CI_STATES.filter((s) => s !== "passed"))("is never green when %s", (state) => {
    expect(repairCiGreen({ ...STATUS, state })).toBe(false);
    expect(RepairCiStatusSchema.safeParse({ ...STATUS, state }).success).toBe(false);
  });

  it.each(REPAIR_CI_REQUIRED.filter((r) => r !== "required" && r !== "any_source"))(
    "is never green when the requirement is %s",
    (required) => {
      expect(repairCiGreen({ ...STATUS, required })).toBe(false);
      expect(RepairCiStatusSchema.safeParse({ ...STATUS, required }).success).toBe(false);
    },
  );

  it("is never green for an older commit than the pull request's head", () => {
    const older = { ...STATUS, pullRequest: { ...STATUS.pullRequest, headSha: "c".repeat(40) } };
    expect(repairCiGreen(older)).toBe(false);
    expect(RepairCiStatusSchema.safeParse(older).success).toBe(false);
  });

  it("is never green while another pull request comes from the attempt's branch", () => {
    const shared = { ...STATUS, notes: ["other_pull_request_on_branch" as const] };
    expect(repairCiGreen(shared)).toBe(false);
    expect(RepairCiStatusSchema.safeParse(shared).success).toBe(false);
    expect(RepairCiStatusSchema.safeParse({ ...shared, green: false }).success).toBe(true);
  });

  it("refuses unknown states, notes and extra fields", () => {
    expect(RepairCiStatusSchema.safeParse({ ...STATUS, state: "green" }).success).toBe(false);
    expect(RepairCiStatusSchema.safeParse({ ...STATUS, notes: ["looks_fine"] }).success).toBe(
      false,
    );
    expect(RepairCiStatusSchema.safeParse({ ...STATUS, token: "x" }).success).toBe(false);
  });

  it("builds an unavailable status that keeps the pull request's link", () => {
    const status = unavailableRepairCiStatus({
      attemptId: "att_1",
      projectId: "proj_1",
      commitSha: COMMIT,
      pullRequest: { number: 1, url: STATUS.pullRequest.url },
      check: STATUS.check,
      pinnedBase: "1".repeat(40),
      reason: "permissions_not_granted",
      detail: "x".repeat(5000),
      now: new Date("2026-12-27T12:00:00.000Z"),
    });
    expect(RepairCiStatusSchema.parse(status)).toMatchObject({
      state: "unavailable",
      required: "unknown",
      green: false,
      pullRequest: { number: 1, url: STATUS.pullRequest.url, state: null, headSha: null },
    });
    expect(status.detail).toHaveLength(2000);
  });
});
