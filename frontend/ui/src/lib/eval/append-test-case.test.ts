/**
 * The shared "append one test case" publish: the case id, the stored encoding and the
 * (trace, span) dedupe, driven against the in-memory fake prisma.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Prisma } from "@prisma/client";

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const { fakePrisma } = await import("@/lib/eval/__tests__/fake-prisma");
  return { ...actual, prisma: fakePrisma };
});

import { fakePrisma } from "@/lib/eval/__tests__/fake-prisma";
import { appendTestCase, InvalidTestCaseInput, isLostPublishRace } from "./append-test-case";
import { stableCaseId } from "./case-id";
import { canonicalJson, VersionConflict } from "./versions";

const PROJECT_ID = "proj_1";
const dataset = { id: "ds1", key: "support-routing", name: "Support routing" };

function newCase(over: Record<string, unknown> = {}) {
  return {
    input: "Where is my refund?",
    expected: null,
    metadata: null,
    review: "needs_review",
    captureReason: "manual",
    addedBy: "e@x.com",
    source: { traceId: "tr_1", spanId: "sp_1", spanName: "agent", spanKind: "AGENT" },
    ...over,
  };
}

function append(over: Record<string, unknown> = {}) {
  return appendTestCase({
    projectId: PROJECT_ID,
    dataset,
    createdBy: "e@x.com",
    note: "a note",
    testCase: newCase(over),
  });
}

function casesIn(versionId: string) {
  return fakePrisma.testCase.rows.filter((c) => c.datasetVersionId === versionId);
}

beforeEach(() => {
  fakePrisma.reset();
  fakePrisma.dataset.rows.push({ id: "ds1", projectId: PROJECT_ID, currentVersionId: "dv1" });
  fakePrisma.datasetVersion.rows.push({
    id: "dv1",
    datasetId: "ds1",
    projectId: PROJECT_ID,
    versionNumber: 1,
    label: "v1",
  });
  fakePrisma.testCase.rows.push({
    id: "row1",
    testCaseId: "case-1",
    datasetVersionId: "dv1",
    datasetId: "ds1",
    projectId: PROJECT_ID,
    input: '"first"',
    expected: null,
    review: "ready",
    captureReason: "manual",
    sourceTraceId: "tr_old",
    sourceSpanId: "sp_old",
  });
});

describe("appendTestCase", () => {
  it("publishes a new version holding the current cases plus the new one", async () => {
    const result = await append({ expected: "billing", metadata: { team: "support" } });

    expect(result.created).toBe(true);
    if (!result.created) return;
    expect(result.published.versionNumber).toBe(2);
    expect(result.published.replayed).toBe(false);
    const dataset = fakePrisma.dataset.rows.find((d) => d.id === "ds1")!;
    expect(dataset.currentVersionId).toBe(result.published.versionId);

    const version = fakePrisma.datasetVersion.rows.find((v) => v.versionNumber === 2)!;
    expect(version.note).toBe("a note");
    expect(version.createdBy).toBe("e@x.com");

    const added = casesIn(result.published.versionId).find((c) => c.testCaseId !== "case-1")!;
    // Content-addressed id over the dataset key and the canonical input, as the SDK derives it.
    expect(added.testCaseId).toBe(
      stableCaseId("support-routing", canonicalJson("Where is my refund?"), 0),
    );
    expect(result.published.focusTestCaseId).toBe(added.testCaseId);
    expect(result.testCase.testCaseId).toBe(added.testCaseId);
    // JSON-encoded, the one on-disk encoding for these columns.
    expect(added.input).toBe('"Where is my refund?"');
    expect(added.expected).toBe('"billing"');
    expect(added).toMatchObject({
      metadata: { team: "support" },
      review: "needs_review",
      captureReason: "manual",
      sourceTraceId: "tr_1",
      sourceSpanId: "sp_1",
      sourceSpanName: "agent",
      sourceSpanKind: "AGENT",
      addedBy: "e@x.com",
    });
  });

  it("keeps a null expected null rather than storing the text null", async () => {
    const result = await append();
    if (!result.created) throw new Error("expected a new case");
    const added = casesIn(result.published.versionId).find((c) => c.testCaseId !== "case-1")!;
    expect(added.expected).toBeNull();
  });

  it("takes the next free occurrence when the same input is already a case", async () => {
    const first = await append({ source: { traceId: "tr_a", spanId: "sp_a" } });
    const second = await append({ source: { traceId: "tr_b", spanId: "sp_b" } });
    if (!first.created || !second.created) throw new Error("expected two new cases");
    expect(second.testCase.testCaseId).toBe(
      stableCaseId("support-routing", canonicalJson("Where is my refund?"), 1),
    );
    expect(second.testCase.testCaseId).not.toBe(first.testCase.testCaseId);
  });

  it("answers the existing case and writes nothing when the same (trace, span) is saved", async () => {
    const result = await append({ source: { traceId: "tr_old", spanId: "sp_old" } });

    expect(result.created).toBe(false);
    if (result.created) return;
    expect(result.testCase.testCaseId).toBe("case-1");
    expect(result.versionId).toBe("dv1");
    expect(fakePrisma.datasetVersion.rows).toHaveLength(1);
    expect(fakePrisma.testCase.rows).toHaveLength(1);
  });

  it("counts any case from the same (trace, span) as the duplicate, whatever its input", async () => {
    const result = await append({
      input: "different text",
      expected: "different",
      source: { traceId: "tr_old", spanId: "sp_old" },
    });
    expect(result.created).toBe(false);
  });

  it("dedupes against the version the publish reads, not the one the caller saw", async () => {
    // Another save published v2 with the same source after the caller resolved the
    // dataset (still pointing at v1 from its point of view).
    fakePrisma.datasetVersion.rows.push({
      id: "dv2",
      datasetId: "ds1",
      projectId: PROJECT_ID,
      versionNumber: 2,
      label: "v2",
    });
    fakePrisma.testCase.rows.push({
      id: "row2",
      testCaseId: "case-raced",
      datasetVersionId: "dv2",
      datasetId: "ds1",
      projectId: PROJECT_ID,
      input: '"Where is my refund?"',
      review: "needs_review",
      captureReason: "manual",
      sourceTraceId: "tr_1",
      sourceSpanId: "sp_1",
    });
    fakePrisma.dataset.rows[0].currentVersionId = "dv2";

    const result = await append();

    expect(result.created).toBe(false);
    if (result.created) return;
    expect(result.testCase.testCaseId).toBe("case-raced");
    expect(result.versionId).toBe("dv2");
    expect(fakePrisma.datasetVersion.rows).toHaveLength(2);
  });

  it("does not dedupe a case that names no span", async () => {
    await append({ source: { traceId: "tr_old", spanId: null } });
    const result = await append({ input: "again", source: { traceId: "tr_old", spanId: null } });
    expect(result.created).toBe(true);
    expect(fakePrisma.datasetVersion.rows).toHaveLength(3);
  });

  it("refuses an input the case id cannot be derived from, before writing", async () => {
    await expect(append({ input: "bad \ud800 text" })).rejects.toBeInstanceOf(InvalidTestCaseInput);
    expect(fakePrisma.datasetVersion.rows).toHaveLength(1);
  });

  it("still reports the duplicate when the input could not be canonicalized", async () => {
    const result = await append({
      input: "bad \ud800 text",
      source: { traceId: "tr_old", spanId: "sp_old" },
    });
    expect(result.created).toBe(false);
  });
});

describe("isLostPublishRace", () => {
  const p2002 = (target: unknown) =>
    new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "5.22.0",
      meta: { target },
    });

  it("is true for a lost compare-and-swap", () => {
    expect(isLostPublishRace(new VersionConflict("dv2"))).toBe(true);
  });

  it("is true for a version number or version id taken by a concurrent publish", () => {
    expect(isLostPublishRace(p2002("uq_dataset_version_number"))).toBe(true);
    expect(isLostPublishRace(p2002(["dataset_id", "version_number"]))).toBe(true);
    expect(isLostPublishRace(p2002("dataset_versions_pkey"))).toBe(true);
    expect(isLostPublishRace(p2002(["id"]))).toBe(true);
  });

  it("is false for any other failure", () => {
    expect(isLostPublishRace(p2002("uq_dataset_version_idempotency"))).toBe(false);
    expect(isLostPublishRace(new Error("boom"))).toBe(false);
    expect(isLostPublishRace({ code: "P2003" })).toBe(false);
  });
});
