BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "product_email_bounces" (
    "address_hash" VARCHAR(64) PRIMARY KEY,
    "provider_id" VARCHAR NOT NULL,
    "removal_pending" BOOLEAN NOT NULL DEFAULT FALSE,
    "recorded_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "idx_email_send_provider_id" ON "email_sends" ("provider_id");
COMMIT;
