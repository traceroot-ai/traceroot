-- The partial index behind the scorer backfill (worker.ingest_tasks.backfill_eval_result_costs).
--
-- The backfill selects, newest first, each traced result the scorer split was never
-- derived for, and each one a worker without the split rewrote after it was. That worker
-- stamps `cost_derived_at`, and `metrics_derived_at` if it has the LLM metrics, with its
-- own time, so a marker then differs from `scorer_metrics_derived_at`. A derivation with
-- the split stamps all three with one value, so the row leaves the index. The predicate
-- is the backfill's WHERE term for term, so the planner can prove the index covers it.
--
-- Built CONCURRENTLY, so writes to `evaluation_results` carry on while it builds; a plain
-- CREATE INDEX blocks them until it finishes. Prisma sends a migration file to Postgres
-- as one query string, and Postgres runs a string of several statements as one
-- transaction, where CONCURRENTLY is refused. So this file holds this statement alone: no
-- BEGIN and no SET LOCAL. The build waits for transactions that started before it to
-- finish, but takes no lock that blocks new writes.
--
-- No IF NOT EXISTS: a build that fails leaves an INVALID index of this name behind, which
-- the planner never uses and IF NOT EXISTS would keep. Before deploying again, drop it
-- with DROP INDEX CONCURRENTLY and mark this migration rolled back with
-- `prisma migrate resolve --rolled-back`. It rolls back with DROP INDEX CONCURRENTLY.
CREATE INDEX CONCURRENTLY "ix_eval_result_scorer_metrics_backfill" ON "evaluation_results" ("create_time")
    WHERE ("scorer_metrics_derived_at" IS NULL
        OR "cost_derived_at" <> "scorer_metrics_derived_at"
        OR "metrics_derived_at" <> "scorer_metrics_derived_at")
    AND "trace_id" IS NOT NULL;
