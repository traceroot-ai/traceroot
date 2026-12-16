ALTER TABLE loop_runs
  ADD COLUMN durable_ready boolean NOT NULL DEFAULT false,
  ADD COLUMN durable_model varchar,
  ADD COLUMN durable_provider varchar,
  ADD COLUMN durable_source varchar,
  ADD COLUMN durable_owner text,
  ADD COLUMN durable_lease_until timestamp(6),
  ADD COLUMN durable_deadline timestamp(6),
  ADD COLUMN durable_result jsonb;

CREATE TABLE loop_attempt_owners (
  owner text PRIMARY KEY,
  run_id varchar NOT NULL,
  project_id varchar NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id varchar NOT NULL REFERENCES ai_sessions(id) ON DELETE CASCADE,
  attempt integer NOT NULL,
  usage_finalized boolean NOT NULL DEFAULT false
);

CREATE TABLE loop_call_receipts (
  owner text NOT NULL REFERENCES loop_attempt_owners(owner) ON DELETE CASCADE,
  call_index integer NOT NULL,
  model varchar NOT NULL,
  provider varchar NOT NULL,
  is_byok boolean NOT NULL,
  input_tokens integer NOT NULL,
  output_tokens integer NOT NULL,
  cost numeric NOT NULL,
  PRIMARY KEY (owner, call_index)
);
