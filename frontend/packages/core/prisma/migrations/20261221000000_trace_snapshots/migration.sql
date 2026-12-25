CREATE TABLE trace_snapshots (
  token_hash text PRIMARY KEY,
  project_id varchar NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  trace_id text NOT NULL,
  snapshot jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX ix_trace_snapshots_project_trace ON trace_snapshots(project_id, trace_id);
CREATE INDEX ix_trace_snapshots_expires_at ON trace_snapshots(expires_at);
