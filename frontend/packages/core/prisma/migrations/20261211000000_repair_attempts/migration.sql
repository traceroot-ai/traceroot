-- Repair attempts and the receipts of their stored evidence.
--
-- Additive only: two new tables, their indexes and foreign keys. No existing table
-- or column changes, so services built before this migration keep working and
-- ignore both tables. Evidence bytes live in object storage; these rows hold ids,
-- digests and states only.

-- CreateTable
CREATE TABLE "repair_attempts" (
    "id" VARCHAR NOT NULL,
    "project_id" VARCHAR NOT NULL,
    "initiator_user_id" VARCHAR NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "session_id" VARCHAR,
    "input_version" INTEGER NOT NULL,
    "input" JSONB NOT NULL,
    "input_sha256" VARCHAR(64) NOT NULL,
    "source_trace_start_time" TIMESTAMP(6) NOT NULL,
    "state" VARCHAR(32) NOT NULL DEFAULT 'pending',
    "state_reason" VARCHAR(64),
    "row_version" INTEGER NOT NULL DEFAULT 0,
    "lease_owner" VARCHAR(128),
    "lease_expires_at" TIMESTAMP(6),
    "last_state_change_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "evidence_expired_at" TIMESTAMP(6),
    "create_time" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repair_attempts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "repair_attempts_row_version_check" CHECK ("row_version" >= 0),
    -- The reclaimer finds expired leases by time, so an owner without one would be missed.
    CONSTRAINT "repair_attempts_lease_check" CHECK (("lease_owner" IS NULL) = ("lease_expires_at" IS NULL)),
    CONSTRAINT "repair_attempts_input_sha256_check" CHECK ("input_sha256" ~ '^[0-9a-f]{64}$')
);

-- CreateTable
CREATE TABLE "repair_receipts" (
    "id" VARCHAR NOT NULL,
    "attempt_id" VARCHAR NOT NULL,
    "kind" VARCHAR(64) NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "content_type" VARCHAR(64) NOT NULL,
    "object_key" VARCHAR(512) NOT NULL,
    "exit_code" INTEGER,
    "create_time" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expired_at" TIMESTAMP(6),

    CONSTRAINT "repair_receipts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "repair_receipts_sha256_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "repair_receipts_size_bytes_check" CHECK ("size_bytes" >= 0)
);

-- CreateIndex
CREATE INDEX "ix_repair_attempt_project_time" ON "repair_attempts"("project_id", "create_time");

-- CreateIndex
CREATE INDEX "ix_repair_attempt_session" ON "repair_attempts"("session_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_repair_attempt_idempotency" ON "repair_attempts"("project_id", "initiator_user_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "uq_repair_receipt_attempt_kind" ON "repair_receipts"("attempt_id", "kind");

-- The lease reclaimer looks for held leases that have run out.
CREATE INDEX "ix_repair_attempt_lease" ON "repair_attempts"("lease_expires_at")
    WHERE "lease_owner" IS NOT NULL;

-- The retention sweep looks for attempts whose evidence is still stored, oldest first.
CREATE INDEX "ix_repair_attempt_retention" ON "repair_attempts"("last_state_change_at")
    WHERE "evidence_expired_at" IS NULL;

-- AddForeignKey
ALTER TABLE "repair_attempts" ADD CONSTRAINT "repair_attempts_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "repair_attempts" ADD CONSTRAINT "repair_attempts_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "ai_sessions"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "repair_receipts" ADD CONSTRAINT "repair_receipts_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "repair_attempts"("id") ON DELETE CASCADE ON UPDATE NO ACTION;
