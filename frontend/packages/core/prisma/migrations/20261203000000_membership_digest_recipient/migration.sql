-- Existing address lists have no record of who added them; leave them untouched.
ALTER TABLE "detector_alert_configs"
    ADD COLUMN "auto_recipient_member_id" VARCHAR,
    ADD COLUMN "auto_recipient_email" VARCHAR,
    ADD CONSTRAINT "detector_alert_configs_auto_recipient_member_id_fkey"
        FOREIGN KEY ("auto_recipient_member_id") REFERENCES "workspace_members"("id")
        ON DELETE SET NULL ON UPDATE NO ACTION;

CREATE INDEX "detector_alert_configs_auto_recipient_member_id_idx"
    ON "detector_alert_configs"("auto_recipient_member_id");
