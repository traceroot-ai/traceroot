-- Optional logical dataset test-case id so repeated attempts within a run
-- (e.g. Harbor `-k > 1` or multi-trial SDK runs) keep unique `(run_id, test_case_id)`
-- upload keys while identifying the dataset case they belong to.
-- Additive and nullable: keeps existing rows valid and avoids changing the unique key,
-- so resumable uploads and older web servers continue to work during a rolling deploy.
--
-- The partial index is created in the follow-up migration
-- `20261230010000_eval_result_source_case_index` using `CREATE INDEX CONCURRENTLY`
-- so it never blocks evaluation-result uploads.
ALTER TABLE "evaluation_results" ADD COLUMN "source_test_case_id" VARCHAR;
