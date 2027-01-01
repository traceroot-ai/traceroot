/**
 * saveResultToDataset must JSON-ENCODE the values it writes, so a value keeps its type in the
 * immutable snapshot. A result holds only text: the case it ran says whether that text is a
 * string or JSON, and without it a scalar that looks like JSON (`42`, `true`) stays a string
 * while an object or array is read as one. We assert on the seeds the code hands to
 * publishDatasetVersion (mocked to capture the transform).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  evaluationResult: { findFirst: vi.fn() },
  evaluationRun: { findFirst: vi.fn() },
  dataset: { findFirst: vi.fn() },
  testCase: { findFirst: vi.fn() },
}));
const publishMock = vi.hoisted(() => vi.fn(async (_opts: unknown) => ({}) as unknown));

vi.mock("@traceroot/core", () => ({ prisma: prismaMock }));
// Mock only the network-bound publish; keep the REAL `canonicalJson` so the
// content-addressed id derivation (and its occurrence counting) runs for real.
vi.mock("./versions", async () => {
  const actual = await vi.importActual<typeof import("./versions")>("./versions");
  return { ...actual, publishDatasetVersion: publishMock };
});

import { saveResultToDataset } from "./result-to-dataset";
import { stableCaseId, LoneSurrogateError } from "./case-id";

type Seed = { testCaseId: string; input: string; expected: string | null; metadata: unknown };
/** Run the transform the code handed to publishDatasetVersion over a given current set. */
function casesFrom(current: Seed[] = []): Seed[] {
  const opts = publishMock.mock.calls[0][0] as unknown as {
    transform: (c: Seed[]) => { cases: Seed[] };
  };
  return opts.transform(current).cases;
}

beforeEach(() => {
  vi.clearAllMocks();
  publishMock.mockResolvedValue({});
  prismaMock.evaluationRun.findFirst.mockResolvedValue({
    datasetId: "ds1",
    datasetVersionId: "dv-run",
  });
  // Default: no live originating case (so save_new_case never hits the circular guard).
  prismaMock.dataset.findFirst.mockResolvedValue({ currentVersionId: null });
  prismaMock.testCase.findFirst.mockResolvedValue(null);
});

describe("saveResultToDataset — values are JSON-encoded on write", () => {
  it("encodes a new case's input from the result so a JSON-looking scalar stays a string", async () => {
    prismaMock.evaluationResult.findFirst.mockResolvedValue({
      id: "r1",
      runId: "run1",
      testCaseId: "tc_src",
      traceId: "t1",
      input: "42",
      candidateOutput: "true",
    });

    await saveResultToDataset({
      projectId: "p1",
      resultId: "r1",
      action: "save_new_case",
      datasetId: "ds2",
    });

    const added = casesFrom([]).at(-1)!;
    expect(added.input).toBe('"42"'); // encoded string, not the raw `42`
    expect(added.expected).toBeNull(); // no expected provided → stays null
  });

  it("encodes the candidate output when opted in as expected", async () => {
    prismaMock.evaluationResult.findFirst.mockResolvedValue({
      id: "r1",
      runId: "run1",
      testCaseId: "tc_src",
      traceId: null,
      input: "hi",
      candidateOutput: "[1,2]",
    });

    await saveResultToDataset({
      projectId: "p1",
      resultId: "r1",
      action: "save_new_case",
      datasetId: "ds2",
      useCandidateAsExpected: true,
    });

    // An SDK sends a list the task returned as JSON, and a string as it is.
    expect(casesFrom([]).at(-1)!.expected).toBe("[1,2]");
  });

  it("update path encodes the edited input keeping the previous value's kind", async () => {
    prismaMock.evaluationResult.findFirst.mockResolvedValue({
      id: "r1",
      runId: "run1",
      testCaseId: "tc_src",
      traceId: null,
      input: "x",
      candidateOutput: null,
    });
    prismaMock.dataset.findFirst.mockResolvedValue({ currentVersionId: "dv1" });
    prismaMock.testCase.findFirst.mockResolvedValue({ testCaseId: "tc_src" }); // live case

    await saveResultToDataset({
      projectId: "p1",
      resultId: "r1",
      action: "update_existing_case",
      input: "99",
    });

    // Previous stored input was a string ('"old"'), so the edit stays a string.
    const updated = casesFrom([
      { testCaseId: "tc_src", input: '"old"', expected: null, metadata: null },
    ]).find((c) => c.testCaseId === "tc_src")!;
    expect(updated.input).toBe('"99"');
  });

  it("updates an unlabeled case with its first structured expected answer", async () => {
    const expected = { action: "ask_user", field: "effective_date" };
    prismaMock.evaluationResult.findFirst.mockResolvedValue({
      id: "r1",
      runId: "run1",
      testCaseId: "tc_src",
      traceId: null,
      input: "Fill the effective date from the source documents",
      candidateOutput: '{"action":"fill","value":"2030-01-10"}',
    });
    prismaMock.dataset.findFirst.mockResolvedValue({ currentVersionId: "dv1" });
    prismaMock.testCase.findFirst.mockResolvedValue({ testCaseId: "tc_src" });

    await saveResultToDataset({
      projectId: "p1",
      resultId: "r1",
      action: "update_existing_case",
      expected: JSON.stringify(expected),
    });

    const [updated] = casesFrom([
      { testCaseId: "tc_src", input: '"fill the date"', expected: null, metadata: null },
    ]);
    expect(JSON.parse(updated.expected!)).toEqual(expected);
  });
});

describe("saveResultToDataset — a new case keeps the values of the case the result ran", () => {
  const OBJECT_INPUT = '{"question":"refund?","lang":"en"}';
  type Source = { input: string; expected: string | null; metadata: unknown };
  /** Save a new case or variant of a result whose case is `source` in the version it ran. */
  const save = async (
    source: Source | null,
    result: { input: string; candidateOutput?: string | null },
    opts: Partial<Parameters<typeof saveResultToDataset>[0]> = {},
  ) => {
    prismaMock.evaluationResult.findFirst.mockResolvedValue({
      id: "r1",
      runId: "run1",
      testCaseId: "tc_src",
      traceId: null,
      candidateOutput: null,
      ...result,
    });
    prismaMock.dataset.findFirst.mockResolvedValue({ currentVersionId: null, key: "k", name: "n" });
    // Only in the version the run pinned: the case may be gone from the live one.
    prismaMock.testCase.findFirst.mockImplementation(
      async ({ where }: { where: { datasetVersionId: string; testCaseId: string } }) =>
        where.datasetVersionId === "dv-run" && where.testCaseId === "tc_src" ? source : null,
    );
    await saveResultToDataset({
      projectId: "p1",
      resultId: "r1",
      action: "duplicate_as_variant",
      datasetId: "ds1",
      ...opts,
    });
    return casesFrom([]).at(-1)!;
  };

  it("keeps an object input an object, under the id an SDK gives it", async () => {
    const source = { input: OBJECT_INPUT, expected: null, metadata: null };
    // The result's text differs, so only the case's own input gives these values.
    const added = await save(source, { input: '{"lang": "en", "question": "changed"}' });
    expect(JSON.parse(added.input)).toEqual({ question: "refund?", lang: "en" });
    expect(added.testCaseId).toBe(stableCaseId("k", '{"lang":"en","question":"refund?"}', 0));
  });

  it("keeps a string that looks like JSON a string, exactly as it was", async () => {
    const text = '{"a": 1}';
    const source = { input: JSON.stringify(text), expected: JSON.stringify("[1]"), metadata: null };
    const added = await save(source, { input: text }, { expected: "[1]" });
    expect(JSON.parse(added.input)).toBe(text);
    expect(JSON.parse(added.expected!)).toBe("[1]");
  });

  it("keeps a number input a number", async () => {
    const added = await save(
      { input: "42", expected: "7", metadata: null },
      { input: "42" },
      {
        expected: "8",
      },
    );
    expect([added.input, added.expected]).toEqual(["42", "8"]);
  });

  it("keeps a null input null, though its result holds no text for it", async () => {
    const source = { input: "null", expected: null, metadata: null };
    const added = await save(source, { input: "" });
    expect(added.input).toBe("null");
    expect(added.testCaseId).toBe(stableCaseId("k", "null", 0));
  });

  it("reads an object or array as one when the case the result ran isn't known", async () => {
    const added = await save(null, { input: OBJECT_INPUT }, { expected: '["a"]' });
    expect(JSON.parse(added.input)).toEqual({ question: "refund?", lang: "en" });
    expect(JSON.parse(added.expected!)).toEqual(["a"]);
  });

  it.each([
    { text: '["notice-a","notice-b"]', value: ["notice-a", "notice-b"] },
    { text: "true", value: "true" },
  ])("adds the first expected answer $text to a variant", async ({ text, value }) => {
    const source = { input: OBJECT_INPUT, expected: null, metadata: null };
    const added = await save(source, { input: OBJECT_INPUT }, { expected: text });
    expect(JSON.parse(added.expected!)).toEqual(value);
  });

  it("reads the candidate output as the type the expected answer had", async () => {
    const flag = { useCandidateAsExpected: true };
    const source = (expected: string | null) => ({ input: '"q"', expected, metadata: null });
    const object = { input: "q", candidateOutput: '{"route":"billing"}' };
    expect((await save(source('{"route":"tech"}'), object, flag)).expected).toBe(
      '{"route":"billing"}',
    );
    vi.clearAllMocks();
    expect((await save(source(null), object, flag)).expected).toBe('{"route":"billing"}');
    vi.clearAllMocks();
    const number = { input: "q", candidateOutput: "42" };
    expect((await save(source("40"), number, flag)).expected).toBe("42");
  });

  it("carries the case's metadata over, unless the caller gives its own", async () => {
    const source = { input: '"q"', expected: null, metadata: { tier: "pro" } };
    expect((await save(source, { input: "q" })).metadata).toEqual({ tier: "pro" });
    vi.clearAllMocks();
    expect((await save(source, { input: "q" }, { metadata: null })).metadata).toBeNull();
  });

  it("leaves a new case without an expected answer when it is given none", async () => {
    const source = { input: '"q"', expected: '"a"', metadata: null };
    expect((await save(source, { input: "q" }, { expected: null })).expected).toBeNull();
    vi.clearAllMocks();
    expect((await save(source, { input: "q" })).expected).toBeNull();
  });
});

describe("saveResultToDataset — new cases get content-addressed ids", () => {
  it("derives a stable tc_ id from the target dataset key + canonical input", async () => {
    prismaMock.evaluationResult.findFirst.mockResolvedValue({
      id: "r1",
      runId: "run1",
      testCaseId: "tc_src",
      traceId: "t1",
      input: "hello",
      candidateOutput: null,
    });
    // Target dataset carries an explicit key (the pre-image the SDK hashes).
    prismaMock.dataset.findFirst.mockResolvedValue({ currentVersionId: null, key: "support" });

    await saveResultToDataset({
      projectId: "p1",
      resultId: "r1",
      action: "save_new_case",
      datasetId: "ds2",
    });

    // input "hello" is stored as the string '"hello"'; its canonical form is the same
    // string a canonical-JSON of the string value produces (JSON.stringify("hello")).
    const added = casesFrom([]).at(-1)!;
    // Deterministic content-addressed id — not the old random UUID slice.
    expect(added.testCaseId).toBe(stableCaseId("support", '"hello"', 0));
  });

  it("disambiguates a duplicate input with the next occurrence", async () => {
    prismaMock.evaluationResult.findFirst.mockResolvedValue({
      id: "r1",
      runId: "run1",
      testCaseId: "tc_src",
      traceId: null,
      input: "dup",
      candidateOutput: null,
    });
    prismaMock.dataset.findFirst.mockResolvedValue({ currentVersionId: null, key: "support" });

    await saveResultToDataset({
      projectId: "p1",
      resultId: "r1",
      action: "save_new_case",
      datasetId: "ds2",
    });

    // No existing case with this input → occurrence 0.
    expect(casesFrom([]).at(-1)!.testCaseId).toBe(stableCaseId("support", '"dup"', 0));
    // One existing case already has the identical canonical input → occurrence 1.
    const withDup = casesFrom([
      {
        testCaseId: stableCaseId("support", '"dup"', 0),
        input: '"dup"',
        expected: null,
        metadata: null,
      },
    ]).at(-1)!;
    expect(withDup.testCaseId).toBe(stableCaseId("support", '"dup"', 1));
  });

  it("rejects an input with a lone UTF-16 surrogate with a typed error (route maps to 400)", async () => {
    prismaMock.evaluationResult.findFirst.mockResolvedValue({
      id: "r1",
      runId: "run1",
      testCaseId: "tc_src",
      traceId: null,
      input: "\uD800", // a lone high surrogate — not canonicalizable into a stable id
      candidateOutput: null,
    });
    prismaMock.dataset.findFirst.mockResolvedValue({ currentVersionId: null, key: "support" });

    await expect(
      saveResultToDataset({
        projectId: "p1",
        resultId: "r1",
        action: "save_new_case",
        datasetId: "ds2",
      }),
    ).rejects.toBeInstanceOf(LoneSurrogateError);
    // Rejected before any publish is attempted — nothing is written.
    expect(publishMock).not.toHaveBeenCalled();
  });
});
