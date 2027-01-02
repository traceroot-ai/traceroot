BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE "product_email_bounces" (
    "address_hash" VARCHAR(64) PRIMARY KEY,
    "provider_id" VARCHAR NOT NULL,
    "pending_removal_email" VARCHAR,
    "removal_attempt" INTEGER NOT NULL DEFAULT 0,
    "recorded_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE "email_sends" ADD COLUMN "recipient_hash" VARCHAR(64);
COMMIT;
