-- Deleting a Loop cascades to its runs. Model resolution can fail before
-- a session exists, so save the fact of a run in the same transaction.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE "projects" ADD COLUMN "has_deleted_loop_runs" BOOLEAN NOT NULL DEFAULT false;

-- Update each affected project once, even when a Loop had many runs.
CREATE FUNCTION remember_deleted_loop_runs() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE "projects" SET "has_deleted_loop_runs" = true
    WHERE NOT "has_deleted_loop_runs"
      AND "id" IN (SELECT "project_id" FROM deleted_runs);
    RETURN NULL;
END;
$$;

CREATE TRIGGER remember_deleted_loop_runs
AFTER DELETE ON "loop_runs"
REFERENCING OLD TABLE AS deleted_runs
FOR EACH STATEMENT EXECUTE FUNCTION remember_deleted_loop_runs();

COMMIT;
