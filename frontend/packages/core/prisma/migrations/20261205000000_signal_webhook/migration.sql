BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE "detector_alert_configs"
  ADD COLUMN "webhook_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "webhook_url" TEXT,
  ADD COLUMN "webhook_secret_encrypted" TEXT,
  ADD COLUMN "webhook_secret_last4" VARCHAR(4);

COMMIT;
