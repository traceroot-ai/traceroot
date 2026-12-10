/** A valid pinned input and create request, for tests to start from and break. */
import type { RepairAttemptInputV1 } from "../contracts.ts";

const sha = (c: string) => c.repeat(64);

export function validInput(): RepairAttemptInputV1 {
  return {
    version: 1,
    source: {
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      findingId: "finding-1",
      signalId: null,
    },
    repository: {
      provider: "github",
      installationId: 4242,
      repositoryId: 99001,
      owner: "acme",
      name: "support-agent",
      baseRef: "main",
      baseSha: "a".repeat(40),
    },
    recipe: {
      configPath: "traceroot/repair.json",
      configSha256: sha("1"),
      harness: { version: "1.0.0", path: "traceroot/repair-harness.mjs", sha256: sha("2") },
      entry: "traceroot/adapter.mjs",
      sourceRoots: ["src", "lib/tools"],
      healthyDataset: { path: "traceroot/healthy.jsonl", sha256: sha("3") },
      lockfile: { path: "package-lock.json", sha256: sha("4") },
      toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
      workflow: {
        path: ".github/workflows/repair-gate.yml",
        workflowId: 777,
        jobName: "Repair gate",
        events: ["pull_request", "merge_group"],
        nodeVersion: "24.11.1",
        npmCiFlags: ["--ignore-scripts"],
      },
    },
    originalAssertion: { caseId: "case-routing-17", casesSha256: sha("5") },
    reviewedBaseline: {
      runPath: "traceroot/baseline/run.json",
      runSha256: sha("6"),
      casesPath: "traceroot/baseline/run.cases.jsonl",
      casesSha256: sha("7"),
      lastChangedCommit: "b".repeat(40),
      confirmed: true,
    },
  };
}

export function validCreateRequest(overrides: Record<string, unknown> = {}) {
  return { idempotencyKey: "start-1", sessionId: null, input: validInput(), ...overrides };
}
