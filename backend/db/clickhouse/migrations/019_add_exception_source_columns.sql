-- +goose Up

-- Add `exception_source_*` to spans: where the span's exception was RAISED,
-- extracted at ingest from the last exception event's stacktrace (issue
-- #3909). These are distinct from the `git_source_*` columns, which record
-- where the decorated span was CALLED; the Error panel showed the call site
-- as if it were the failure point. Nullable with no DEFAULT backfill: rows
-- ingested before this migration (and SDKs that send no stacktrace) simply
-- have no origin, and readers fall back to the call site, labelled as such.
-- Metadata-only ADDs: none of the columns is in a sort or partition key.
--
-- The no-I/O projection is rebuilt to carry the columns, mirroring 013, so
-- reads grouping or filtering on them keep time pruning. In-place DROP + ADD,
-- no MATERIALIZE, as 013 describes.
--
-- The public spans view is replaced (DROP + CREATE, definer restated, as 018
-- requires) to append the three columns after `error_type`, in the public
-- schema contract's order. Everything else is 018's definition unchanged; the
-- traces view is not touched.

ALTER TABLE spans ADD COLUMN IF NOT EXISTS exception_source_file Nullable(String);
ALTER TABLE spans ADD COLUMN IF NOT EXISTS exception_source_line Nullable(Int32);
ALTER TABLE spans ADD COLUMN IF NOT EXISTS exception_source_function Nullable(String);

ALTER TABLE spans DROP PROJECTION IF EXISTS spans_no_io_by_start_time;

ALTER TABLE spans ADD PROJECTION spans_no_io_by_start_time
(
    SELECT
        span_id, trace_id, parent_span_id, project_id,
        span_start_time, span_end_time, name, span_kind,
        status, status_message, model_name, cost,
        input_tokens, output_tokens, total_tokens,
        git_source_file, git_source_line, git_source_function,
        ch_create_time, ch_update_time, environment, usage_details,
        source, error_type,
        exception_source_file, exception_source_line, exception_source_function
    ORDER BY (project_id, span_start_time, trace_id, span_id)
);

DROP VIEW IF EXISTS spans_public_v1;

CREATE VIEW spans_public_v1
    DEFINER = sql_gateway_writer SQL SECURITY DEFINER AS
SELECT
    span_id,
    trace_id,
    parent_span_id,
    span_start_time,
    span_end_time,
    dateDiff('millisecond', span_start_time, span_end_time) AS duration_ms,
    name,
    span_kind,
    status,
    status_message,
    model_name,
    cost,
    input_tokens,
    output_tokens,
    total_tokens,
    environment,
    metadata_map AS metadata,
    git_source_file,
    git_source_line,
    git_source_function,
    error_type,
    exception_source_file,
    exception_source_line,
    exception_source_function
FROM
(
    SELECT
        span_id, trace_id, parent_span_id, span_start_time, span_end_time, name,
        span_kind, status, status_message, model_name, cost, input_tokens,
        output_tokens, total_tokens, environment, metadata_map,
        git_source_file, git_source_line, git_source_function, error_type,
        exception_source_file, exception_source_line, exception_source_function, source
    FROM spans
    WHERE project_id = {project_id:String}
      AND span_start_time >= greatest({start_time:DateTime64(3)}, toDateTime64('1970-01-01 00:00:00.000', 3))
      AND span_start_time <= least({end_time:DateTime64(3)} - toIntervalMillisecond(1), toDateTime64('2149-06-06 23:59:59.999', 3))
      AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
    ORDER BY ch_update_time DESC
    LIMIT 1 BY trace_id, span_id
)
WHERE source = 'user'
  AND trace_id NOT IN (
      SELECT trace_id FROM traces WHERE project_id = {project_id:String} AND is_evaluation = 1
        AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
      UNION DISTINCT
      SELECT trace_id FROM spans  WHERE project_id = {project_id:String} AND is_evaluation = 1
        AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
  );

-- +goose Down

-- Restore the 018 spans view (no exception_source_*), definer clause included.
DROP VIEW IF EXISTS spans_public_v1;

CREATE VIEW spans_public_v1
    DEFINER = sql_gateway_writer SQL SECURITY DEFINER AS
SELECT
    span_id,
    trace_id,
    parent_span_id,
    span_start_time,
    span_end_time,
    dateDiff('millisecond', span_start_time, span_end_time) AS duration_ms,
    name,
    span_kind,
    status,
    status_message,
    model_name,
    cost,
    input_tokens,
    output_tokens,
    total_tokens,
    environment,
    metadata_map AS metadata,
    git_source_file,
    git_source_line,
    git_source_function,
    error_type
FROM
(
    SELECT
        span_id, trace_id, parent_span_id, span_start_time, span_end_time, name,
        span_kind, status, status_message, model_name, cost, input_tokens,
        output_tokens, total_tokens, environment, metadata_map,
        git_source_file, git_source_line, git_source_function, error_type, source
    FROM spans
    WHERE project_id = {project_id:String}
      AND span_start_time >= greatest({start_time:DateTime64(3)}, toDateTime64('1970-01-01 00:00:00.000', 3))
      AND span_start_time <= least({end_time:DateTime64(3)} - toIntervalMillisecond(1), toDateTime64('2149-06-06 23:59:59.999', 3))
      AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
    ORDER BY ch_update_time DESC
    LIMIT 1 BY trace_id, span_id
)
WHERE source = 'user'
  AND trace_id NOT IN (
      SELECT trace_id FROM traces WHERE project_id = {project_id:String} AND is_evaluation = 1
        AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
      UNION DISTINCT
      SELECT trace_id FROM spans  WHERE project_id = {project_id:String} AND is_evaluation = 1
        AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
  );

-- Restore the 013 projection (no exception_source_*), then drop the columns.
ALTER TABLE spans DROP PROJECTION IF EXISTS spans_no_io_by_start_time;

ALTER TABLE spans ADD PROJECTION spans_no_io_by_start_time
(
    SELECT
        span_id, trace_id, parent_span_id, project_id,
        span_start_time, span_end_time, name, span_kind,
        status, status_message, model_name, cost,
        input_tokens, output_tokens, total_tokens,
        git_source_file, git_source_line, git_source_function,
        ch_create_time, ch_update_time, environment, usage_details,
        source, error_type
    ORDER BY (project_id, span_start_time, trace_id, span_id)
);

ALTER TABLE spans DROP COLUMN IF EXISTS exception_source_function;
ALTER TABLE spans DROP COLUMN IF EXISTS exception_source_line;
ALTER TABLE spans DROP COLUMN IF EXISTS exception_source_file;
