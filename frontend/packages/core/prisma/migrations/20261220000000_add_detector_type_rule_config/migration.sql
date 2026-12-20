-- Rule detectors (issue #1386): a detector is judged by the detection model
-- ("llm", every existing row) or by a deterministic rule over its spans ("rule").
-- IF NOT EXISTS: an earlier revision of this change shipped the same columns
-- under migration 20260701050345, and a database that applied it must not fail here.
ALTER TABLE "detectors" ADD COLUMN IF NOT EXISTS "type" VARCHAR NOT NULL DEFAULT 'llm';
ALTER TABLE "detectors" ADD COLUMN IF NOT EXISTS "rule_config" JSONB;
