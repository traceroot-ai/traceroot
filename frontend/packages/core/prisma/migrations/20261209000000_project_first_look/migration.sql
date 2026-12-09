-- When each project's First look was claimed, and when this deployment started offering it.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- AlterTable
ALTER TABLE "projects" ADD COLUMN "first_look_time" TIMESTAMP(6);

-- CreateTable
CREATE TABLE "first_look_tracking" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "started_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "first_look_tracking_pkey" PRIMARY KEY ("id"),
    -- One deployment, one start: Prisma cannot express this, so it lives here.
    CONSTRAINT "first_look_tracking_single_row" CHECK ("id" = 1)
);

COMMIT;
