-- +goose Up
-- Only accepted llm.cost.total values are marked. Existing rows and older
-- writers default to the worker's original price inference.
ALTER TABLE spans ADD COLUMN IF NOT EXISTS cost_reported UInt8 DEFAULT 0;

-- +goose Down
ALTER TABLE spans DROP COLUMN IF EXISTS cost_reported;
