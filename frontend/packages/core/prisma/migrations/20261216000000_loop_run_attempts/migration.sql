CREATE TABLE loop_run_attempts (
  run_id varchar PRIMARY KEY REFERENCES loop_runs(id) ON DELETE CASCADE,
  attempt integer NOT NULL,
  session_id varchar NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
  deadline timestamp(6) NOT NULL,
  model varchar,
  provider varchar,
  source varchar,
  owner text UNIQUE,
  lease_until timestamp(6),
  result jsonb,
  create_time timestamp(6) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC')
);
