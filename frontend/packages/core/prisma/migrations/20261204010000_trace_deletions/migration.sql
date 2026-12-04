-- CreateTable
CREATE TABLE "trace_deletions" (
    "id" VARCHAR NOT NULL,
    "project_id" VARCHAR NOT NULL,
    "workspace_id" VARCHAR NOT NULL,
    "user_id" VARCHAR,
    "user_id_sha256" VARCHAR NOT NULL,
    "status" VARCHAR NOT NULL,
    "trace_count" INTEGER,
    "trace_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "finding_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "session_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "requested_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "fixed_at" TIMESTAMP(6),
    "counted_at" TIMESTAMP(6),
    "postgres_at" TIMESTAMP(6),
    "completed_at" TIMESTAMP(6),
    "update_time" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trace_deletions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ix_trace_deletion_status_requested" ON "trace_deletions"("status", "requested_at");

-- AddForeignKey
ALTER TABLE "trace_deletions" ADD CONSTRAINT "trace_deletions_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE NO ACTION;


-- One open request per user and project; a done request releases the user.
CREATE UNIQUE INDEX "uq_trace_deletion_open_user"
    ON "trace_deletions" ("project_id", "user_id_sha256")
    WHERE "status" <> 'done';
