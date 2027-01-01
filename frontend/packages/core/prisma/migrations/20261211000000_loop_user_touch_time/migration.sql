-- When a user last edited, paused or resumed each Loop.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- AlterTable
ALTER TABLE "loops" ADD COLUMN "user_touch_time" TIMESTAMP(6);

COMMIT;
