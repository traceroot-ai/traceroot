-- +goose Up

-- Let the spans view take the trace IDs a query filters on, and apply them inside
-- the dedup subquery, beside the project and time bounds, and in both evaluation
-- sub-selects.
--
-- The view dedups before any caller filter (see 012), and ClickHouse cannot push a
-- predicate past LIMIT BY, so a query filtering on trace_id read every span of the
-- project in its time window before keeping the few traces it asked for. The
-- physical table is sorted (project_id, trace_id, span_start_time, span_id), so the
-- same predicate inside the dedup lets the primary key skip the other traces.
--
-- Filtering there is exact because trace_id is part of the dedup key: every version
-- of a span shares its trace_id, so dropping other traces first cannot change which
-- version of a kept span wins. A column outside the key, such as source, can differ
-- between versions and would change the winner, which is why the row filters stay
-- outside the dedup.
--
-- The evaluation sub-selects take the same list. On spans it skips every other
-- trace's evaluation flags. On traces it prunes little, because that table sorts by
-- start date before trace_id and the sub-selects stay unbounded in time (see 012).
-- It is exact on both: every row the view returns already carries a listed trace_id,
-- and whether one trace is an evaluation trace does not depend on the others.
--
-- `trace_id IN {trace_ids}` rather than has(): has() does not use the primary key,
-- so it reads the same granules as no filter at all.
--
-- An empty list means every trace. A view parameter cannot be optional, so every
-- direct caller has to pass trace_ids, and one that omits it fails with Code 456.
-- The SQL gateway's rewriter always passes it, an empty list when it cannot narrow
-- the query to named traces, and the Helm chart's verification probe passes an empty
-- list.
--
-- Everything else is 015's definition unchanged. The traces view is not touched.
--
-- The replacement MUST restate the definer clause. Without it the view runs with
-- the caller's privileges, and the read-only gateway account holds no grant on the
-- physical tables, so every gateway query would fail. Grants name the view, so the
-- read-only account keeps its grant across the DROP + CREATE.
--
-- DROP + CREATE, not CREATE OR REPLACE: replacing an existing view needs
-- renameat2(), which EFS does not support.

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

-- +goose Down

-- Restore the 015 spans view (no trace_ids), definer clause included.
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
    ORDER BY ch_update_time DESC
    LIMIT 1 BY trace_id, span_id
)
WHERE source = 'user'
  AND trace_id NOT IN (
      SELECT trace_id FROM traces WHERE project_id = {project_id:String} AND is_evaluation = 1
      UNION DISTINCT
      SELECT trace_id FROM spans  WHERE project_id = {project_id:String} AND is_evaluation = 1
  );
