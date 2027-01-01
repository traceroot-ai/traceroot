/**
 * Local SDK dataset-authoring + lifecycle contract exerciser.
 *
 * Drives the real public dataset routes (A1–A5) and the new run-lifecycle routes
 * (B1/B3/B4) end to end against the in-memory fake prisma — proving the pieces the
 * SDK's remote paths depend on: client-id idempotency, one-call-one-version
 * publishing, optimistic-concurrency 409s, idempotent republish, the batch cap,
 * additive per-scorer scores, and the cancelled run status.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("next/server", () => ({
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
  NextRequest: class {},
}));

vi.mock("@/lib/server/cloud", () => ({ isCloud: () => true }));
vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  const { fakePrisma } = await import("@/lib/eval/__tests__/fake-prisma");
  return { ...actual, prisma: fakePrisma };
});

import { fakePrisma } from "@/lib/eval/__tests__/fake-prisma";
import { hashApiKey } from "@/lib/api-keys";
import { GET as listDatasets, POST as upsertDataset } from "./datasets/route";
import { PATCH as patchDataset } from "./datasets/[datasetId]/route";
import { POST as publishVersion, GET as listVersions } from "./datasets/[datasetId]/versions/route";
import { GET as readVersion } from "./dataset-versions/[versionId]/route";
import { POST as completeRun } from "./evaluation-runs/[runId]/complete/route";
import { POST as addScore } from "./evaluation-runs/[runId]/results/[testCaseId]/scores/route";

const API_KEY = "tr-test-key";
const OTHER_KEY = "tr-other-key";
const PROJECT_ID = "proj_1";
const OTHER_PROJECT = "proj_2";

function req(body: unknown, key = API_KEY) {
  return {
    headers: new Headers({
      authorization: `Bearer ${key}`,
      "X-Internal-Secret": process.env.INTERNAL_API_SECRET!,
    }),
    url: "https://x/api/public/datasets",
    json: async () => body,
  } as unknown as Request;
}
function getReq(query = "", key = API_KEY) {
  return {
    headers: new Headers({
      authorization: `Bearer ${key}`,
      "X-Internal-Secret": process.env.INTERNAL_API_SECRET!,
    }),
    url: `https://x/api/public/datasets${query}`,
  } as unknown as Request;
}
async function readJson(res: { json: () => Promise<unknown> }) {
  return res.json() as Promise<Record<string, unknown>>;
}
const dsParams = (datasetId: string) => ({ params: Promise.resolve({ datasetId }) });
const versionParams = (versionId: string) => ({ params: Promise.resolve({ versionId }) });
const resultParams = (runId: string, testCaseId: string) => ({
  params: Promise.resolve({ runId, testCaseId }),
});

beforeEach(() => {
  fakePrisma.reset();
  // Shaped as `resolveApiKeyProject` reads a key: the joined project carries the
  // name and workspace the Bearer public API reports back, and `scope` is the
  // narrow one an SDK credential actually has.
  fakePrisma.accessKey.rows.push(
    {
      id: "ak_1",
      secretHash: hashApiKey(API_KEY),
      projectId: PROJECT_ID,
      scope: "ingest",
      expireTime: null,
      project: {
        id: PROJECT_ID,
        name: PROJECT_ID,
        deleteTime: null,
        workspace: { id: "ws_1" },
      },
    },
    {
      id: "ak_2",
      secretHash: hashApiKey(OTHER_KEY),
      projectId: OTHER_PROJECT,
      scope: "ingest",
      expireTime: null,
      project: {
        id: OTHER_PROJECT,
        name: OTHER_PROJECT,
        deleteTime: null,
        workspace: { id: "ws_2" },
      },
    },
  );
});

describe("A2: upsert a dataset by client id", () => {
  it("creates once, then returns the existing dataset idempotently", async () => {
    const first = await upsertDataset(req({ dataset_id: "ds_01", name: "billing-routing" }));
    expect(first.status).toBe(201);
    expect(fakePrisma.dataset.rows).toHaveLength(1);

    const again = await upsertDataset(
      req({ dataset_id: "ds_01", name: "billing-routing-renamed" }),
    );
    expect(again.status).toBe(200);
    expect(fakePrisma.dataset.rows).toHaveLength(1); // no duplicate
    expect((await readJson(again)).dataset_id).toBe("ds_01");
  });

  it("lets another project independently own the same client id (project-scoped, not global)", async () => {
    // client_dataset_id is unique per PROJECT (uq_dataset_project_client_id), not
    // globally, so a second project reusing "ds_shared" creates its own row
    // rather than colliding with — or ever being able to observe — the first
    // project's. See the docstring on POST /api/public/datasets.
    const mine = await upsertDataset(req({ dataset_id: "ds_shared", name: "mine" }));
    expect(mine.status).toBe(201);
    const theirs = await upsertDataset(req({ dataset_id: "ds_shared", name: "theirs" }, OTHER_KEY));
    expect(theirs.status).toBe(201);
    expect((await readJson(theirs)).name).toBe("theirs");

    const rows = fakePrisma.dataset.rows.filter((d) => d.clientDatasetId === "ds_shared");
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.projectId))).toEqual(new Set([PROJECT_ID, OTHER_PROJECT]));
  });
});

describe("A4: publish an immutable version from changes", () => {
  beforeEach(async () => {
    await upsertDataset(req({ dataset_id: "ds1", name: "billing" }));
  });

  it("publishes one version and folds upsert/delete over the base", async () => {
    const res = await publishVersion(
      req({
        base_version_id: null,
        changes: [
          { op: "upsert", test_case_id: "tc_1", input: "double charge", expected: "billing" },
          { op: "upsert", test_case_id: "tc_2", input: "where is my order" },
        ],
      }),
      dsParams("ds1"),
    );
    expect(res.status).toBe(201);
    const body = await readJson(res);
    expect(body.case_count).toBe(2);
    expect(body.version_number).toBe(1);
    const versionId = body.dataset_version_id as string;

    // Dataset now points at the new version. Looked up by clientDatasetId, not
    // id: "ds1" is the SDK's client-supplied id, deliberately not the row's own
    // (auto-generated) primary key — see datasets/route.ts's docstring.
    const ds = fakePrisma.dataset.rows.find((d) => d.clientDatasetId === "ds1")!;
    expect(ds.currentVersionId).toBe(versionId);

    // A second publish based on the new version: edit tc_1, delete tc_2, add tc_3.
    const res2 = await publishVersion(
      req({
        base_version_id: versionId,
        changes: [
          { op: "upsert", test_case_id: "tc_1", input: "double charge", expected: "refunds" },
          { op: "delete", test_case_id: "tc_2" },
          { op: "upsert", test_case_id: "tc_3", input: "cancel please" },
        ],
      }),
      dsParams("ds1"),
    );
    expect(res2.status).toBe(201);
    const body2 = await readJson(res2);
    expect(body2.case_count).toBe(2); // tc_1 (edited) + tc_3; tc_2 dropped
    const v2 = body2.dataset_version_id as string;
    const v2Cases = fakePrisma.testCase.rows.filter((c) => c.datasetVersionId === v2);
    expect(v2Cases.map((c) => c.testCaseId).sort()).toEqual(["tc_1", "tc_3"]);
    // Stored JSON-encoded (a genuine string is quoted); decodes back to "refunds".
    expect(v2Cases.find((c) => c.testCaseId === "tc_1")!.expected).toBe('"refunds"');
    // The first version still holds its original two cases (immutable).
    expect(fakePrisma.testCase.rows.filter((c) => c.datasetVersionId === versionId)).toHaveLength(
      2,
    );
  });

  it("keeps the originating run and result when an SDK edits a case saved from a result", async () => {
    const first = await publishVersion(
      req({ base_version_id: null, changes: [{ op: "upsert", test_case_id: "tc_1", input: "x" }] }),
      dsParams("ds1"),
    );
    const base = (await readJson(first)).dataset_version_id;
    // The UI records these links when saving a result. The SDK never sends them.
    const source = { sourceRunId: "run1", sourceResultId: "res1" };
    const original = fakePrisma.testCase.rows.find((c) => c.datasetVersionId === base)!;
    Object.assign(original, source);

    const edited = await publishVersion(
      req({
        base_version_id: base,
        changes: [{ op: "upsert", test_case_id: "tc_1", input: "x", expected: "corrected" }],
      }),
      dsParams("ds1"),
    );
    expect(edited.status).toBe(201);
    const next = (await readJson(edited)).dataset_version_id;
    expect(fakePrisma.testCase.rows.find((c) => c.datasetVersionId === next)).toMatchObject({
      ...source,
      expected: '"corrected"',
    });
    expect(original.expected).toBeNull();
  });

  it("rejects a stale EXPLICIT base_version_id with 409 and the current version", async () => {
    const first = await publishVersion(
      req({ base_version_id: null, changes: [{ op: "upsert", test_case_id: "tc_1", input: "x" }] }),
      dsParams("ds1"),
    );
    const current = (await readJson(first)).dataset_version_id;

    // A caller that NAMES a base (optimistic concurrency) still conflicts when that base is no
    // longer current. Only an explicit (string) base is concurrency-checked; a null base is the
    // SDK's content-addressed upsert (covered below).
    const conflict = await publishVersion(
      req({
        base_version_id: "dsv_stale",
        changes: [{ op: "upsert", test_case_id: "tc_2", input: "y" }],
      }),
      dsParams("ds1"),
    );
    expect(conflict.status).toBe(409);
    const body = await readJson(conflict);
    expect(body.error).toBe("conflict");
    expect(body.current_version_id).toBe(current);
  });

  it("content-addressed (base=null): identical content reuses the version, changed content appends", async () => {
    const first = await publishVersion(
      req({ base_version_id: null, changes: [{ op: "upsert", test_case_id: "tc_1", input: "x" }] }),
      dsParams("ds1"),
    );
    expect(first.status).toBe(201);
    const v1 = (await readJson(first)).dataset_version_id;

    // Same content again (e.g. a second run of the same dataset) → the SAME version, no fork.
    const same = await publishVersion(
      req({ base_version_id: null, changes: [{ op: "upsert", test_case_id: "tc_1", input: "x" }] }),
      dsParams("ds1"),
    );
    expect(same.status).toBe(200);
    expect((await readJson(same)).dataset_version_id).toBe(v1);

    // Changed content → a NEW version; versioning is how a changed dataset under one id is handled.
    const changed = await publishVersion(
      req({ base_version_id: null, changes: [{ op: "upsert", test_case_id: "tc_1", input: "y" }] }),
      dsParams("ds1"),
    );
    expect(changed.status).toBe(201);
    expect((await readJson(changed)).dataset_version_id).not.toBe(v1);
  });

  it("returns the same version for a retried idempotency_key", async () => {
    const payload = {
      base_version_id: null,
      idempotency_key: "publish-1",
      changes: [{ op: "upsert", test_case_id: "tc_1", input: "x" }],
    };
    const first = await publishVersion(req(payload), dsParams("ds1"));
    expect(first.status).toBe(201);
    const versionId = (await readJson(first)).dataset_version_id;

    const retry = await publishVersion(req(payload), dsParams("ds1"));
    expect(retry.status).toBe(200); // replayed, not created
    expect((await readJson(retry)).dataset_version_id).toBe(versionId);
    expect(fakePrisma.datasetVersion.rows).toHaveLength(1);
  });

  it("rejects an over-cap batch with 413 and the limit", async () => {
    const changes = Array.from({ length: 1001 }, (_, i) => ({
      op: "upsert" as const,
      test_case_id: `tc_${i}`,
      input: "x",
    }));
    const res = await publishVersion(req({ base_version_id: null, changes }), dsParams("ds1"));
    expect(res.status).toBe(413);
    expect((await readJson(res)).limit).toBe(1000);
  });

  it("stores input/expected JSON-encoded so native types round-trip (real SDK payloads)", async () => {
    // The SDK sends native JSON values; the backend must not lose type info. A genuine
    // JSON-looking string must be stored quoted so it is distinguishable from the value.
    await publishVersion(
      req({
        base_version_id: null,
        changes: [
          { op: "upsert", test_case_id: "tc_obj", input: { a: 1, b: [2, 3] } },
          { op: "upsert", test_case_id: "tc_num", input: 42 },
          { op: "upsert", test_case_id: "tc_bool", input: true },
          { op: "upsert", test_case_id: "tc_str", input: "hello" },
          { op: "upsert", test_case_id: "tc_jsonstr", input: "123", expected: "true" },
        ],
      }),
      dsParams("ds1"),
    );
    const stored = (id: string) =>
      fakePrisma.testCase.rows.filter((c) => c.testCaseId === id).at(-1);
    expect(stored("tc_obj")!.input).toBe('{"a":1,"b":[2,3]}');
    expect(stored("tc_num")!.input).toBe("42");
    expect(stored("tc_bool")!.input).toBe("true");
    // Genuine strings are quoted, so "123"/"hello" never read back as a number/JSON.
    expect(stored("tc_str")!.input).toBe('"hello"');
    expect(stored("tc_jsonstr")!.input).toBe('"123"');
    expect(stored("tc_jsonstr")!.expected).toBe('"true"');
  });
});

describe("A4→pull: native JSON round-trips through the real WRITE + READ routes", () => {
  beforeEach(async () => {
    await upsertDataset(req({ dataset_id: "ds1", name: "billing" }));
  });

  // The SDK pushes native JSON and pulls it back native (push_dataset / pull_dataset
  // are pass-through; the backend owns the single encode/decode at the storage seam).
  // This drives BOTH real public routes so the whole boundary — not just the stored
  // encoding — is proven to preserve every JSON type, incl. JSON-looking strings.
  it("preserves strings, JSON-looking strings, numbers, booleans, null, lists, objects, and structured expected", async () => {
    const publish = await publishVersion(
      req({
        base_version_id: null,
        changes: [
          { op: "upsert", test_case_id: "tc_str", input: "hello world" },
          // A genuine string that merely looks like JSON must stay a string, not
          // become the number 123 / the boolean true / an object.
          { op: "upsert", test_case_id: "tc_jsonstr_num", input: "123" },
          { op: "upsert", test_case_id: "tc_jsonstr_bool", input: "true" },
          { op: "upsert", test_case_id: "tc_jsonstr_obj", input: '{"not":"parsed"}' },
          { op: "upsert", test_case_id: "tc_num", input: 42 },
          { op: "upsert", test_case_id: "tc_float", input: 3.5 },
          { op: "upsert", test_case_id: "tc_bool", input: false },
          { op: "upsert", test_case_id: "tc_null", input: null },
          { op: "upsert", test_case_id: "tc_list", input: [1, "two", { three: 3 }] },
          {
            op: "upsert",
            test_case_id: "tc_obj",
            input: { a: 1, nested: { b: [true, null] } },
            // A structured (object) expected value must round-trip too.
            expected: { verdict: "pass", score: 0.9 },
            metadata: { captured_from: "prod" },
            source_trace_id: "tr_src_1",
            source_span_id: "sp_src_1",
          },
          { op: "upsert", test_case_id: "tc_expect_null", input: "x", expected: null },
        ],
      }),
      dsParams("ds1"),
    );
    expect(publish.status).toBe(201);
    const versionId = (await readJson(publish)).dataset_version_id as string;

    // Pull the immutable snapshot back through the real public READ route.
    const read = await readVersion(getReq("", API_KEY), versionParams(versionId));
    expect(read.status).toBe(200);
    const body = await readJson(read);
    const items = body.items as Array<Record<string, unknown>>;
    const item = (id: string) => items.find((i) => i.test_case_id === id)!;

    // Native types survive the write→read round-trip exactly.
    expect(item("tc_str").input).toBe("hello world");
    expect(item("tc_jsonstr_num").input).toBe("123"); // string, NOT number 123
    expect(item("tc_jsonstr_bool").input).toBe("true"); // string, NOT boolean true
    expect(item("tc_jsonstr_obj").input).toBe('{"not":"parsed"}'); // string, NOT object
    expect(item("tc_num").input).toBe(42);
    expect(item("tc_float").input).toBe(3.5);
    expect(item("tc_bool").input).toBe(false);
    expect(item("tc_null").input).toBeNull();
    expect(item("tc_list").input).toEqual([1, "two", { three: 3 }]);
    expect(item("tc_obj").input).toEqual({ a: 1, nested: { b: [true, null] } });

    // Structured expected + provenance + native metadata are all returned.
    expect(item("tc_obj").expected).toEqual({ verdict: "pass", score: 0.9 });
    expect(item("tc_obj").metadata).toEqual({ captured_from: "prod" });
    expect(item("tc_obj").source_trace_id).toBe("tr_src_1");
    expect(item("tc_obj").source_span_id).toBe("sp_src_1");
    // An explicit-null expected reads back as null (not the string "null").
    expect(item("tc_expect_null").expected).toBeNull();
  });
});

describe("A1/A5: listing", () => {
  it("actually paginates: a next_cursor page returns the remaining dataset exactly once", async () => {
    // Built through the real write route (not hand-pushed rows) so `updateTime`
    // — which the list route reads — is stamped the way `upsertDataset` really
    // stamps it, not asserted into existence by the fixture.
    await upsertDataset(req({ dataset_id: "ds_a", name: "a" }));
    await upsertDataset(req({ dataset_id: "ds_b", name: "b" }));
    await upsertDataset(req({ dataset_id: "ds_c", name: "c" }));

    const page1 = await readJson(await listDatasets(getReq("?limit=2")));
    const page1Ids = (page1.datasets as Array<Record<string, unknown>>).map((d) => d.dataset_id);
    expect(page1Ids).toHaveLength(2);
    expect(page1.next_cursor).not.toBeNull();

    // Feed the cursor back in: the SDK's actual pagination loop. The third
    // dataset must come back exactly once, on this page and no other, and this
    // (last) page's next_cursor must be null.
    const page2 = await readJson(
      await listDatasets(getReq(`?limit=2&cursor=${page1.next_cursor}`)),
    );
    const page2Ids = (page2.datasets as Array<Record<string, unknown>>).map((d) => d.dataset_id);
    expect(page2Ids).toHaveLength(1);
    expect(page2.next_cursor).toBeNull();

    const allIds = [...page1Ids, ...page2Ids];
    expect(new Set(allIds)).toEqual(new Set(["ds_a", "ds_b", "ds_c"]));
    expect(allIds).toHaveLength(3); // no repeat, none skipped

    const all = await listDatasets(getReq("?limit=50"));
    expect((await readJson(all)).next_cursor).toBeNull();
  });

  it("lists a dataset's versions newest-first with case counts", async () => {
    await upsertDataset(req({ dataset_id: "ds1", name: "billing" }));
    await publishVersion(
      req({ base_version_id: null, changes: [{ op: "upsert", test_case_id: "tc_1", input: "x" }] }),
      dsParams("ds1"),
    );
    const res = await listVersions(getReq("", API_KEY), dsParams("ds1"));
    const body = await readJson(res);
    const versions = body.versions as Array<Record<string, unknown>>;
    expect(versions).toHaveLength(1);
    expect(versions[0].version_number).toBe(1);
    expect(versions[0].case_count).toBe(1);
    expect(versions[0].is_current).toBe(true);
  });
});

describe("A3: patch dataset metadata", () => {
  it("updates name/description/metadata without touching versions", async () => {
    await upsertDataset(req({ dataset_id: "ds1", name: "billing" }));
    const res = await patchDataset(
      req({ name: "billing-v2", description: "routing tickets" }),
      dsParams("ds1"),
    );
    expect(res.status).toBe(200);
    expect((await readJson(res)).name).toBe("billing-v2");
    expect(fakePrisma.datasetVersion.rows).toHaveLength(0);
  });
});

describe("B3: additive scores", () => {
  beforeEach(() => {
    // The result's run, as its foreign key requires: the scores route reads its status.
    fakePrisma.evaluationRun.rows.push({ id: "run1", projectId: PROJECT_ID, status: "running" });
    fakePrisma.evaluationResult.rows.push({
      id: "res1",
      runId: "run1",
      evaluationId: "eval1",
      projectId: PROJECT_ID,
      testCaseId: "tc_1",
    });
  });

  it("merges a per-scorer score on (name, version) instead of duplicating", async () => {
    await addScore(
      req({ scorer_name: "helpfulness", scorer_version: "v2", numeric_value: 0.8 }),
      resultParams("run1", "tc_1"),
    );
    await addScore(
      req({ scorer_name: "helpfulness", scorer_version: "v2", numeric_value: 0.95 }),
      resultParams("run1", "tc_1"),
    );
    const scores = fakePrisma.score.rows.filter((s) => s.resultId === "res1");
    expect(scores).toHaveLength(1); // merged
    expect(scores[0].numericValue).toBe(0.95);
  });

  it("keys on scorer_version too — a second version is a distinct row, not a merge", async () => {
    // Same scorer NAME, two different versions: this must NOT collapse the way
    // two reports of the same (name, version) do above, or a second scorer
    // version silently overwrites/drops the first (the bug live at
    // comparison.ts's `m.set(s.scorerName, s)`, keyed on name alone).
    await addScore(
      req({ scorer_name: "helpfulness", scorer_version: "v2", numeric_value: 0.8 }),
      resultParams("run1", "tc_1"),
    );
    await addScore(
      req({ scorer_name: "helpfulness", scorer_version: "v3", numeric_value: 0.95 }),
      resultParams("run1", "tc_1"),
    );
    const scores = fakePrisma.score.rows.filter((s) => s.resultId === "res1");
    expect(scores).toHaveLength(2);
    expect(scores.find((s) => s.scorerVersion === "v2")!.numericValue).toBe(0.8);
    expect(scores.find((s) => s.scorerVersion === "v3")!.numericValue).toBe(0.95);
  });

  it("404s a score for a result that does not exist", async () => {
    const res = await addScore(
      req({ scorer_name: "x", scorer_version: "v1", numeric_value: 1 }),
      resultParams("run1", "missing"),
    );
    expect(res.status).toBe(404);
  });
});

describe("B2: /complete is replay-safe and terminal", () => {
  it("keeps the first completedAt across a replay, and rejects reopening a finished run", async () => {
    // Neither this file nor eval-reporting.exerciser.test.ts ever replayed
    // /complete before — every run in both suites was completed exactly once,
    // so the terminal guard at complete/route.ts:35-44 was untouched by any test.
    fakePrisma.evaluationRun.rows.push({ id: "run1", projectId: PROJECT_ID, status: "running" });
    const complete = (body: unknown) =>
      completeRun(req(body), { params: Promise.resolve({ runId: "run1" }) });

    const first = await complete({ status: "completed" });
    expect(first.status).toBe(200);
    const afterFirst = fakePrisma.evaluationRun.rows.find((r) => r.id === "run1")!;
    expect(afterFirst.completedAt).toBeInstanceOf(Date);
    const firstCompletedAt = afterFirst.completedAt as Date;

    // A retried completion is accepted — the SDK completing a second time is the
    // normal retry shape — as a replay: it keeps the status the run finished with
    // and must not re-stamp the finish time.
    const replay = await complete({ status: "failed" });
    expect(replay.status).toBe(200);
    expect((await readJson(replay)).status).toBe("completed");
    const afterReplay = fakePrisma.evaluationRun.rows.find((r) => r.id === "run1")!;
    expect(afterReplay.status).toBe("completed");
    expect(afterReplay.completedAt).toEqual(firstCompletedAt);

    // A finished run can never be walked back to "running".
    const reopen = await complete({ status: "running" });
    expect(reopen.status).toBe(409);
    expect((await readJson(reopen)).error as string).toContain("cannot be reopened");
    expect(fakePrisma.evaluationRun.rows.find((r) => r.id === "run1")!.status).toBe("completed");
  });
});

describe("B1: cancelled run status", () => {
  it("accepts cancelled on complete and stamps completedAt", async () => {
    fakePrisma.evaluationRun.rows.push({ id: "run1", projectId: PROJECT_ID, status: "running" });
    const res = await completeRun(req({ status: "cancelled" }), {
      params: Promise.resolve({ runId: "run1" }),
    });
    expect(res.status).toBe(200);
    const run = fakePrisma.evaluationRun.rows.find((r) => r.id === "run1")!;
    expect(run.status).toBe("cancelled");
    expect(run.completedAt).toBeInstanceOf(Date);
  });
});

describe("a version's cases are paged, and the page size is capped server-side", () => {
  /**
   * Publish `n` cases into one version and return its id. A publish carries at most 1000
   * changes and each version carries the previous one's cases forward, so a larger set is
   * built from successive publishes and the last version holds all of them.
   */
  async function publishCases(n: number): Promise<string> {
    fakePrisma.dataset.rows.push({
      id: "ds_big",
      clientDatasetId: "ds_big",
      projectId: PROJECT_ID,
      name: "big",
    });
    let versionId: string | null = null;
    for (let start = 0; start < n; start += 1000) {
      const res = await publishVersion(
        req({
          base_version_id: versionId,
          changes: Array.from({ length: Math.min(1000, n - start) }, (_, j) => ({
            op: "upsert",
            test_case_id: `tc_${String(start + j).padStart(4, "0")}`,
            input: `case ${start + j}`,
          })),
        }),
        dsParams("ds_big"),
      );
      expect(res.status).toBe(201);
      versionId = (await readJson(res)).dataset_version_id as string;
    }
    return versionId as string;
  }

  it("returns a bounded page and a cursor that walks the rest", async () => {
    const versionId = await publishCases(7);

    const first = await readJson(await readVersion(getReq("?limit=3"), versionParams(versionId)));
    expect((first.items as unknown[]).length).toBe(3);
    expect(first.next_cursor).toBeTruthy();

    const second = await readJson(
      await readVersion(getReq(`?limit=3&cursor=${first.next_cursor}`), versionParams(versionId)),
    );
    expect((second.items as unknown[]).length).toBe(3);

    const third = await readJson(
      await readVersion(getReq(`?limit=3&cursor=${second.next_cursor}`), versionParams(versionId)),
    );
    expect((third.items as unknown[]).length).toBe(1);
    // Null at the end, so a client loops until it is null rather than counting.
    expect(third.next_cursor).toBeNull();

    // The three pages are the whole set, in order, with nothing repeated or skipped —
    // which is the property the total ordering exists to guarantee.
    const ids = [first, second, third].flatMap((p) =>
      (p.items as Array<Record<string, unknown>>).map((i) => i.test_case_id as string),
    );
    expect(ids).toEqual([...ids].sort());
    expect(new Set(ids).size).toBe(7);
  });

  it("clamps an absurd limit at the control plane (the gateway rejects it first)", async () => {
    // This is the BACKSTOP, not the published contract. Through the gateway an
    // out-of-range limit is a 422 — asserted in tests/rest/test_public_eval_gateway.py,
    // matching every other public paged read. This layer only guarantees that a request
    // which somehow bypasses the gateway still cannot pull an unbounded body.
    // More cases than the cap, so an unclamped read would return all 1001 and no cursor.
    const versionId = await publishCases(1001);
    const body = await readJson(
      await readVersion(getReq("?limit=999999"), versionParams(versionId)),
    );
    expect((body.items as unknown[]).length).toBe(1000);
    expect(body.next_cursor).toBeTruthy();
  });

  it("reads a fractional limit as a page of one, not an empty page that claims more", async () => {
    const versionId = await publishCases(3);
    const res = await readVersion(getReq("?limit=0.5"), versionParams(versionId));
    expect(res.status).toBe(200);
    const body = await readJson(res);
    expect((body.items as unknown[]).length).toBe(1);
    expect(body.next_cursor).toBeTruthy();
  });

  it("returns the whole version when neither limit nor cursor is given", async () => {
    // The released SDKs pull a snapshot with ONE request and never follow next_cursor. A
    // default page here would silently hand them the first 200 cases as the whole dataset.
    const versionId = await publishCases(250);
    const body = await readJson(await readVersion(getReq(""), versionParams(versionId)));
    expect((body.items as unknown[]).length).toBe(250);
    expect(body.next_cursor).toBeNull();
  });

  it("pages at the default size once the caller pages at all", async () => {
    // More than two default pages, so each page's size is the bound and not a remainder.
    const versionId = await publishCases(450);
    const first = await readJson(await readVersion(getReq("?limit=abc"), versionParams(versionId)));
    expect((first.items as unknown[]).length).toBe(200);
    expect(first.next_cursor).toBeTruthy();
    // A cursor alone is paging too: it continues at the default size of 200.
    const second = await readJson(
      await readVersion(getReq(`?cursor=${first.next_cursor}`), versionParams(versionId)),
    );
    expect((second.items as unknown[]).length).toBe(200);
    expect(second.next_cursor).toBeTruthy();
  });

  it("defaults to a bounded page when limit is nonsense", async () => {
    const versionId = await publishCases(3);
    for (const q of ["?limit=0", "?limit=-4", "?limit=abc"]) {
      const body = await readJson(await readVersion(getReq(q), versionParams(versionId)));
      expect((body.items as unknown[]).length).toBe(3);
    }
  });
});

describe("a cursor that is not in the set being paged is refused, never read as the end", () => {
  async function publish(datasetId: string, n: number, key = API_KEY): Promise<string> {
    await upsertDataset(req({ dataset_id: datasetId, name: datasetId }, key));
    const res = await publishVersion(
      req(
        {
          base_version_id: null,
          changes: Array.from({ length: n }, (_, i) => ({
            op: "upsert",
            test_case_id: `${datasetId}_tc_${i}`,
            input: `case ${i}`,
          })),
        },
        key,
      ),
      dsParams(datasetId),
    );
    expect(res.status).toBe(201);
    return (await readJson(res)).dataset_version_id as string;
  }

  it("refuses another version's case cursor, and a stale one, on the version read", async () => {
    const a = await publish("ds_a", 3);
    const b = await publish("ds_b", 3);
    const pageA = await readJson(await readVersion(getReq("?limit=1"), versionParams(a)));
    expect(pageA.next_cursor).toBeTruthy();

    for (const cursor of [pageA.next_cursor as string, "row_that_never_existed"]) {
      const res = await readVersion(getReq(`?limit=1&cursor=${cursor}`), versionParams(b));
      expect(res.status).toBe(400);
      expect((await readJson(res)).error).toBe("Invalid cursor");
    }
  });

  it("refuses another project's dataset as a cursor on the dataset list", async () => {
    await publish("ds_mine", 1);
    await publish("ds_theirs", 1, OTHER_KEY);
    const theirs = fakePrisma.dataset.rows.find((d) => d.clientDatasetId === "ds_theirs")!;
    const res = await listDatasets(getReq(`?limit=1&cursor=${theirs.id}`));
    expect(res.status).toBe(400);
  });

  it("refuses another dataset's version as a cursor on the version list", async () => {
    await publish("ds_a", 1);
    const otherVersion = await publish("ds_b", 1);
    const res = await listVersions(getReq(`?limit=1&cursor=${otherVersion}`), dsParams("ds_a"));
    expect(res.status).toBe(400);
  });
});
