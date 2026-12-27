-- CreateTable
CREATE TABLE "detector_replay_runs" (
    "id" VARCHAR NOT NULL,
    "project_id" VARCHAR NOT NULL,
    "workspace_id" VARCHAR NOT NULL,
    "detector_id" VARCHAR NOT NULL,
    "detector_name" VARCHAR NOT NULL,
    "dataset_version_id" VARCHAR NOT NULL,
    "idempotency_key" VARCHAR NOT NULL,
    "request_hash" VARCHAR NOT NULL,
    "configuration_hash" VARCHAR NOT NULL,
    "configuration" JSONB NOT NULL,
    "status" VARCHAR NOT NULL DEFAULT 'queued',
    "created_by" VARCHAR NOT NULL,
    "create_time" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "update_time" TIMESTAMP(6) NOT NULL,

    CONSTRAINT "detector_replay_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "detector_replay_cases" (
    "id" VARCHAR NOT NULL,
    "run_id" VARCHAR NOT NULL,
    "project_id" VARCHAR NOT NULL,
    "test_case_id" VARCHAR NOT NULL,
    "source_trace_id" VARCHAR,
    "input_hash" VARCHAR,
    "status" VARCHAR NOT NULL DEFAULT 'queued',
    "decision" JSONB,
    "error" TEXT,
    "prepared_request_hash" VARCHAR,
    "renderer_stats" JSONB,
    "claimed_at" TIMESTAMP(6),
    "completed_at" TIMESTAMP(6),
    "create_time" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "detector_replay_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "detector_replay_usage" (
    "id" VARCHAR NOT NULL,
    "workspace_id" VARCHAR NOT NULL,
    "project_id" VARCHAR NOT NULL,
    "case_id" VARCHAR NOT NULL,
    "state" VARCHAR NOT NULL DEFAULT 'reserved',
    "accounted_at" TIMESTAMP(6) NOT NULL,
    "used_inference" BOOLEAN,
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "model" VARCHAR,
    "provider" VARCHAR,
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "cost" DECIMAL(10,6),
    "usage_message_id" VARCHAR,
    "create_time" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "update_time" TIMESTAMP(6) NOT NULL,

    CONSTRAINT "detector_replay_usage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ix_detector_replay_project_time" ON "detector_replay_runs"("project_id", "create_time" DESC);

-- CreateIndex
CREATE INDEX "ix_detector_replay_detector_time" ON "detector_replay_runs"("project_id", "detector_id", "create_time" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_detector_replay_id_project" ON "detector_replay_runs"("id", "project_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_detector_replay_idempotency" ON "detector_replay_runs"("project_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "ix_detector_replay_case_page" ON "detector_replay_cases"("project_id", "run_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_detector_replay_case" ON "detector_replay_cases"("run_id", "test_case_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_detector_replay_usage_case" ON "detector_replay_usage"("case_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_detector_replay_usage_message" ON "detector_replay_usage"("usage_message_id");

-- CreateIndex
CREATE INDEX "ix_detector_replay_usage_window" ON "detector_replay_usage"("workspace_id", "accounted_at", "state");

-- CreateIndex
CREATE UNIQUE INDEX "uq_project_id_workspace" ON "projects"("id", "workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_dataset_version_id_project" ON "dataset_versions"("id", "project_id");

-- AddForeignKey
ALTER TABLE "detector_replay_runs" ADD CONSTRAINT "detector_replay_runs_project_id_workspace_id_fkey" FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "detector_replay_runs" ADD CONSTRAINT "detector_replay_runs_dataset_version_id_project_id_fkey" FOREIGN KEY ("dataset_version_id", "project_id") REFERENCES "dataset_versions"("id", "project_id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "detector_replay_cases" ADD CONSTRAINT "detector_replay_cases_run_id_project_id_fkey" FOREIGN KEY ("run_id", "project_id") REFERENCES "detector_replay_runs"("id", "project_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "detector_replay_usage" ADD CONSTRAINT "detector_replay_usage_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Execution identity is write-once; progress/outcomes do not rewrite what was judged.
CREATE FUNCTION guard_detector_replay_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'status' - 'update_time') IS DISTINCT FROM
     (to_jsonb(OLD) - 'status' - 'update_time') THEN
    RAISE EXCEPTION 'detector replay identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER detector_replay_identity_immutable BEFORE UPDATE ON detector_replay_runs
FOR EACH ROW EXECUTE FUNCTION guard_detector_replay_identity();

CREATE FUNCTION guard_detector_replay_case_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.run_id, NEW.project_id, NEW.test_case_id, NEW.create_time) IS DISTINCT FROM
     (OLD.id, OLD.run_id, OLD.project_id, OLD.test_case_id, OLD.create_time) OR
     (OLD.input_hash IS NOT NULL AND NEW.input_hash IS DISTINCT FROM OLD.input_hash) OR
     (OLD.source_trace_id IS NOT NULL AND NEW.source_trace_id IS DISTINCT FROM OLD.source_trace_id) THEN
    RAISE EXCEPTION 'detector replay case identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('completed', 'unavailable', 'errored') AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
    RAISE EXCEPTION 'detector replay outcome is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER detector_replay_case_identity_immutable BEFORE UPDATE ON detector_replay_cases
FOR EACH ROW EXECUTE FUNCTION guard_detector_replay_case_identity();

CREATE FUNCTION guard_detector_replay_usage_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.workspace_id, NEW.project_id, NEW.case_id, NEW.create_time) IS DISTINCT FROM
     (OLD.id, OLD.workspace_id, OLD.project_id, OLD.case_id, OLD.create_time) OR
     (OLD.state <> 'reserved' AND NEW.accounted_at IS DISTINCT FROM OLD.accounted_at) THEN
    RAISE EXCEPTION 'detector replay accounting identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.state IN ('known', 'released') AND
     (to_jsonb(NEW) - 'update_time') IS DISTINCT FROM (to_jsonb(OLD) - 'update_time') THEN
    RAISE EXCEPTION 'detector replay accounting is already finalized' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER detector_replay_usage_identity_immutable BEFORE UPDATE ON detector_replay_usage
FOR EACH ROW EXECUTE FUNCTION guard_detector_replay_usage_identity();

ALTER TABLE detector_replay_runs ADD CONSTRAINT ck_detector_replay_status
  CHECK (status IN ('queued', 'running', 'completed', 'completed_with_errors', 'failed'));
ALTER TABLE detector_replay_cases ADD CONSTRAINT ck_detector_replay_case_status
  CHECK (status IN ('queued', 'running', 'completed', 'unavailable', 'errored'));
ALTER TABLE detector_replay_usage ADD CONSTRAINT ck_detector_replay_usage_state
  CHECK (state IN ('reserved', 'known', 'unknown', 'released'));
ALTER TABLE detector_replay_usage ADD CONSTRAINT ck_detector_replay_usage_nonnegative
  CHECK ((input_tokens IS NULL OR input_tokens >= 0) AND
         (output_tokens IS NULL OR output_tokens >= 0) AND
         (cost IS NULL OR (cost >= 0 AND cost::text <> 'NaN')));
