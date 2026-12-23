CREATE INDEX "ix_trace_deletion_trace_ids" ON "trace_deletions" USING GIN ("trace_ids");
