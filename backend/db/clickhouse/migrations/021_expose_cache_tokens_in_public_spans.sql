-- +goose Up
-- Expose the reported cache token breakdown without changing tenant or evaluation scope.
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
    if(mapContains(usage_details, 'cache_read_tokens'), usage_details['cache_read_tokens'], CAST(NULL AS Nullable(Int64))) AS cache_read_tokens,
    if(mapContains(usage_details, 'cache_write_tokens'), usage_details['cache_write_tokens'], CAST(NULL AS Nullable(Int64))) AS cache_write_tokens
FROM
(
    SELECT
        span_id, trace_id, parent_span_id, span_start_time, span_end_time, name,
        span_kind, status, status_message, model_name, cost, input_tokens,
        output_tokens, total_tokens, environment, metadata_map,
        git_source_file, git_source_line, git_source_function, error_type, source, usage_details
    FROM spans
    WHERE project_id = {project_id:String}
      AND span_start_time >= greatest({start_time:DateTime64(3)}, toDateTime64('1970-01-01 00:00:00.000', 3))
      AND span_start_time <= least({end_time:DateTime64(3)} - toIntervalMillisecond(1), toDateTime64('2149-06-06 23:59:59.999', 3))
      AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
      AND {project_id:String} = if(
          match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
          substring(initialQueryID(), 1, length(initialQueryID()) - 37),
          NULL)
    ORDER BY ch_update_time DESC
    LIMIT 1 BY trace_id, span_id
)
WHERE source = 'user'
  AND trace_id NOT IN (
      SELECT trace_id FROM traces WHERE project_id = {project_id:String} AND is_evaluation = 1
        AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
        AND {project_id:String} = if(
            match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
            substring(initialQueryID(), 1, length(initialQueryID()) - 37),
            NULL)
      UNION DISTINCT
      SELECT trace_id FROM spans  WHERE project_id = {project_id:String} AND is_evaluation = 1
        AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
        AND {project_id:String} = if(
            match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
            substring(initialQueryID(), 1, length(initialQueryID()) - 37),
            NULL)
  );

-- +goose Down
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
      AND {project_id:String} = if(
          match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
          substring(initialQueryID(), 1, length(initialQueryID()) - 37),
          NULL)
    ORDER BY ch_update_time DESC
    LIMIT 1 BY trace_id, span_id
)
WHERE source = 'user'
  AND trace_id NOT IN (
      SELECT trace_id FROM traces WHERE project_id = {project_id:String} AND is_evaluation = 1
        AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
        AND {project_id:String} = if(
            match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
            substring(initialQueryID(), 1, length(initialQueryID()) - 37),
            NULL)
      UNION DISTINCT
      SELECT trace_id FROM spans  WHERE project_id = {project_id:String} AND is_evaluation = 1
        AND (empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})
        AND {project_id:String} = if(
            match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
            substring(initialQueryID(), 1, length(initialQueryID()) - 37),
            NULL)
  );
