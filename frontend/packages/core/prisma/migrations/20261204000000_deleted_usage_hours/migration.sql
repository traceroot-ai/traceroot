-- Usage removed by trace deletions, per hour, which billing adds back once the rows are gone.
-- CreateTable
CREATE TABLE "deleted_usage_hours" (
    "request_id" VARCHAR NOT NULL,
    "workspace_id" VARCHAR NOT NULL,
    "project_id" VARCHAR NOT NULL,
    "meter" VARCHAR NOT NULL,
    "source" VARCHAR NOT NULL,
    "hour_start" TIMESTAMP(6) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "state" VARCHAR NOT NULL,
    "create_time" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "applied_time" TIMESTAMP(6),

    CONSTRAINT "deleted_usage_hours_pkey" PRIMARY KEY ("request_id","project_id","meter","source","hour_start")
);

-- CreateIndex
CREATE INDEX "ix_deleted_usage_hours_workspace_state_hour" ON "deleted_usage_hours"("workspace_id", "state", "hour_start");

-- AddForeignKey
ALTER TABLE "deleted_usage_hours" ADD CONSTRAINT "deleted_usage_hours_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

