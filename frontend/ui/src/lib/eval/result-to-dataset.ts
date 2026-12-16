import { prisma } from "@traceroot/core";
import {
  publishDatasetVersion,
  canonicalJson,
  DatasetNotFound,
  type TestCaseSeed,
} from "./versions";
import { nextCaseId, resolveDatasetKey } from "./case-id";
import { decodeJsonValue, encodeEditedText, encodeJsonValue } from "./json-value";

/**
 * Save an evaluation result into a dataset — the three explicit result-driven
 * actions, built on the immutable versioning engine (`publishDatasetVersion`).
 *
 * Invariants enforced here:
 *  - Candidate output is NEVER used as expected implicitly. `expected` is set only
 *    from an explicit value or an explicit "use candidate as expected" opt-in. The
 *    candidate output isn't stored on the case; the source run/result links preserve
 *    what actually happened (matching the dataset-item model).
 *  - Updating an existing case publishes a new immutable version and preserves the
 *    stable logical `testCaseId`.
 *  - Re-saving a result into its ORIGINATING dataset as a *new* case is refused with
 *    a conflict (→ update instead); only `duplicate_as_variant` opts into a second
 *    logical case.
 *  - Idempotency: a retried request with the same key returns the already-published
 *    version rather than duplicating (delegated to the engine).
 */
export type ResultDatasetAction = "update_existing_case" | "save_new_case" | "duplicate_as_variant";

export class ResultNotFound extends Error {
  constructor() {
    super("Evaluation result not found");
    this.name = "ResultNotFound";
  }
}

/** The result is not backed by a live dataset case, so there is nothing to update. */
export class NoOriginatingCase extends Error {
  constructor() {
    super("This result is not linked to a live dataset test case to update.");
    this.name = "NoOriginatingCase";
  }
}

/** Re-saving a result into its originating dataset would silently duplicate a case. */
export class CircularSaveConflict extends Error {
  constructor(public readonly existingTestCaseId: string) {
    super(
      "This result already maps to a test case in its originating dataset. Use " +
        "update_existing_case, or duplicate_as_variant to intentionally add a second case.",
    );
    this.name = "CircularSaveConflict";
  }
}

/**
 * Encode a result's text when no stored value says what it was. The SDKs send a string as it
 * is and any other value as JSON, so an object or array is read as one; a bare number, boolean
 * or null stays the string it may well be.
 */
function encodeResultText(text: string): string {
  const value = decodeJsonValue(text);
  return encodeJsonValue(value !== null && typeof value === "object" ? value : text);
}

export async function saveResultToDataset(opts: {
  projectId: string;
  resultId: string;
  action: ResultDatasetAction;
  /** Target dataset for save/duplicate; ignored for update (uses the originating one). */
  datasetId?: string | null;
  /** `undefined` = omitted (keep current on update / default to the result on new). */
  input?: string | null;
  /** `undefined` = omitted; an explicit `null` clears expected. Never the candidate. */
  expected?: string | null;
  /** Explicit opt-in: set expected = the result's candidate output. */
  useCandidateAsExpected?: boolean;
  /** `undefined` = omitted. */
  metadata?: unknown;
  idempotencyKey?: string | null;
  addedBy?: string | null;
}) {
  const result = await prisma.evaluationResult.findFirst({
    where: { id: opts.resultId, projectId: opts.projectId },
    select: {
      id: true,
      runId: true,
      testCaseId: true,
      traceId: true,
      input: true,
      candidateOutput: true,
    },
  });
  if (!result) throw new ResultNotFound();
  const run = await prisma.evaluationRun.findFirst({
    where: { id: result.runId, projectId: opts.projectId },
    select: { datasetId: true, datasetVersionId: true },
  });
  if (!run) throw new ResultNotFound();

  const originatingDatasetId = run.datasetId;
  const inputProvided = opts.input !== undefined;
  const expectedProvided = opts.expected !== undefined;
  const metadataProvided = opts.metadata !== undefined;

  // Never default expected to candidate: only an explicit value or explicit opt-in.
  // Raw sources (candidate output, drawer text) are JSON-ENCODED on write so their
  // type round-trips on pull — matching every other write path (trace-save, editor,
  // public publish). `current` is the stored value the text replaces: already encoded, it
  // says which type the text is. It is null for a case with none, undefined when the case
  // itself isn't known.
  const resolveExpected = (current: string | null | undefined): string | null => {
    if (opts.useCandidateAsExpected) {
      if (result.candidateOutput == null) return null;
      return current == null
        ? encodeResultText(result.candidateOutput)
        : encodeEditedText(current, result.candidateOutput);
    }
    if (expectedProvided) {
      if (opts.expected == null) return null;
      return current === undefined
        ? encodeResultText(opts.expected)
        : encodeEditedText(current, opts.expected);
    }
    return current ?? null;
  };

  // Is the result still backed by a live case in its originating dataset? Also pull the
  // key/name here so a save back into this same dataset reuses this row (the common case)
  // instead of issuing a second identical lookup for the id-hash key below.
  const dataset = await prisma.dataset.findFirst({
    where: { id: originatingDatasetId, projectId: opts.projectId },
    select: { currentVersionId: true, key: true, name: true },
  });
  const originatingCaseLive =
    dataset?.currentVersionId != null &&
    (await prisma.testCase.findFirst({
      where: { testCaseId: result.testCaseId, datasetVersionId: dataset.currentVersionId },
      select: { testCaseId: true },
    })) !== null;

  if (opts.action === "update_existing_case") {
    if (!originatingCaseLive) throw new NoOriginatingCase();
    return publishDatasetVersion({
      datasetId: originatingDatasetId,
      projectId: opts.projectId,
      createdBy: opts.addedBy ?? null,
      idempotencyKey: opts.idempotencyKey ?? null,
      transform: (current) => {
        // Update expected/input/metadata only as explicitly supplied; the stable
        // logical testCaseId is preserved, so lineage is unbroken.
        const cases = current.map((c) =>
          c.testCaseId === result.testCaseId
            ? {
                ...c,
                input: inputProvided ? encodeEditedText(c.input, opts.input ?? "") : c.input,
                expected: resolveExpected(c.expected),
                metadata: metadataProvided ? opts.metadata : c.metadata,
              }
            : c,
        );
        return { cases, focusTestCaseId: result.testCaseId };
      },
    });
  }

  // save_new_case / duplicate_as_variant → append a NEW logical case.
  const targetDatasetId = opts.datasetId ?? originatingDatasetId;

  // Circular guard: a plain save back into the originating dataset, where the case
  // still exists, is a duplicate — refuse and direct the client to update instead.
  if (
    opts.action === "save_new_case" &&
    targetDatasetId === originatingDatasetId &&
    originatingCaseLive
  ) {
    throw new CircularSaveConflict(result.testCaseId);
  }

  // The pre-image the case id is hashed from — the target dataset's stable key
  // (see resolveDatasetKey). Reuse the row already fetched above when the target IS the
  // originating dataset; only a save into a DIFFERENT dataset needs a fresh lookup.
  // (publishDatasetVersion re-validates the dataset exists.)
  const targetDataset =
    targetDatasetId === originatingDatasetId
      ? dataset
      : await prisma.dataset.findFirst({
          where: { id: targetDatasetId, projectId: opts.projectId },
          select: { key: true, name: true },
        });
  // Fail fast rather than fabricating a key from the id: a made-up key would hash a
  // `tc_` id no SDK author could reproduce. (publishDatasetVersion re-validates too.)
  if (!targetDataset) throw new DatasetNotFound();
  const targetDatasetKey = resolveDatasetKey(targetDataset);

  // The case the result ran, in the version its run pinned. The result holds only text, so
  // the case's own values say whether that text is a string or JSON: an object input stays an
  // object in the new case, and the string "42" stays a string.
  const source = await prisma.testCase.findFirst({
    where: { testCaseId: result.testCaseId, datasetVersionId: run.datasetVersionId },
    select: { input: true, expected: true, metadata: true },
  });

  // An input the caller didn't give is copied as the case stored it, not read from the result,
  // which holds a null one as an empty string.
  const input = source
    ? inputProvided
      ? encodeEditedText(source.input, opts.input ?? "")
      : source.input
    : encodeResultText(inputProvided ? (opts.input ?? "") : result.input);

  const newSeedBase: Omit<TestCaseSeed, "testCaseId"> = {
    input,
    // A brand-new case: expected defaults to null (never the candidate) unless set.
    expected:
      opts.useCandidateAsExpected || expectedProvided ? resolveExpected(source?.expected) : null,
    metadata: metadataProvided ? opts.metadata : (source?.metadata ?? null),
    review: "needs_review",
    captureReason: "manual",
    sourceTraceId: result.traceId ?? null,
    sourceSpanId: null,
    sourceSpanName: null,
    sourceSpanKind: null,
    sourceRunId: result.runId,
    sourceResultId: result.id,
    addedBy: opts.addedBy ?? null,
  };
  // Canonical-JSON of the case's native input — what the id is hashed from, matching an SDK
  // author whose SDK canonicalizes the native input. A lone UTF-16
  // surrogate can't be canonicalized; the LoneSurrogateError it throws propagates to the
  // route, which maps it to a 400 (a caller-fixable input) instead of an uncaught 500.
  const canonicalInput = canonicalJson(decodeJsonValue(input));

  return publishDatasetVersion({
    datasetId: targetDatasetId,
    projectId: opts.projectId,
    createdBy: opts.addedBy ?? null,
    idempotencyKey: opts.idempotencyKey ?? null,
    transform: (current) => {
      // CONTENT-addressed id (parity with the SDK's `stableCaseId`): the same input saved
      // here and pushed from the SDK under the same dataset key converge on one `tc_` id,
      // so re-publishing matches (upsert on id) instead of duplicating. `occurrence` is the
      // first slot whose id is still free, mirroring the SDK so a gap left by a delete
      // never re-mints a live id.
      const { testCaseId } = nextCaseId(current, targetDatasetKey, canonicalInput);
      const newSeed: TestCaseSeed = { testCaseId, ...newSeedBase };
      return { cases: [...current, newSeed], focusTestCaseId: testCaseId };
    },
  });
}
