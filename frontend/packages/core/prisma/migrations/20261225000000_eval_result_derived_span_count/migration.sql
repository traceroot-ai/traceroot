-- How many distinct spans an evaluation result's derived metrics were taken over
-- (worker.ingest_tasks._update_eval_result_costs).
--
-- Ingest re-derives a result only for a batch that holds an EVALUATION, TASK or SCORER
-- span. A batch of the task's LLM spans processed after the batch with the TASK span (on
-- a second worker, or after a retry) holds none, so it never corrects the result. The
-- backfill compares this count with the spans ClickHouse now holds for the trace and
-- re-derives the result when there are more.
--
-- Additive and nullable, so this deploys ahead of the worker that writes it and rolls
-- back by dropping the column. A row no worker with the count has derived reads NULL,
-- which the backfill takes as 0: such a row is derived once more if its trace has spans,
-- and then settles.
--
-- Idempotent (IF NOT EXISTS). With the lock timeout it fails rather than wait behind a
-- long transaction on the table. A failure changes nothing, but Prisma records it and
-- refuses the next deploy (P3009) until the migration is marked rolled back:
--   prisma migrate resolve --rolled-back 20261225000000_eval_result_derived_span_count
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE "evaluation_results" ADD COLUMN IF NOT EXISTS "derived_span_count" INTEGER;

COMMIT;
