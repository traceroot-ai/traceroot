-- Optional logical dataset test-case id so repeated attempts within a run
-- (e.g. Harbor `-k > 1` or multi-trial SDK runs) keep unique `(run_id, test_case_id)`
-- upload keys while identifying the dataset case they belong to.
-- Additive and nullable: keeps existing rows valid and avoids changing the unique key,
-- so resumable uploads and older web servers continue to work during a rolling deploy.
ALTER TABLE "evaluation_results" ADD COLUMN "source_test_case_id" VARCHAR;

-- Partial index so grouping/lookup by logical case stays fast without bloating
-- single-attempt runs where the column is NULL.
CREATE INDEX "ix_evaluation_result_run_source_case"
  ON "evaluation_results"("run_id", "source_test_case_id")
  WHERE "source_test_case_id" IS NOT NULL;
