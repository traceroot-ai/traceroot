BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "alerts"
    ADD COLUMN "slack_delivered_emission_at" TIMESTAMP(6),
    ADD COLUMN "email_delivered_emission_at" TIMESTAMP(6);

COMMIT;
