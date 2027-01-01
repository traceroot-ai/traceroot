-- The code version (traces.git_ref) of each signal hit, and of the hit behind an automatic reopen.
ALTER TABLE "signal_hits" ADD COLUMN "git_ref" VARCHAR;
ALTER TABLE "signal_status_events" ADD COLUMN "git_ref" VARCHAR;
-- The hit (detector run) behind an automatic reopen, so a retry can fill in its version.
ALTER TABLE "signal_status_events" ADD COLUMN "run_id" VARCHAR;
