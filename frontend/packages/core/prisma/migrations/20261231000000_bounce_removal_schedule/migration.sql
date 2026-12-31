BEGIN;
SET LOCAL lock_timeout = '5s';
-- Existing pending addresses have no proven target. Leave them paused for review.
ALTER TABLE "product_email_bounces"
  ADD COLUMN "pending_segment_id" VARCHAR,
  ADD COLUMN "next_removal_at" TIMESTAMP(6);
COMMIT;
