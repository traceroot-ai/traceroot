-- The RCA worker checks, before every RCA job, whether a deletion request of the project
-- holds its finding, done requests included; deleting a project cascades to its
-- requests too. Neither can use the partial indexes, which leave out done requests.
CREATE INDEX "ix_trace_deletion_project" ON "trace_deletions" ("project_id");
