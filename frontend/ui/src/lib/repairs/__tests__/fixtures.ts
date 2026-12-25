/** Shared fixtures for the repair route tests: a ready start check and request bodies. */
import type { RepairStartCheckReady } from "@traceroot/core/repair-attempts";

const sha = (c: string) => c.repeat(64);

export const BASE_SHA = "1".repeat(40);

export function readyCheck(): RepairStartCheckReady {
  return {
    status: "ready",
    repository: {
      provider: "github",
      installationId: 4242,
      repositoryId: 990001,
      owner: "acme",
      name: "support-agent",
      baseRef: "main",
      baseSha: BASE_SHA,
    },
    recipe: {
      configPath: ".traceroot/repair.json",
      configSha256: sha("1"),
      harness: { version: "1", path: "evals/repair-harness-v1.eval.ts", sha256: sha("2") },
      entry: "repair/adapter.mjs",
      sourceRoots: ["src"],
      healthyDataset: { path: "evals/healthy.jsonl", sha256: sha("3") },
      lockfile: { path: "package-lock.json", sha256: sha("4") },
      toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
      workflow: {
        path: ".github/workflows/repair-gate.yml",
        workflowId: 7001,
        jobName: "TraceRoot repair gate",
        events: ["pull_request", "merge_group"],
        nodeVersion: "24.23.0",
        npmCiFlags: ["--ignore-scripts"],
      },
    },
    reviewedBaseline: {
      runPath: "evals/baseline/run.json",
      runSha256: sha("6"),
      casesPath: "evals/baseline/run.cases.jsonl",
      casesSha256: sha("7"),
      lastChangedCommit: "3".repeat(40),
    },
  };
}

export const ORIGINAL_CASE = {
  id: "refund-create",
  input: { intent: "refund", orderId: "o-77" },
  expected: { tool: "refunds.create" },
};

export function prepareBody() {
  return {
    source: { traceId: "trace-1", spanId: null, findingId: "finding-1", signalId: null },
    repository: { owner: "acme", name: "support-agent", baseRef: "main" },
    originalCase: ORIGINAL_CASE,
  };
}

export function startBody(overrides: Record<string, unknown> = {}) {
  const check = readyCheck();
  return {
    ...prepareBody(),
    idempotencyKey: "start-1",
    sessionId: null,
    confirm: {
      baseSha: BASE_SHA,
      baselineRunSha256: check.reviewedBaseline.runSha256,
      baselineCasesSha256: check.reviewedBaseline.casesSha256,
      lastChangedCommit: check.reviewedBaseline.lastChangedCommit,
    },
    ...overrides,
  };
}
