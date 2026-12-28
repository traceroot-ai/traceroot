-- A member's approval of one verified repair result, and what publishing it wrote
-- to GitHub.
--
-- approval holds the exact result approved (the verification seal, base commit,
-- candidate manifest digest, input digest and repository); publication holds the
-- tree, commit, branch and pull request written for it, recorded step by step.
--
-- Additive only: four nullable columns on repair_attempts. Services built before
-- this migration keep working and ignore them.

-- AlterTable
ALTER TABLE "repair_attempts" ADD COLUMN "approved_by" VARCHAR,
ADD COLUMN "approved_at" TIMESTAMP(6),
ADD COLUMN "approval" JSONB,
ADD COLUMN "publication" JSONB;
