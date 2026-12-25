/** A valid pinned attempt input for route tests. */
import type { RepairAttemptInputV1 } from "@traceroot/core/repair-attempts";

const sha = (c: string) => c.repeat(64);

export function validInputForTests(): RepairAttemptInputV1 {
  return {
    version: 1,
    source: { traceId: "trace-1", spanId: null, findingId: null, signalId: null },
    repository: {
      provider: "github",
      installationId: 4242,
      repositoryId: 990001,
      owner: "acme",
      name: "support-agent",
      baseRef: "main",
      baseSha: "1".repeat(40),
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
    originalAssertion: { caseId: "refund-create", casesSha256: sha("5") },
    reviewedBaseline: {
      runPath: "evals/baseline/run.json",
      runSha256: sha("6"),
      casesPath: "evals/baseline/run.cases.jsonl",
      casesSha256: sha("7"),
      lastChangedCommit: "3".repeat(40),
      confirmed: true,
    },
  };
}
