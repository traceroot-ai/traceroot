-- The deletion tick reads only open requests, the one it looked at longest ago first
-- (backend/rest/services/trace_deletion.py). This replaces the index the old order by
-- requested_at used. Prisma cannot express a partial index, so it is raw SQL here.
DROP INDEX "ix_trace_deletion_status_requested";

CREATE INDEX "ix_trace_deletion_open_queue"
    ON "trace_deletions" ("update_time", "requested_at", "id")
    WHERE "status" <> 'done';
