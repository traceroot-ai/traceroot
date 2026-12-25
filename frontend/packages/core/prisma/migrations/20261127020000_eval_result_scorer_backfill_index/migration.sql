-- The partial index behind the scorer backfill (worker.ingest_tasks.backfill_eval_result_costs).
--
-- The backfill selects, newest first, each traced result the scorer split was never
-- derived for, and each one a worker without the split rewrote after it was. It leaves out
-- the rows from before the split, which the previous migration marked 1970-01-01. That worker
-- stamps `cost_derived_at`, and `metrics_derived_at` if it has the LLM metrics, with its
-- own time, so a marker then differs from `scorer_metrics_derived_at`. A derivation with
-- the split stamps all three with one value, so the row leaves the index. The predicate
-- is the backfill's WHERE term for term, so the planner can prove the index covers it.
--
-- Built CONCURRENTLY, so writes to `evaluation_results` carry on while it builds; a plain
-- CREATE INDEX blocks them until it finishes. Prisma sends a migration file to Postgres
-- as one query string, and Postgres runs a string of several statements as one
-- transaction, where CONCURRENTLY is refused. So this file holds this statement alone: no
-- BEGIN and no SET LOCAL. The build waits for every transaction in the database that
-- started before it, and a lock_timeout on the connection ends the build when one of them
-- stays open longer than that.
--
-- When it fails or its job is killed, Prisma refuses the next deploy (P3009) until this
-- migration is resolved. Look at the index first. A failed build leaves it INVALID: the
-- planner never uses it, and IF NOT EXISTS would keep it, so the statement has none. But a
-- build whose job was killed carries on in Postgres and can still finish. Once
-- pg_stat_progress_create_index is empty, run
--   SELECT indisvalid FROM pg_index
--     WHERE indexrelid = to_regclass('ix_eval_result_scorer_metrics_backfill')
-- and on true:
--   prisma migrate resolve --applied 20261127020000_eval_result_scorer_backfill_index
-- or, on false or no row:
--   DROP INDEX CONCURRENTLY IF EXISTS ix_eval_result_scorer_metrics_backfill
--   prisma migrate resolve --rolled-back 20261127020000_eval_result_scorer_backfill_index
-- and deploy again. It rolls back with DROP INDEX CONCURRENTLY.
CREATE INDEX CONCURRENTLY "ix_eval_result_scorer_metrics_backfill" ON "evaluation_results" ("create_time")
    WHERE ("scorer_metrics_derived_at" IS NULL
        OR ("scorer_metrics_derived_at" <> TIMESTAMP '1970-01-01'
            AND ("cost_derived_at" <> "scorer_metrics_derived_at"
                OR "metrics_derived_at" <> "scorer_metrics_derived_at")))
    AND "trace_id" IS NOT NULL;
