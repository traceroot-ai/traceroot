-- Which OAuth client (the connected assistant) made an MCP write; null on every other row.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- AlterTable
ALTER TABLE "audit_logs" ADD COLUMN "oauth_client_id" VARCHAR;

COMMIT;
