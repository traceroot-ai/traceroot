-- Keep this the only statement so Prisma can build the index outside a transaction.
CREATE INDEX CONCURRENTLY "idx_email_send_provider_id" ON "email_sends" ("provider_id");
