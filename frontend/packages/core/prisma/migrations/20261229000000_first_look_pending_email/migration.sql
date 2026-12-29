-- Keep the sender's scan proportional to the outstanding work.
CREATE INDEX loop_runs_first_look_email_due_idx
ON loop_runs ((COALESCE((metadata->>'firstLookEmailAttempts')::int, 0)), finished_at, id)
WHERE trigger = 'first_look' AND status IN ('succeeded', 'quiet')
  AND metadata->>'firstLookEmail' IN ('pending', 'sending');
