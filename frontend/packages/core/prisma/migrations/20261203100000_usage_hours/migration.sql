-- The usage ledger (shadow): hourly totals frozen from the ClickHouse usage log, and the
-- single-row cursor that records how far the freeze and the daily comparison have got.
-- No foreign keys on purpose: deleting a project or a workspace must not remove its
-- frozen usage. Generated with prisma migrate diff.

-- CreateTable
CREATE TABLE "usage_hours" (
    "workspace_id" VARCHAR NOT NULL,
    "project_id" VARCHAR NOT NULL,
    "meter" VARCHAR NOT NULL,
    "source" VARCHAR NOT NULL,
    "hour_start" TIMESTAMP(6) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "create_time" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_hours_pkey" PRIMARY KEY ("project_id","meter","source","hour_start")
);

-- CreateTable
CREATE TABLE "usage_hours_cursor" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "started_at" TIMESTAMP(6) NOT NULL,
    "frozen_through" TIMESTAMP(6) NOT NULL,
    "compared_through" TIMESTAMP(6),
    "update_time" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "usage_hours_cursor_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ix_usage_hours_workspace_hour" ON "usage_hours"("workspace_id", "hour_start");

-- CreateIndex
CREATE INDEX "ix_usage_hours_hour" ON "usage_hours"("hour_start");
