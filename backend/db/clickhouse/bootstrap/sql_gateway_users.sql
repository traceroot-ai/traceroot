-- SQL Gateway writer provisioning, for compose.
--
-- Idempotent. The `clickhouse-init` compose service pipes this through
-- clickhouse-client BEFORE `migrate-clickhouse` runs, because migration 012
-- creates the public views with `DEFINER = sql_gateway_writer`. ClickHouse
-- resolves that DEFINER at CREATE VIEW time, so the user MUST exist first or
-- `goose up` fails with "There is no user 'sql_gateway_writer'".
--
-- Grants here are NAME-BASED: ClickHouse records them even when the target
-- table/view does not exist yet (verified on 24.3.18.7), so this whole script
-- safely runs before the migrations create the physical tables and the views.
--
-- Passwords are substituted by the `clickhouse-init` service as SHA-256 hashes:
-- `__WRITER_HASH__` and `__RO_HASH__` are placeholders, never literal values, and
-- the raw passwords never appear in this file, in the container's command line or
-- in ClickHouse's query_log. The writer holds SELECT on the PHYSICAL tables, so it
-- must never be passwordless: an account with no password there would expose every
-- project's raw rows, including the blobs the curated views deliberately omit.
-- When SQL_GATEWAY_WRITER_PASSWORD is unset, clickhouse-init generates a random one and
-- never stores it. Nothing authenticates as the writer, which exists only because the
-- views name it as their DEFINER, so the value is write-only by construction and the
-- account is still never passwordless.
--
-- The read-only gateway account is in sql_gateway_readonly.sql, provisioned only when
-- CLICKHOUSE_RO_PASSWORD is set. The writer cannot be made optional the same way:
-- migration 012 needs it whether or not anyone uses the gateway.
--
-- The database is substituted as `__DB__` by clickhouse-init from CLICKHOUSE_DATABASE,
-- the same value migrate-clickhouse targets. Hardcoding `default` here meant the grants
-- landed on a different database from the tables whenever that variable was changed.

-- 1) Scoped writer = the view DEFINER. SELECT on the physical tables only; NOT a superuser.
CREATE USER IF NOT EXISTS sql_gateway_writer IDENTIFIED WITH sha256_hash BY '__WRITER_HASH__';
ALTER USER sql_gateway_writer IDENTIFIED WITH sha256_hash BY '__WRITER_HASH__';
GRANT SELECT ON __DB__.spans  TO sql_gateway_writer;
GRANT SELECT ON __DB__.traces TO sql_gateway_writer;

-- 2) Tenant scope, enforced by the database for reads through the curated views.
-- The views are SQL SECURITY DEFINER, so they read the physical tables AS the writer and
-- the writer's row policies apply whoever called the view: the read-only account, or the
-- application account on the self-host fallback. (A policy bound to the caller does
-- nothing inside a DEFINER view.) Each policy admits a row only when its project_id is
-- the tenant named in the query id:
--
--   query id = '<project_id>:<uuid4>'      (rest/services/sql/service.py)
--   tenant   = everything before the last 37 characters, when the id has that shape
--
-- Anything else, including an id the server generated, yields NULL, and
-- `project_id = NULL` admits nothing. Cutting a fixed length from the END rather than
-- splitting on ':' lets a project id contain ':'. The column stays bare on the left so
-- the primary key still prunes on it. Measured on 25.2 with 600k spans, a two-day count
-- through spans_public_v1 as the read-only account read the same 29 marks and 237,568
-- rows with and without the policies (read bytes rose from 0.97 MB to 6.7 MB). The views
-- did not use the spans projection either way.
--
-- What this is: a backstop against a validator or rewriter defect that lets SQL through
-- naming another project's view call. The API sends the AUTHENTICATED project in the
-- query id, so such SQL reads nothing rather than that project's rows. What it is not:
-- a defence against a leaked read-only password. The query id is a request parameter,
-- chosen by whoever holds the credentials, so they can name any project. Nor does it
-- cover anything but the views: every account other than the writer is unrestricted
-- below, so on the self-host fallback, which runs user SQL as the privileged application
-- account, SQL that reaches a physical table directly still reads every tenant's rows.
--
-- Where it exists: only where this script runs, which is the compose stack's
-- clickhouse-init. The Helm chart provisions the gateway accounts itself and does not
-- install these policies yet; that is a follow-up in the chart's repository.
--
-- Rollout: the API must send the query id BEFORE these policies exist, or every SQL API
-- read comes back empty (no error, just no rows). A compose `up` replaces the rest
-- containers after this runs, so old ones serve empty SQL answers until replaced.
-- Rollback: rolling the API back to a release that sends no query id needs the policies
-- dropped first, with the database substituted as below:
--
--   DROP ROW POLICY IF EXISTS sql_gateway_writer_deny ON __DB__.*,
--       sql_gateway_others_unrestricted ON __DB__.*,
--       sql_gateway_others_unrestricted ON __DB__.spans,
--       sql_gateway_others_unrestricted ON __DB__.traces,
--       sql_gateway_tenant_scope ON __DB__.spans,
--       sql_gateway_tenant_scope ON __DB__.traces
--
-- Policies are name-based like the grants above, so this runs before the migrations
-- create the tables, but after the CREATE USER: a policy naming a missing account fails.
--
-- Order matters, because clickhouse-client stops at the first failing statement and a
-- table-level policy replaces the database-level ones on that table:
--
-- * The writer's deny comes first, so on any table without a policy of its own the
--   writer reads nothing, and a failure partway leaves it denied, not open. It is
--   PERMISSIVE: RESTRICTIVE would AND with the tenant policies and zero them.
-- * Every other account is then named by a USING 1 policy, on the database and, before
--   the tenant policy, on each table. Stated rather than left to the server flag
--   users_without_row_policies_can_read_rows: an account no policy names on a table
--   that has policies falls back to that flag, and with it off the application would
--   read nothing. Creating the table's unrestricted policy first means no partial run
--   leaves the application unnamed on a table that already has a tenant policy.
CREATE ROW POLICY OR REPLACE sql_gateway_writer_deny ON __DB__.*
    AS PERMISSIVE FOR SELECT USING 0 TO sql_gateway_writer;
CREATE ROW POLICY OR REPLACE sql_gateway_others_unrestricted ON __DB__.*
    AS PERMISSIVE FOR SELECT USING 1 TO ALL EXCEPT sql_gateway_writer;
CREATE ROW POLICY OR REPLACE sql_gateway_others_unrestricted ON __DB__.spans
    AS PERMISSIVE FOR SELECT USING 1 TO ALL EXCEPT sql_gateway_writer;
-- Parses tenant_query_id() in rest/services/sql/service.py: change both together.
CREATE ROW POLICY OR REPLACE sql_gateway_tenant_scope ON __DB__.spans
    AS PERMISSIVE FOR SELECT
    USING project_id = if(
        match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
        substring(initialQueryID(), 1, length(initialQueryID()) - 37),
        NULL)
    TO sql_gateway_writer;
CREATE ROW POLICY OR REPLACE sql_gateway_others_unrestricted ON __DB__.traces
    AS PERMISSIVE FOR SELECT USING 1 TO ALL EXCEPT sql_gateway_writer;
-- Parses tenant_query_id() in rest/services/sql/service.py: change both together.
CREATE ROW POLICY OR REPLACE sql_gateway_tenant_scope ON __DB__.traces
    AS PERMISSIVE FOR SELECT
    USING project_id = if(
        match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
        substring(initialQueryID(), 1, length(initialQueryID()) - 37),
        NULL)
    TO sql_gateway_writer;
