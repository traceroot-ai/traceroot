-- The trace TTL sweep deletes each project's rows older than a cutoff, in batches
-- (backend/rest/services/trace_ttl.py). These indexes find those rows without reading
-- every row the project has. The detector_rcas one also serves lookups by project
-- alone, so it replaces that index.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE INDEX "ix_detector_rcas_project_create_time" ON "detector_rcas" ("project_id", "create_time");
CREATE INDEX "ix_label_project_create_time" ON "labels" ("project_id", "create_time");
CREATE INDEX "ix_signal_hit_project_seen" ON "signal_hits" ("project_id", "seen_at");
-- Last: dropping an index locks its table against reads too, until COMMIT.
DROP INDEX "ix_detector_rcas_project_id";

COMMIT;
