BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE "workspaces"
  ADD COLUMN "billing_checkout_session_id" TEXT,
  ADD COLUMN "billing_checkout_session_created_at" TIMESTAMP(6);

COMMIT;
