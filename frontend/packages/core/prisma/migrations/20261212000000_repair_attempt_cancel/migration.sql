-- A member's request to stop a running repair attempt, read by the stage's lease
-- holder, which then blocks the attempt itself.
--
-- Additive only: two nullable columns on repair_attempts. Services built before this
-- migration keep working and ignore them.

-- AlterTable
ALTER TABLE "repair_attempts" ADD COLUMN "cancel_requested_at" TIMESTAMP(6),
ADD COLUMN "cancel_requested_by" VARCHAR;
