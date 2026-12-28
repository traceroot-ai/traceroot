import { describe, expect, it } from "vitest";
import {
  CreateRepairAttemptRequestSchema,
  isRepoPath,
  REPAIR_LIMITS,
  RepairAttemptInputSchema,
  RepairAttemptLinkSchema,
  RepairAttemptReadSchema,
  RepairEvidenceWriteResultSchema,
  ExactVersionSchema,
  isRepairId,
  RepairReasonCodeSchema,
  RepairReceiptReadSchema,
  RowVersionSchema,
  repairAttemptLink,
  repairAttemptPagePath,
} from "../contracts.ts";
import { validCreateRequest, validInput } from "./fixtures.ts";

type Mutable = Record<string, unknown>;

function withInput(mutate: (input: Mutable) => void): unknown {
  const input = structuredClone(validInput()) as unknown as Mutable;
  mutate(input);
  return input;
}

describe("pinned input", () => {
  it("accepts a complete version 1 input", () => {
    expect(RepairAttemptInputSchema.safeParse(validInput()).success).toBe(true);
  });

  it("refuses an unknown top-level or nested field", () => {
    expect(RepairAttemptInputSchema.safeParse({ ...validInput(), extra: 1 }).success).toBe(false);
    const nested = withInput((i) => ((i.repository as Mutable).token = "ghs_secret"));
    expect(RepairAttemptInputSchema.safeParse(nested).success).toBe(false);
    const deep = withInput(
      (i) => (((i.recipe as Mutable).toolchain as Mutable).registry = "https://x"),
    );
    expect(RepairAttemptInputSchema.safeParse(deep).success).toBe(false);
  });

  it("refuses an unknown or missing version", () => {
    expect(RepairAttemptInputSchema.safeParse({ ...validInput(), version: 2 }).success).toBe(false);
    const { version: _version, ...noVersion } = validInput();
    expect(RepairAttemptInputSchema.safeParse(noVersion).success).toBe(false);
  });

  it("keeps the original assertion and the reviewed baseline as separate required parts", () => {
    const noBaseline = withInput((i) => delete i.reviewedBaseline);
    const noAssertion = withInput((i) => delete i.originalAssertion);
    expect(RepairAttemptInputSchema.safeParse(noBaseline).success).toBe(false);
    expect(RepairAttemptInputSchema.safeParse(noAssertion).success).toBe(false);
  });

  it("needs the starter's explicit baseline confirmation", () => {
    for (const confirmed of [false, "true", undefined]) {
      const input = withInput((i) => ((i.reviewedBaseline as Mutable).confirmed = confirmed));
      expect(RepairAttemptInputSchema.safeParse(input).success).toBe(false);
    }
  });

  it("refuses an input over the size bound", () => {
    // Every field is bounded, so only an unknown field can make it large; the size
    // check refuses it before the shape is even looked at.
    const huge = { ...validInput(), padding: "x".repeat(REPAIR_LIMITS.inputBytes) };
    const result = RepairAttemptInputSchema.safeParse(huge);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain("at most");
  });

  it("refuses digests, commits and versions in the wrong format", () => {
    const cases: Array<(i: Mutable) => void> = [
      (i) => ((i.recipe as Mutable).configSha256 = "A".repeat(64)),
      (i) => ((i.originalAssertion as Mutable).casesSha256 = "abc"),
      (i) => ((i.repository as Mutable).baseSha = "a".repeat(39)),
      (i) => ((i.reviewedBaseline as Mutable).lastChangedCommit = "main"),
      (i) => (((i.recipe as Mutable).toolchain as Mutable).cli = "^0.10.0"),
      (i) => (((i.recipe as Mutable).toolchain as Mutable).tsx = "latest"),
      (i) => (((i.recipe as Mutable).workflow as Mutable).nodeVersion = "24"),
    ];
    for (const mutate of cases) {
      expect(RepairAttemptInputSchema.safeParse(withInput(mutate)).success).toBe(false);
    }
  });

  it("takes a base branch only as Git would name it", () => {
    const parse = (baseRef: string) =>
      RepairAttemptInputSchema.safeParse(
        withInput((i) => ((i.repository as Mutable).baseRef = baseRef)),
      ).success;
    for (const ref of ["main", "release/1.x", "feature/a_b-c"]) expect(parse(ref), ref).toBe(true);
    for (const ref of [".", "feature/./base", ".a", "a/.b", "a.", "a.lock", "a//b", "a..b", "/a"]) {
      expect(parse(ref), ref).toBe(false);
    }
  });

  it("refuses paths that leave the repository or name its root", () => {
    for (const path of [
      "../etc/passwd",
      "/abs",
      "a/../b",
      ".",
      "a//b",
      "a\\b",
      "src/\u0000x",
      "",
    ]) {
      expect(isRepoPath(path), path).toBe(false);
      const input = withInput((i) => ((i.recipe as Mutable).sourceRoots = [path]));
      expect(RepairAttemptInputSchema.safeParse(input).success, path).toBe(false);
    }
    expect(isRepoPath("src/tools/router.ts")).toBe(true);
  });

  it("refuses a lockfile other than npm's and a workflow outside .github/workflows", () => {
    const yarn = withInput((i) => (((i.recipe as Mutable).lockfile as Mutable).path = "yarn.lock"));
    const workflow = withInput(
      (i) => (((i.recipe as Mutable).workflow as Mutable).path = "ci/gate.yml"),
    );
    expect(RepairAttemptInputSchema.safeParse(yarn).success).toBe(false);
    expect(RepairAttemptInputSchema.safeParse(workflow).success).toBe(false);
  });

  it("requires pull_request among the gate events, without repeats", () => {
    const events = (value: unknown) =>
      withInput((i) => (((i.recipe as Mutable).workflow as Mutable).events = value));
    expect(RepairAttemptInputSchema.safeParse(events(["merge_group"])).success).toBe(false);
    expect(
      RepairAttemptInputSchema.safeParse(events(["pull_request", "pull_request"])).success,
    ).toBe(false);
    expect(RepairAttemptInputSchema.safeParse(events(["push"])).success).toBe(false);
    expect(RepairAttemptInputSchema.safeParse(events(["pull_request"])).success).toBe(true);
  });
});

describe("create request", () => {
  it("accepts a valid request and refuses unknown fields", () => {
    expect(CreateRepairAttemptRequestSchema.safeParse(validCreateRequest()).success).toBe(true);
    expect(
      CreateRepairAttemptRequestSchema.safeParse(validCreateRequest({ projectId: "other" }))
        .success,
    ).toBe(false);
    expect(
      CreateRepairAttemptRequestSchema.safeParse(validCreateRequest({ initiatorUserId: "u" }))
        .success,
    ).toBe(false);
  });

  it("bounds the idempotency key", () => {
    for (const key of ["", "a".repeat(129), "has space", "a/b"]) {
      expect(
        CreateRepairAttemptRequestSchema.safeParse(validCreateRequest({ idempotencyKey: key }))
          .success,
        key,
      ).toBe(false);
    }
  });

  it("refuses an oversized request", () => {
    const big = validCreateRequest({ junk: "x".repeat(REPAIR_LIMITS.createRequestBytes) });
    expect(CreateRepairAttemptRequestSchema.safeParse(big).success).toBe(false);
  });
});

describe("shared field schemas", () => {
  it("takes a code, not free text, as a reason", () => {
    expect(RepairReasonCodeSchema.safeParse("lockfile_unsupported").success).toBe(true);
    expect(RepairReasonCodeSchema.safeParse("Has words").success).toBe(false);
  });

  it("accepts exact versions, prereleases included, and nothing looser", () => {
    for (const version of ["0.10.0", "24.11.1", "0.11.0-rc.1"]) {
      expect(ExactVersionSchema.safeParse(version).success, version).toBe(true);
    }
    for (const version of ["^0.10.0", "0.10", "latest", "v24.11.1", "0.10.x"]) {
      expect(ExactVersionSchema.safeParse(version).success, version).toBe(false);
    }
  });

  it("follows semver's grammar for an exact version", () => {
    for (const version of ["0.0.0", "1.2.3-0", "1.2.3-x-y.7.z", "1.2.3-0a"]) {
      expect(ExactVersionSchema.safeParse(version).success, version).toBe(true);
    }
    for (const version of ["01.2.3", "1.02.3", "1.2.3-", "1.2.3-rc..1", "1.2.3-rc.01", "1.2.3+b"]) {
      expect(ExactVersionSchema.safeParse(version).success, version).toBe(false);
    }
  });

  it("bounds a row version to what Postgres stores", () => {
    expect(RowVersionSchema.safeParse(0).success).toBe(true);
    expect(RowVersionSchema.safeParse(-1).success).toBe(false);
    expect(RowVersionSchema.safeParse(2 ** 31).success).toBe(false);
    expect(RowVersionSchema.safeParse(1.5).success).toBe(false);
  });

  it("recognises identifiers, and never . or ..", () => {
    expect(isRepairId("cmfa1b2c3d4e5f6")).toBe(true);
    expect(isRepairId("0af7651916cd43dd8448eb211c80319c")).toBe(true);
    for (const value of [".", "..", "a/b", "has space", "", "x".repeat(129), 7, null]) {
      expect(isRepairId(value), String(value)).toBe(false);
    }
  });
});

describe("read and evidence shapes", () => {
  const receipt = {
    kind: "reproduction_output",
    sha256: "c".repeat(64),
    sizeBytes: 12,
    contentType: "application/octet-stream",
    exitCode: 1,
    createTime: "2026-12-10T00:00:00.000Z",
    expired: false,
  };

  it("refuses a storage key or any other extra field on a receipt", () => {
    expect(RepairReceiptReadSchema.safeParse(receipt).success).toBe(true);
    expect(
      RepairReceiptReadSchema.safeParse({ ...receipt, objectKey: "repair-evidence/p/a/k" }).success,
    ).toBe(false);
  });

  it("refuses a lease owner on the attempt read shape", () => {
    const shape = RepairAttemptReadSchema.shape;
    expect(Object.keys(shape)).not.toContain("leaseOwner");
    expect(Object.keys(shape)).not.toContain("objectKey");
  });

  it("parses the backend's write answer strictly", () => {
    const answer = {
      kind: "reproduction_run",
      sha256: "d".repeat(64),
      size_bytes: 10,
      exit_code: null,
      created: true,
    };
    expect(RepairEvidenceWriteResultSchema.safeParse(answer).success).toBe(true);
    expect(RepairEvidenceWriteResultSchema.safeParse({ ...answer, object_key: "k" }).success).toBe(
      false,
    );
    expect(RepairEvidenceWriteResultSchema.safeParse({ ...answer, kind: "anything" }).success).toBe(
      false,
    );
  });
});

describe("chat link", () => {
  it("keeps only the id, the state and the status path", () => {
    const colon = repairAttemptLink({ id: "att:1", projectId: "proj:1", state: "pending" });
    expect(colon.statusPath).toBe("/api/projects/proj:1/repair-attempts/att:1");
    const link = repairAttemptLink({ id: "att_1", projectId: "proj-1", state: "reproduced" });
    expect(link).toEqual({
      attemptId: "att_1",
      state: "reproduced",
      statusPath: "/api/projects/proj-1/repair-attempts/att_1",
    });
    expect(RepairAttemptLinkSchema.safeParse({ ...link, diff: "x" }).success).toBe(false);
    expect(
      RepairAttemptLinkSchema.safeParse({ ...link, statusPath: "https://evil.example/x" }).success,
    ).toBe(false);
  });

  it("names the attempt's page in the web app apart from its API path", () => {
    expect(repairAttemptPagePath("proj-1", "att_1")).toBe("/projects/proj-1/repairs/att_1");
  });
});
