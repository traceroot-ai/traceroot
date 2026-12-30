-- Partial index so grouping/lookup by logical case stays fast without bloating
-- single-attempt runs where `source_test_case_id` is NULL.
--
-- Built CONCURRENTLY so writes to `evaluation_results` carry on while it builds; a
-- plain CREATE INDEX blocks them until it finishes. Prisma sends a migration file to
-- Postgres as one query string, and Postgres runs a multi-statement string as one
-- transaction, where CONCURRENTLY is refused. So this file holds this statement alone:
-- no BEGIN and no SET LOCAL.
--
-- If it fails or its job is killed, Prisma refuses the next deploy (P3009) until this
-- migration is resolved. Once pg_stat_progress_create_index is empty, check:
--   SELECT indisvalid FROM pg_index
--     WHERE indexrelid = to_regclass('ix_evaluation_result_run_source_case')
-- On true:
--   prisma migrate resolve --applied 20261230010000_eval_result_source_case_index
-- On false or no row:
--   DROP INDEX CONCURRENTLY IF EXISTS ix_evaluation_result_run_source_case
--   prisma migrate resolve --rolled-back 20261230010000_eval_result_source_case_index
-- and deploy again. It rolls back with DROP INDEX CONCURRENTLY.
CREATE INDEX CONCURRENTLY "ix_evaluation_result_run_source_case"
  ON "evaluation_results"("run_id", "source_test_case_id")
  WHERE "source_test_case_id" IS NOT NULL;
