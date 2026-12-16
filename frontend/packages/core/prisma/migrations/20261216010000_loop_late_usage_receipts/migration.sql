ALTER TABLE loop_call_receipts ADD COLUMN late boolean NOT NULL DEFAULT false;
ALTER TABLE loop_call_receipts ADD COLUMN received_at timestamp(6) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC');
