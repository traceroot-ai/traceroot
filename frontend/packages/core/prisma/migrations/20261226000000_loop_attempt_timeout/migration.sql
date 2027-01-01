-- The turn's budget, applied when an agent claims the attempt. Null on an attempt
-- dispatched before this column: it keeps the deadline it was dispatched with.
ALTER TABLE loop_run_attempts ADD COLUMN timeout_ms integer;
