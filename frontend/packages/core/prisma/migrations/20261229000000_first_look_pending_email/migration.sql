-- Keep loop_runs writable during the build. Prisma sends this file as one query,
-- so keep it to one statement outside a transaction. A lock timeout can interrupt
-- the build, and a cancelled deploy can leave it running on the server.
--
-- Before resolving a failed migration (P3009), wait for this build to leave
-- pg_stat_progress_create_index, then inspect the index:
--   SELECT indisvalid, indisready, pg_get_indexdef(indexrelid) FROM pg_index
--   WHERE indexrelid = to_regclass('loop_runs_first_look_email_due_idx')
-- Stop if the definition differs. If valid and ready, run:
--   prisma migrate resolve --applied 20261229000000_first_look_pending_email
-- If invalid, drop it outside a transaction (IF NOT EXISTS would retain it):
--   DROP INDEX CONCURRENTLY loop_runs_first_look_email_due_idx
-- Once absent, run the following and retry deployment:
--   prisma migrate resolve --rolled-back 20261229000000_first_look_pending_email
CREATE INDEX CONCURRENTLY loop_runs_first_look_email_due_idx
ON loop_runs ((COALESCE((metadata->>'firstLookEmailAttempts')::int, 0)), finished_at, id)
WHERE trigger = 'first_look' AND status IN ('succeeded', 'quiet')
  AND metadata->>'firstLookEmail' IN ('pending', 'sending');
