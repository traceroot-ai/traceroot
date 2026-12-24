-- +goose Up
-- An append-only record of every span as it lands, kept apart from `spans` so
-- that deleting trace data (the retention sweep, delete-by-user, project
-- deletion, privacy requests) can never lower billed usage.
--
-- One thin row per inserted span: ids plus project and source, never the
-- span's content. Rows are never updated or deduplicated here. When the same
-- span is written twice (a retried task, a resent batch) both rows land, and
-- the reader counts each id once inside its 24 h lookback.
--
-- No delete path may touch this table. It drops whole day partitions after 62
-- days, which covers the current and the previous billing period, so any hour
-- can be counted again from its ids in a dispute. The billing worker never
-- freezes an hour older than this TTL minus one day; change the two together.
--
-- recorded_at is ClickHouse's clock at insert, not the span's ch_create_time,
-- so every hour is cut on one clock.
CREATE TABLE IF NOT EXISTS usage_log
(
    recorded_at DateTime('UTC') DEFAULT now(),
    project_id  String,
    source      LowCardinality(String),
    trace_id    String,
    span_id     String
)
ENGINE = MergeTree
PARTITION BY toYYYYMMDD(recorded_at)
ORDER BY (toStartOfHour(recorded_at), project_id, trace_id, span_id)
TTL recorded_at + INTERVAL 62 DAY
SETTINGS ttl_only_drop_parts = 1;

-- Fires once per block inserted into `spans` and appends its ids. It selects
-- columns only, with no joins and nothing that can throw. Span inserts also set
-- materialized_views_ignore_errors, so if this view ever fails, the span still
-- lands and the failure is logged as a warning. Releases without this migration do
-- not set it. Before rolling back to one, drop this view, or a failure in it would
-- stop spans from being stored.
-- goose records this migration as applied, so a later deploy does not bring a
-- dropped view back. To restore it, run the statement below again.
--
-- The ch_create_time filter keeps copies of old rows out of the log: a
-- rebuild that copies them (as 005 did) carries each row's original
-- ch_create_time, and that span was logged when it first arrived. Twelve
-- hours sits inside the reader's 24 h lookback, so a recent row copied again
-- is logged twice and counted once, and ordinary clock skew between the API
-- host and ClickHouse cannot drop a new span.
--
-- No SQL SECURITY clause: by default the server stores none, so no account is
-- recorded as the view's definer (the integration tests pin this).
--
-- A later rebuild that swaps `spans` by RENAME must drop and recreate this
-- view after the swap, so that it is attached to the new table, and must
-- check that the new table still has every column selected below.
CREATE MATERIALIZED VIEW IF NOT EXISTS usage_log_mv TO usage_log AS
SELECT
    now() AS recorded_at,
    project_id,
    source,
    trace_id,
    span_id
FROM spans
WHERE ch_create_time >= now() - INTERVAL 12 HOUR;

-- +goose Down
DROP VIEW IF EXISTS usage_log_mv;
DROP TABLE IF EXISTS usage_log;
