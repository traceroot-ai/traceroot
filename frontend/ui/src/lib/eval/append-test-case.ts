/**
 * Append one test case to a dataset by publishing a new version: the one path the web
 * app's "Save as test case" route and the save-from-trace write service share.
 *
 * It owns the case id (content-addressed, as the SDK derives it), the stored encoding
 * (JSON-encoded text) and the (trace, span) dedupe. The dedupe runs inside the publish
 * transform, so it reads the same `current` cases the publish copies forward: a case
 * that another save published a moment earlier is found there, instead of slipping past
 * a check made before the transaction. A duplicate throws a sentinel out of the
 * transform, which rolls the transaction back before anything is written.
 */
import { LoneSurrogateError, canonicalJson } from "./canonical";
import { nextCaseId, resolveDatasetKey } from "./case-id";
import { encodeJsonValue } from "./json-value";
import { isPrismaKnownError, prismaErrorTarget } from "./prisma-errors";
import { VersionConflict, publishDatasetVersion, type TestCaseSeed } from "./versions";

/**
 * Where a case came from. Open on purpose: later provenance joins this object
 * rather than reshaping the helper's arguments.
 */
export interface TestCaseSource {
  traceId?: string | null;
  spanId?: string | null;
  spanName?: string | null;
  spanKind?: string | null;
}

/** A new case as its caller holds it: native text values, encoded here. */
export interface NewTestCase {
  input: string;
  /** null leaves the case without an expected output. */
  expected: string | null;
  metadata: Record<string, unknown> | null;
  review: string;
  captureReason: string;
  addedBy: string | null;
  source: TestCaseSource;
}

type PublishedVersion = Awaited<ReturnType<typeof publishDatasetVersion>>;

export type AppendTestCaseResult =
  /** A new version was published holding the new case. */
  | { created: true; testCase: TestCaseSeed; published: PublishedVersion }
  /** The (trace, span) is already a case in `versionId`, the dataset's current version; nothing was written. */
  | { created: false; testCase: TestCaseSeed; versionId: string };

/** The input cannot be canonicalized (a lone UTF-16 surrogate), so no case id can be derived from it. */
export class InvalidTestCaseInput extends Error {
  constructor() {
    super("Input contains invalid Unicode");
    this.name = "InvalidTestCaseInput";
  }
}

/** Thrown out of the publish transform to roll it back when the source is already a case. */
class DuplicateSource extends Error {
  constructor(
    readonly existing: TestCaseSeed,
    readonly versionId: string,
  ) {
    super("This source is already a test case");
    this.name = "DuplicateSource";
  }
}

export async function appendTestCase(opts: {
  projectId: string;
  /** The dataset row (its `key ?? name` is what case ids are hashed from). */
  dataset: { id: string; key: string | null; name: string };
  /** Recorded on the version. */
  createdBy: string | null;
  note: string;
  testCase: NewTestCase;
}): Promise<AppendTestCaseResult> {
  const c = opts.testCase;
  const { traceId = null, spanId = null, spanName = null, spanKind = null } = c.source;
  const datasetKey = resolveDatasetKey(opts.dataset);
  let added: TestCaseSeed | undefined;
  try {
    const published = await publishDatasetVersion({
      datasetId: opts.dataset.id,
      projectId: opts.projectId,
      createdBy: opts.createdBy,
      note: opts.note,
      transform: (current, { currentVersionId }) => {
        // Any case already captured from this (trace, span) is the duplicate, whatever
        // its input or expected: the rule the save route has always applied.
        if (traceId && spanId && currentVersionId) {
          const existing = current.find(
            (s) => s.sourceTraceId === traceId && s.sourceSpanId === spanId,
          );
          if (existing) throw new DuplicateSource(existing, currentVersionId);
        }
        // CONTENT-addressed id (parity with the SDK's `stableCaseId`): the same input
        // authored in the UI and pushed from the SDK under the same dataset key converge
        // on one `tc_` id. `occurrence` takes the first slot whose id is still free,
        // mirroring the SDK so a gap left by a delete never re-mints a live id.
        const { testCaseId } = nextCaseId(current, datasetKey, canonicalInput(c.input));
        added = {
          testCaseId,
          // Stored JSON-ENCODED, the one on-disk encoding for these columns. Written raw,
          // the text "123" would come back from the public API as the number 123.
          input: encodeJsonValue(c.input),
          expected: c.expected === null ? null : encodeJsonValue(c.expected),
          metadata: c.metadata,
          review: c.review,
          captureReason: c.captureReason,
          sourceTraceId: traceId,
          sourceSpanId: spanId,
          sourceSpanName: spanName,
          sourceSpanKind: spanKind,
          addedBy: c.addedBy,
        };
        return { focusTestCaseId: testCaseId, cases: [...current, added] };
      },
    });
    return { created: true, testCase: added!, published };
  } catch (err) {
    if (err instanceof DuplicateSource) {
      return { created: false, testCase: err.existing, versionId: err.versionId };
    }
    throw err;
  }
}

/** The canonical JSON a case id is hashed from. `input` is already the native value (a string). */
function canonicalInput(input: string): string {
  try {
    return canonicalJson(input);
  } catch (e) {
    if (e instanceof LoneSurrogateError) throw new InvalidTestCaseInput();
    throw e;
  }
}

/**
 * True when a publish lost to a concurrent one on the same dataset. The compare-and-swap
 * reports that as `VersionConflict`, but under Postgres the loser usually fails earlier:
 * both publishes read the same last version number, and the second INSERT of that number
 * (or of the same version id, minted from the number and the millisecond) waits on the
 * first and then violates the unique index. Either way the dataset moved on, and a retry
 * publishes on top of the winner.
 */
export function isLostPublishRace(err: unknown): boolean {
  if (err instanceof VersionConflict) return true;
  if (!isPrismaKnownError(err, "P2002")) return false;
  const target = prismaErrorTarget(err);
  return (
    target.includes("version_number") || target.includes("dataset_versions_pkey") || target === "id"
  );
}
