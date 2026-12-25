-- Per-result scorer cost and priced-call counts for an evaluation.
--
-- Derived by the same walk that derives the task's LLM metrics (worker.ingest_tasks),
-- which splits the trace into the candidate task and the scorer subtree. `cost` stays the
-- task's alone; the scorers' calls and cost land here, beside it.
--
-- `priced_llm_calls` counts the task's calls that carried a price, and the two scorer
-- counts do the same for the scorer subtree. Each is written as the real count, 0
-- included, for every result whose trace had spans. They stay NULL only for a result whose
-- trace had no spans, or one from before this migration.
-- `scorer_cost` is NULL when no scorer call was priced and no other scorer span reported a
-- cost, and otherwise the real sum, which may be 0. A missing price is never stored as a
-- free call.
--
-- `scorer_metrics_derived_at` is these columns' own backfill marker, kept apart from
-- `metrics_derived_at`. A worker with the scorer split stamps all three markers with one
-- value. A worker without it still writes the task's metrics and stamps the other two
-- markers with its own time; it never touches this column. A new row it handles reads NULL
-- here, or, when it rewrote the row after a worker with the split, holds a time that
-- differs from the other markers. Either way the backfill derives the row again, whichever
-- order the services deploy in.
--
-- Rows that predate this migration read 1970-01-01, and the backfill leaves them alone, so
-- adding the split never rewrites the stored cost of a run that is already there. The
-- default does that without touching a row: Postgres keeps a constant default of a new
-- column in the catalog, and the rows already in the table go on reading it after it is
-- dropped. Rows inserted later read NULL.
--
-- The backfill's partial index on these markers is built concurrently by the next
-- migration, 20261127020000_eval_result_scorer_backfill_index.
--
-- Additive and nullable, with no DEFAULT left, so this deploys ahead of the worker that
-- fills it. It rolls back by dropping the new columns. Idempotent: re-running it is a
-- no-op. With the lock timeout it fails rather than wait behind a long transaction on the
-- table, where it would hold up every later read and write. A failure changes nothing, but
-- Prisma records it and refuses the next deploy (P3009) until the migration is marked
-- rolled back:
--   prisma migrate resolve --rolled-back 20261127010000_eval_result_scorer_cost
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE "evaluation_results" ADD COLUMN IF NOT EXISTS "priced_llm_calls" INTEGER;
ALTER TABLE "evaluation_results" ADD COLUMN IF NOT EXISTS "scorer_cost" DOUBLE PRECISION;
ALTER TABLE "evaluation_results" ADD COLUMN IF NOT EXISTS "scorer_llm_calls" INTEGER;
ALTER TABLE "evaluation_results" ADD COLUMN IF NOT EXISTS "scorer_priced_llm_calls" INTEGER;
ALTER TABLE "evaluation_results" ADD COLUMN IF NOT EXISTS "scorer_metrics_derived_at" TIMESTAMP(6) NULL
    DEFAULT TIMESTAMP '1970-01-01';
ALTER TABLE "evaluation_results" ALTER COLUMN "scorer_metrics_derived_at" DROP DEFAULT;

COMMIT;
