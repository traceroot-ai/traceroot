CREATE TYPE "InviteStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED');

ALTER TABLE "invites"
    ADD COLUMN "status" "InviteStatus" NOT NULL DEFAULT 'PENDING',
    ADD COLUMN "expire_time" TIMESTAMP(6),
    ADD COLUMN "resolved_by_user_id" VARCHAR,
    ADD COLUMN "resolved_time" TIMESTAMP(6);

-- Preserve the original age of existing grants instead of renewing them at deployment.
UPDATE "invites"
SET "expire_time" = "create_time" + INTERVAL '7 days',
    "status" = CASE
        WHEN "create_time" + INTERVAL '7 days' <= timezone('UTC', CURRENT_TIMESTAMP) THEN 'EXPIRED'::"InviteStatus"
        ELSE 'PENDING'::"InviteStatus"
    END;

ALTER TABLE "invites"
    ALTER COLUMN "expire_time" SET NOT NULL,
    ALTER COLUMN "expire_time" SET DEFAULT (timezone('UTC', CURRENT_TIMESTAMP) + INTERVAL '7 days');

DROP INDEX "uq_invite_email_workspace";
DROP INDEX "ix_invite_workspace_id";
CREATE INDEX "ix_invite_email_workspace" ON "invites"("email", "workspace_id");
CREATE INDEX "ix_invite_workspace_status_expire" ON "invites"("workspace_id", "status", "expire_time");
CREATE INDEX "ix_invite_workspace_create_id" ON "invites"("workspace_id", "create_time", "id");
