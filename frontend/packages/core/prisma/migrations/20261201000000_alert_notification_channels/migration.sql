ALTER TABLE "alerts"
    ADD COLUMN "slack_enabled" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN "email_recipient" VARCHAR,
    ADD COLUMN "page_email_recipient" VARCHAR,
    ADD COLUMN "page_slack_channel_id" VARCHAR,
    ADD CONSTRAINT "alerts_require_notification_channel"
        CHECK ("slack_enabled" OR "email_recipient" IS NOT NULL);
