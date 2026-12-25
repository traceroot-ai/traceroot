/**
 * Run-summary read — security and contract properties.
 *
 * The public `read_run` and the agent both reach this one function through the internal
 * route, so the properties a new read surface can get wrong invisibly are pinned here:
 * cross-project isolation, existence leakage, and whether "no data" survives the round
 * trip as null rather than arriving as a confident 0. The retention gate has its own suite.
 */
import { describe, it, expect, vi } from "vitest";

const holder = vi.hoisted(() => ({ prisma: {} as Record<string | symbol, unknown> }));
vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  return { ...actual, prisma: new Proxy({}, { get: (_t, prop) => holder.prisma[prop] }) };
});

import { readRunSummary } from "./run-read";

const OURS = "proj_ours";
const THEIRS = "proj_theirs";

type Row = Record<string, any>;

function run(over: Row = {}): Row {
  return {
    id: "run_1",
    projectId: OURS,
    evaluationId: "eval_1",
    runNumber: 2,
    candidateVersion: "sonnet",
    environment: "evaluation",
    status: "completed",
    datasetId: "ds_internal",
    datasetVersionId: "dv_1",
    caseCount: 2,
    scoredCount: 2,
    taskErrorCount: 0,
    scorerErrorCount: 0,
    scorers: [{ name: "acc", version: "v1" }],
    startedAt: new Date("2026-08-25T00:00:00Z"),
    completedAt: new Date("2026-08-25T00:00:05Z"),
    evaluation: { name: "Billing routing", evaluationKey: "billing-routing" },
    results: [
      {
        status: "passed",
        durationMs: 100,
        cost: null,
        scores: [
          {
            scorerName: "acc",
            scorerVersion: "v1",
            numericValue: 1,
            boolValue: null,
            stringValue: null,
            error: null,
          },
        ],
      },
    ],
    ...over,
  };
}

/** A prisma whose findFirst honours `where.projectId` — the isolation under test. */
function db(rows: Row[]) {
  const calls: Row[] = [];
  const selects: Row[] = [];
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const find = (id: string, projectId: string) =>
    rows.find((r) => r.id === id && r.projectId === projectId);
  // Honours the column filters the usage queries add: `null` and `{ not: null }`. Any other
  // `where` key throws, so a filter on the wrong column cannot pass silently.
  const FILTERED = ["traceId", "scorerMetricsDerivedAt", "scorerLlmCalls"];
  const MODELED = ["runId", "projectId", ...FILTERED];
  const matches = (r: Row, where: Row) => {
    return FILTERED.every((k) => {
      const f = where[k];
      if (f === undefined) return true;
      const v = r[k] ?? null;
      if (f === null) return v === null;
      if ("not" in f) return v !== f.not;
      throw new Error(`fake does not model where.${k} = ${JSON.stringify(f)}`);
    });
  };
  const resultsOf = (where: Row): Row[] => {
    // Checked once per query, so a run with no results still rejects an unmodeled key.
    for (const k of Object.keys(where)) {
      if (!MODELED.includes(k)) throw new Error(`fake does not model where.${k}`);
    }
    return (find(where.runId, where.projectId)?.results ?? [])
      .map((r: Row, i: number) => ({ ...r, id: r.id ?? `res_${i}` }))
      .filter((r: Row) => matches(r, where));
  };
  return {
    calls,
    selects,
    queries,
    client: {
      evaluationRun: {
        findFirst: async ({ where, select }: Row) => {
          calls.push(where);
          selects.push(select);
          const r = find(where.id, where.projectId);
          if (!r) return null;
          const { results: _results, ...header } = r;
          return header;
        },
      },
      // Derived from each fixture's `results`, so the fixtures stay whole rows while the
      // read aggregates everything in the database.
      evaluationResult: {
        groupBy: async ({ where }: Row) => {
          const counts = new Map<string, number>();
          for (const r of resultsOf(where)) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
          return [...counts].map(([status, n]) => ({ status, _count: { _all: n } }));
        },
        // Answers exactly the columns the read selects, AVG and COUNT over non-null rows
        // as Postgres does, so a metric the read forgets to select comes back undefined.
        count: async ({ where }: Row) => resultsOf(where).length,
        aggregate: async ({ where, _avg, _count, _sum }: Row) => {
          if (_sum) {
            const sums = (field: string) => {
              const xs = resultsOf(where)
                .map((r) => r[field])
                .filter((x) => x != null);
              return xs.length ? xs.reduce((a, b) => a + b, 0) : null;
            };
            return {
              _sum: Object.fromEntries(Object.keys(_sum).map((f) => [f, sums(f)])),
              _count: { _all: resultsOf(where).length },
            };
          }
          const stat = (field: string) => {
            const xs = resultsOf(where)
              .map((r) => r[field])
              .filter((x) => x != null);
            return {
              avg: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null,
              n: xs.length,
            };
          };
          return {
            _avg: Object.fromEntries(Object.keys(_avg).map((f) => [f, stat(f).avg])),
            _count: Object.fromEntries(Object.keys(_count).map((f) => [f, stat(f).n])),
          };
        },
      },
      // The read's score query, answered from the fixture rows: one row per result and
      // scorer (the declared version, else the highest), then each scorer's sum and counts
      // by kind, with the counts as bigints the way Postgres returns them.
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        queries.push({ sql: strings.join("?"), values });
        const [declaredJson, runId, projectId] = values as [string, string, string];
        const declared = new Map(
          (JSON.parse(declaredJson) as Row[]).map((d) => [d.name, d.version]),
        );
        const rank = (s: Row) => (s.scorerVersion === declared.get(s.scorerName) ? 1 : 0);
        const totals = new Map<string, Row>();
        for (const r of resultsOf({ runId, projectId })) {
          const picked = new Map<string, Row>();
          for (const s of r.scores) {
            const cur = picked.get(s.scorerName);
            if (
              !cur ||
              rank(s) > rank(cur) ||
              (rank(s) === rank(cur) && s.scorerVersion > cur.scorerVersion)
            )
              picked.set(s.scorerName, s);
          }
          for (const [name, s] of picked) {
            const t = totals.get(name) ?? {
              name,
              sum: null,
              numeric: BigInt(0),
              booleans: BigInt(0),
              labels: BigInt(0),
            };
            totals.set(name, t);
            if (s.error != null) continue;
            const x =
              s.boolValue != null
                ? Number(s.boolValue)
                : Number.isFinite(s.numericValue)
                  ? s.numericValue
                  : null;
            if (x != null) {
              t.sum = (t.sum ?? 0) + x;
              t.numeric += BigInt(1);
              if (s.boolValue != null) t.booleans += BigInt(1);
            } else if (s.numericValue == null && s.stringValue != null) t.labels += BigInt(1);
          }
        }
        return [...totals.values()];
      },
      dataset: {
        // Keyed on the id as well as the project, so a lookup by the wrong id within the
        // project finds nothing, just as the real query would.
        findFirst: async ({ where }: Row) =>
          where.projectId === OURS && where.id === "ds_internal"
            ? { id: "ds_internal", clientDatasetId: "ds_client_facing" }
            : null,
      },
      // The fixtures are dated runs; an unlimited plan keeps the retention gate out of the
      // properties this suite pins.
      project: {
        findUnique: async () => ({ workspace: { billingPlan: "enterprise" } }),
      },
    },
  };
}

async function readBody(rows: Row[], runId = "run_1") {
  holder.prisma = db(rows).client;
  const result = await readRunSummary({ projectId: OURS, runId });
  if (!result.ok) throw new Error(`expected a body, got ${result.status}`);
  return result.body as Row;
}

const byName = (items: Row[]) => Object.fromEntries(items.map((i) => [i.name, i]));

describe("project isolation", () => {
  it("scopes the run lookup to the resolved project", async () => {
    const d = db([run()]);
    holder.prisma = d.client;
    const result = await readRunSummary({ projectId: OURS, runId: "run_1" });
    expect(result.ok).toBe(true);
    // The guarantee is in the QUERY, not a post-hoc check: a run is never fetched
    // unscoped and then compared, which is the shape that leaks under a refactor.
    expect(d.calls[0]).toMatchObject({ id: "run_1", projectId: OURS });
  });

  it("404s another project's run instead of confirming it exists", async () => {
    holder.prisma = db([run({ projectId: THEIRS })]).client;
    const result = await readRunSummary({ projectId: OURS, runId: "run_1" });
    expect(result).toEqual({ ok: false, status: 404, error: "Evaluation run not found" });
  });

  it("gives an unknown id the identical answer", async () => {
    holder.prisma = db([]).client;
    const result = await readRunSummary({ projectId: OURS, runId: "run_does_not_exist" });
    expect(result).toEqual({ ok: false, status: 404, error: "Evaluation run not found" });
  });
});

describe("response shape", () => {
  it("returns no per-case rows, so the payload is bounded by scorer count", async () => {
    const body = await readBody([run()]);
    expect(body.results).toBeUndefined();
    expect(body.results_truncated).toBeUndefined();
    expect(body.result_count).toBe(1);
  });

  it("exposes the client-facing dataset id, not the internal primary key", async () => {
    const body = await readBody([run()]);
    expect(body.dataset_id).toBe("ds_client_facing");
  });

  it("carries the run's link and no comparison or coverage block", async () => {
    const body = await readBody([run()]);
    expect(body.run_path).toBe(`/projects/${OURS}/evaluations/run_1`);
    expect(body.run_url).toMatch(/\/projects\/proj_ours\/evaluations\/run_1$/);
    expect(body).not.toHaveProperty("comparison");
    expect(body).not.toHaveProperty("coverage");
  });

  it("supplies units from the server for the stored metrics, and leaves scores unitless", async () => {
    const body = await readBody([run()]);
    for (const s of body.scores) expect(s.unit).toBeNull();
    expect(body.metrics.map((m: Row) => [m.name, m.unit])).toEqual([
      ["duration", "ms"],
      ["cost", "$"],
      ["prompt_tokens", "tok"],
      ["completion_tokens", "tok"],
      ["total_tokens", "tok"],
      ["llm_calls", "count"],
      ["llm_duration", "ms"],
    ]);
  });

  it("reports token, LLM-call and model-call-time means over the cases that made a model call", async () => {
    const llm = (promptTokens: number, completionTokens: number, llmCalls: number) => ({
      ...run().results[0],
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      llmCalls,
      llmDurationMs: 250 * llmCalls,
    });
    const body = await readBody([
      run({
        results: [
          llm(100, 10, 1),
          llm(500, 50, 3),
          // No model call: the worker stores NULL, and the case is left out of these means.
          { ...run().results[0], cost: null },
        ],
      }),
    ]);
    const m = byName(body.metrics);
    expect(m.prompt_tokens).toEqual({
      name: "prompt_tokens",
      unit: "tok",
      direction: "lower_is_better",
      value_type: "numeric",
      value: 300,
      observed_count: 2,
    });
    expect(m.completion_tokens).toMatchObject({ value: 30, observed_count: 2 });
    expect(m.total_tokens).toMatchObject({ value: 330, observed_count: 2 });
    expect(m.llm_calls).toMatchObject({ unit: "count", value: 2, observed_count: 2 });
    expect(m.llm_duration).toMatchObject({ unit: "ms", value: 500, observed_count: 2 });
    expect(m.duration).toMatchObject({ value: 100, observed_count: 3 });
  });

  it("keeps an unobserved metric null rather than zero", async () => {
    // "No cost was derived" and "cost was zero" are different facts. A 0 here would
    // render as a real measurement in any client that formats numbers.
    const body = await readBody([run()]);
    const cost = byName(body.metrics).cost;
    expect(cost.value).toBeNull();
    // The denominator is an observation in its own right, so it stays numeric.
    expect(cost.observed_count).toBe(0);
  });

  it("reports each score as the run's own mean", async () => {
    const score = (scorerName: string, over: Row) => ({
      scorerName,
      scorerVersion: "v1",
      numericValue: null,
      boolValue: null,
      stringValue: null,
      error: null,
      ...over,
    });
    const result = (durationMs: number, scores: Row[]) => ({
      ...run().results[0],
      durationMs,
      scores,
    });
    const body = await readBody([
      run({
        scorers: [
          { name: "acc", version: "v1" },
          { name: "exact", version: "v1" },
        ],
        results: [
          result(100, [score("acc", { numericValue: 1 }), score("exact", { boolValue: true })]),
          result(300, [score("acc", { numericValue: 0.5 }), score("exact", { boolValue: false })]),
          // An errored score is not an observation: it lowers no mean.
          result(200, [score("acc", { error: "judge timed out" })]),
        ],
      }),
    ]);

    expect(byName(body.scores).acc).toEqual({
      name: "acc",
      unit: null,
      direction: "higher_is_better",
      value_type: "numeric",
      value: 0.75,
      observed_count: 2,
    });
    // A boolean scorer's mean is its pass rate.
    expect(byName(body.scores).exact).toMatchObject({
      value_type: "boolean",
      value: 0.5,
      observed_count: 2,
    });
    expect(byName(body.metrics).duration).toMatchObject({ value: 200, observed_count: 3 });
  });

  it("leaves the counts the SDK reports at completion null while the run is running", async () => {
    // The row holds 0 for these until /complete writes them; a 0 here would read as
    // "nothing scored" on a run that simply hasn't finished.
    const running = await readBody([run({ status: "running", completedAt: null })]);
    expect(running.scored_count).toBeNull();
    expect(running.task_error_count).toBeNull();
    expect(running.scorer_error_count).toBeNull();
    const done = await readBody([run()]);
    expect([done.scored_count, done.task_error_count, done.scorer_error_count]).toEqual([2, 0, 0]);
  });

  it("gives every score and metric exactly the published item fields", async () => {
    const body = await readBody([run()]);
    for (const item of [...body.scores, ...body.metrics]) {
      expect(Object.keys(item).sort()).toEqual([
        "direction",
        "name",
        "observed_count",
        "unit",
        "value",
        "value_type",
      ]);
    }
  });
});

describe("declared version", () => {
  it("returns the same mean for both manifest orders when one metric has two versions", async () => {
    // The catalog keeps v9 and v10. The summary must not pick one because it was
    // listed first: "v9" sorts above "v10", so that pick would change the mean.
    const scores = [
      {
        scorerName: "acc",
        scorerVersion: "v9",
        numericValue: 0.2,
        boolValue: null,
        stringValue: null,
        error: null,
      },
      {
        scorerName: "acc",
        scorerVersion: "v10",
        numericValue: 0.9,
        boolValue: null,
        stringValue: null,
        error: null,
      },
    ];
    const manifest = (first: string, second: string) => [
      {
        name: "judge_a",
        version: first,
        emitted_metrics: [{ name: "acc", value_type: "numeric", direction: "higher_is_better" }],
      },
      {
        name: "judge_b",
        version: second,
        emitted_metrics: [{ name: "acc", value_type: "numeric", direction: "higher_is_better" }],
      },
    ];
    const summary = async (first: string, second: string) =>
      byName(
        (
          await readBody([
            run({
              scorers: manifest(first, second),
              results: [{ status: "passed", durationMs: 100, cost: null, scores }],
            }),
          ])
        ).scores,
      ).acc;
    const forward = await summary("v10", "v9");
    const reversed = await summary("v9", "v10");
    expect(forward).toEqual(reversed);
    expect(forward).toMatchObject({ value: 0.2, observed_count: 1, value_type: "numeric" });
  });
});

describe("query cost", () => {
  it("sums the scores in one query, scoped to the run and its project", async () => {
    const results = Array.from({ length: 1001 }, (_, i) => ({
      ...run().results[0],
      id: `res_${i}`,
      scores: [{ ...run().results[0].scores[0], numericValue: i % 2 }],
    }));
    const d = db([run({ results })]);
    holder.prisma = d.client;
    const result = await readRunSummary({ projectId: OURS, runId: "run_1" });
    if (!result.ok) throw new Error(`expected a body, got ${result.status}`);
    // One statement however many results the run holds, never a page loop.
    expect(d.queries).toHaveLength(1);
    expect(d.queries[0].sql).toMatch(/r\.run_id = \? AND r\.project_id = \?/);
    expect(d.queries[0].values).toEqual(expect.arrayContaining(["run_1", OURS]));
    expect(byName((result.body as Row).scores).acc).toMatchObject({
      observed_count: 1001,
      value: 500 / 1001,
    });
  });

  it("never reads a per-case TEXT column: the summary is bounded by scorer count", async () => {
    // The fake answers whatever is asked, so a response-level test cannot see a query that
    // reads a megabyte of text per case and throws it away. Pin the query itself.
    const d = db([run()]);
    holder.prisma = d.client;
    await readRunSummary({ projectId: OURS, runId: "run_1" });
    const { sql } = d.queries[0];
    for (const column of [
      "candidate_output",
      "input",
      "expected_output",
      "baseline_output",
      "task_error",
      "explanation",
    ]) {
      expect(sql, column).not.toMatch(new RegExp(`\\b${column}\\b`));
    }
    // A score's error is TEXT too; the summary only asks whether a row errored.
    expect(sql.match(/\berror\b/g)).toEqual(["error"]);
    expect(sql).toContain("s.error IS NOT NULL");
  });
});

describe("usage", () => {
  const DAY = 24 * 3600 * 1000;
  const processed = (over: Row = {}): Row => ({
    ...run().results[0],
    traceId: "t",
    // The worker stamps every marker at once.
    metricsDerivedAt: new Date(),
    scorerMetricsDerivedAt: new Date(),
    createTime: new Date(),
    llmCalls: 3,
    pricedLlmCalls: 3,
    cost: 0.001,
    scorerLlmCalls: 1,
    scorerPricedLlmCalls: 1,
    scorerCost: 0.0005,
    ...over,
  });
  const usage = async (results: Row[]) => (await readBody([run({ results })])).usage;

  it("sums the task, the scorers and both when every result is processed", async () => {
    const u = await usage([processed({ cost: 0.002 }), processed({ cost: 0.001 })]);
    expect(u.currency).toBe("USD");
    expect([u.results_processed, u.results_pending, u.results_without_trace]).toEqual([2, 0, 0]);
    expect(u.task.cost).toBeCloseTo(0.003);
    expect(u.task).toMatchObject({ llm_calls: 6, priced_llm_calls: 6, state: "complete" });
    expect(u.scorers.cost).toBeCloseTo(0.001);
    expect(u.scorers).toMatchObject({ llm_calls: 2, priced_llm_calls: 2, state: "complete" });
    expect(u.combined.cost).toBeCloseTo(0.004);
    expect(u.combined).toMatchObject({ llm_calls: 8, priced_llm_calls: 8, state: "complete" });
  });

  it("is processing while a recent trace has no marker, totalling only processed results", async () => {
    const u = await usage([
      processed(),
      // Stale column values stay on the pending row: none may leak into the sums.
      processed({ metricsDerivedAt: null, scorerMetricsDerivedAt: null, scorerLlmCalls: null }),
    ]);
    expect(u.results_pending).toBe(1);
    expect(u.results_processed).toBe(1);
    expect(u.task).toMatchObject({ llm_calls: 3, priced_llm_calls: 3 });
    expect(u.task.cost).toBeCloseTo(0.001);
    expect(u.scorers).toMatchObject({ llm_calls: 1, priced_llm_calls: 1 });
    expect(u.scorers.cost).toBeCloseTo(0.0005);
    for (const b of [u.task, u.scorers, u.combined]) expect(b.state).toBe("processing");
  });

  it("reports a free priced model as a task cost of 0, not null", async () => {
    const u = await usage([processed({ llmCalls: 2, pricedLlmCalls: 2, cost: null })]);
    expect(u.task).toEqual({ cost: 0, llm_calls: 2, priced_llm_calls: 2, state: "complete" });
  });

  it("is partial when only some task calls were priced", async () => {
    const u = await usage([processed({ llmCalls: 4, pricedLlmCalls: 3, cost: 0.003 })]);
    expect(u.task).toMatchObject({ llm_calls: 4, priced_llm_calls: 3, state: "partial" });
    expect(u.task.cost).toBeCloseTo(0.003);
  });

  it("is unpriced for scorers with calls and no price, and combined partial", async () => {
    const u = await usage([
      processed({ scorerLlmCalls: 2, scorerPricedLlmCalls: 0, scorerCost: null }),
    ]);
    expect(u.scorers).toEqual({ cost: null, llm_calls: 2, priced_llm_calls: 0, state: "unpriced" });
    expect(u.task.state).toBe("complete");
    expect(u.combined).toMatchObject({ llm_calls: 5, priced_llm_calls: 3, state: "partial" });
    expect(u.combined.cost).toBeCloseTo(0.001);
  });

  it("reports code-only scorers as no_calls and combined equal to the task", async () => {
    const u = await usage([
      processed({ scorerLlmCalls: 0, scorerPricedLlmCalls: 0, scorerCost: null }),
    ]);
    expect(u.scorers).toEqual({ cost: null, llm_calls: 0, priced_llm_calls: 0, state: "no_calls" });
    expect(u.combined).toEqual(u.task);
  });

  it("counts a result with no trace, or no spans found, as without trace and makes totals partial", async () => {
    const u = await usage([
      processed(),
      processed({
        traceId: null,
        metricsDerivedAt: null,
        scorerMetricsDerivedAt: null,
        scorerLlmCalls: null,
      }),
      processed({ scorerLlmCalls: null }),
    ]);
    expect(u.results_without_trace).toBe(2);
    expect(u.results_processed).toBe(1);
    // The two excluded rows keep their stale values; only the processed row is summed.
    expect(u.task).toMatchObject({ llm_calls: 3, priced_llm_calls: 3 });
    expect(u.task.cost).toBeCloseTo(0.001);
    expect(u.scorers).toMatchObject({ llm_calls: 1, priced_llm_calls: 1 });
    expect(u.scorers.cost).toBeCloseTo(0.0005);
    expect(u.task.state).toBe("partial");
    expect(u.scorers.state).toBe("partial");
    expect(u.combined.state).toBe("partial");
  });

  it("keeps waiting on an old trace the worker has not processed, as the worker does", async () => {
    const u = await usage([
      processed(),
      processed({
        metricsDerivedAt: null,
        scorerMetricsDerivedAt: null,
        scorerLlmCalls: null,
        createTime: new Date(Date.now() - 8 * DAY),
      }),
    ]);
    expect(u.results_pending).toBe(1);
    expect(u.results_without_trace).toBe(0);
    expect(u.task.state).toBe("processing");
  });

  it("counts a result whose trace was unlinked as without trace, its stale values unsummed", async () => {
    const u = await usage([
      processed(),
      // Derived while it had a trace, so every marker and total is still set.
      processed({ traceId: null, cost: 0.5, llmCalls: 9, pricedLlmCalls: 9, scorerCost: 0.25 }),
    ]);
    expect([u.results_processed, u.results_pending, u.results_without_trace]).toEqual([1, 0, 1]);
    expect(u.task).toMatchObject({ llm_calls: 3, priced_llm_calls: 3, state: "partial" });
    expect(u.task.cost).toBeCloseTo(0.001);
    expect(u.scorers).toMatchObject({ llm_calls: 1, priced_llm_calls: 1, state: "partial" });
    expect(u.scorers.cost).toBeCloseTo(0.0005);
  });

  it("keeps waiting on a result a worker without the scorer split stamped", async () => {
    // Such a worker writes the task's totals and stamps metricsDerivedAt, but never the
    // scorer columns or their marker, so the backfill derives the result again.
    const u = await usage([
      processed(),
      processed({
        scorerMetricsDerivedAt: null,
        pricedLlmCalls: null,
        scorerCost: null,
        scorerLlmCalls: null,
        scorerPricedLlmCalls: null,
      }),
    ]);
    expect([u.results_processed, u.results_pending, u.results_without_trace]).toEqual([1, 1, 0]);
    expect(u.task).toMatchObject({ llm_calls: 3, priced_llm_calls: 3 });
    for (const b of [u.task, u.scorers, u.combined]) expect(b.state).toBe("processing");
  });

  it("is unavailable when no result was processed and none is pending", async () => {
    const u = await usage([run().results[0]]);
    expect(u.results_without_trace).toBe(1);
    for (const b of [u.task, u.scorers, u.combined]) {
      expect(b).toEqual({ cost: null, llm_calls: 0, priced_llm_calls: 0, state: "unavailable" });
    }
  });

  it("adds a paid tool's cost without counting it as a call", async () => {
    const u = await usage([processed({ llmCalls: null, pricedLlmCalls: 0, cost: 0.04 })]);
    expect(u.task).toEqual({ cost: 0.04, llm_calls: 0, priced_llm_calls: 0, state: "no_calls" });
    expect(u.combined.cost).toBeCloseTo(0.0405);
    expect(u.combined).toMatchObject({ llm_calls: 1, priced_llm_calls: 1, state: "complete" });

    const unpriced = await usage([processed({ llmCalls: 1, pricedLlmCalls: 0, cost: 0.04 })]);
    expect(unpriced.task).toEqual({
      cost: 0.04,
      llm_calls: 1,
      priced_llm_calls: 0,
      state: "unpriced",
    });
  });

  it("has no totals for a run from before the split, and doesn't wait for them", async () => {
    // The migration marks these 1970-01-01, and the worker's backfill leaves them alone.
    const old = processed({
      metricsDerivedAt: null,
      scorerMetricsDerivedAt: new Date(0),
      llmCalls: null,
      pricedLlmCalls: null,
      scorerCost: null,
      scorerLlmCalls: null,
      scorerPricedLlmCalls: null,
      cost: 0.24,
    });
    const body = await readBody([run({ results: [old, old] })]);
    const u = body.usage;
    expect([u.results_processed, u.results_pending, u.results_without_trace]).toEqual([0, 0, 2]);
    for (const b of [u.task, u.scorers, u.combined]) {
      expect(b).toEqual({ cost: null, llm_calls: 0, priced_llm_calls: 0, state: "unavailable" });
    }
    // Its stored cost is still there, as before.
    expect(byName(body.metrics).cost).toMatchObject({ value: 0.24, observed_count: 2 });
  });

  it("leaves the cost metric as the task-only mean", async () => {
    const body = await readBody([
      run({ results: [processed({ cost: 0.002 }), processed({ cost: 0.004 })] }),
    ]);
    expect(byName(body.metrics).cost).toMatchObject({ value: 0.003, observed_count: 2 });
  });
});
