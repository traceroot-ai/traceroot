-- +goose Up

-- Check, once per query, that the project a public view is called for is the
-- project the API authenticated, and return nothing when it is not.
--
-- The API sends every SQL gateway statement with the query id
-- '<project_id>:<uuid4>', built by tenant_query_id() in rest/services/sql/service.py
-- (change both together). Each `project_id = {project_id:String}` scope in both views,
-- the dedup scan and both evaluation sub-selects, gains one more conjunct: the view
-- ARGUMENT must equal the tenant read from initialQueryID(), which is everything
-- before the last 37 characters (':' and the uuid) when the id has exactly that shape,
-- so a project id may itself contain ':'. Any other id yields NULL and the scope reads
-- nothing. Everything else is 018's spans view and 012's traces view unchanged.
--
-- What it is: a backstop against a validator or rewriter defect. SQL that gets through
-- naming another project's view call reads nothing, because the query id still names
-- the authenticated project. It fails closed: a missing id, one the server generated
-- and a malformed one all read nothing. It compares the argument with the id and
-- references no column, so ClickHouse folds it to a constant per query: measured on
-- 25.2, reads through both views were identical to the views without it (rows, marks,
-- bytes), and a mismatch skips the scan outright.
--
-- What it is not: a defence against a leaked read-only password, since whoever calls
-- the server picks the query id. It does not cover the self-host fallback's direct
-- reads of the physical tables by the application account, only reads through these
-- views. And it covers only views that carry it: every future public view must repeat
-- it on every project scope, which an integration test enforces on the migrated
-- database.
--
-- The query cache must stay off for every account that runs gateway SQL
-- (`use_query_cache = 0 CONST` in bootstrap/sql_gateway_readonly.sql, and the
-- fallback client's default). It keys on the SQL text and settings, not the query id;
-- measured, it served one project's cached answer to a query carrying another's id.
--
-- Deploy order: in the cloud, migrations run before the new API pods, so the API that
-- sends the query id must already be deployed. It ships separately, first. An older
-- API gets empty answers here, not errors. Self-host compose runs the migrations, then
-- recreates rest, so the old container answers empty during that restart window.
--
-- Rollback: a Helm rollback does not run goose Down. Run `goose down` to 019 BEFORE
-- rolling the API back to a release that sends no query id.
--
-- The replacements restate the definer clause; without it a view runs with the
-- caller's privileges, and the read-only account holds no grant on the physical
-- tables. Grants name the view, so they survive the DROP + CREATE.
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

DROP VIEW IF EXISTS traces_public_v1;

CREATE VIEW traces_public_v1
    DEFINER = sql_gateway_writer SQL SECURITY DEFINER AS
SELECT
    trace_id,
    trace_start_time,
    name,
    user_id,
    session_id,
    git_ref,
    git_repo,
    environment,
    metadata_map AS metadata
FROM
(
    SELECT
        trace_id, trace_start_time, name, user_id, session_id, git_ref, git_repo,
        environment, metadata_map, source
    FROM traces
    WHERE project_id = {project_id:String}
      AND trace_start_time >= greatest({start_time:DateTime64(3)}, toDateTime64('1970-01-01 00:00:00.000', 3))
      AND trace_start_time <= least({end_time:DateTime64(3)} - toIntervalMillisecond(1), toDateTime64('2149-06-06 23:59:59.999', 3))
      AND {project_id:String} = if(
          match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
          substring(initialQueryID(), 1, length(initialQueryID()) - 37),
          NULL)
    ORDER BY ch_update_time DESC
    LIMIT 1 BY trace_id
)
WHERE source = 'user'
  AND trace_id NOT IN (
      SELECT trace_id FROM traces WHERE project_id = {project_id:String} AND is_evaluation = 1
        AND {project_id:String} = if(
            match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
            substring(initialQueryID(), 1, length(initialQueryID()) - 37),
            NULL)
      UNION DISTINCT
      SELECT trace_id FROM spans  WHERE project_id = {project_id:String} AND is_evaluation = 1
        AND {project_id:String} = if(
            match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
            substring(initialQueryID(), 1, length(initialQueryID()) - 37),
            NULL)
  );

-- +goose Down

-- Restore the views without the check: spans as 018 left it, traces as 012 created
-- it, definer clause included.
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

DROP VIEW IF EXISTS traces_public_v1;

CREATE VIEW traces_public_v1
    DEFINER = sql_gateway_writer SQL SECURITY DEFINER AS
SELECT
    trace_id,
    trace_start_time,
    name,
    user_id,
    session_id,
    git_ref,
    git_repo,
    environment,
    metadata_map AS metadata
FROM
(
    SELECT
        trace_id, trace_start_time, name, user_id, session_id, git_ref, git_repo,
        environment, metadata_map, source
    FROM traces
    WHERE project_id = {project_id:String}
      AND trace_start_time >= greatest({start_time:DateTime64(3)}, toDateTime64('1970-01-01 00:00:00.000', 3))
      AND trace_start_time <= least({end_time:DateTime64(3)} - toIntervalMillisecond(1), toDateTime64('2149-06-06 23:59:59.999', 3))
    ORDER BY ch_update_time DESC
    LIMIT 1 BY trace_id
)
WHERE source = 'user'
  AND trace_id NOT IN (
      SELECT trace_id FROM traces WHERE project_id = {project_id:String} AND is_evaluation = 1
      UNION DISTINCT
      SELECT trace_id FROM spans  WHERE project_id = {project_id:String} AND is_evaluation = 1
  );
