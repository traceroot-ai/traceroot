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

-- 2) Tenant scope, enforced by the database. The curated views are SQL SECURITY
-- DEFINER, so they read the physical tables AS the writer, and the writer's row
-- policies are the ones that apply, whoever called the view. (A policy bound to the
-- read-only caller does nothing inside a DEFINER view.) Each policy admits a row only
-- when its project_id is the tenant the API put in the query id, which the SQL itself
-- cannot set:
--
--   query id = '<project_id>:<uuid4>'      (rest/services/sql/service.py)
--   tenant   = everything before the last 37 characters, when the id has that shape
--
-- Anything else, including an id the server generated, yields NULL, and
-- `project_id = NULL` admits nothing. The project is cut from the END by a fixed
-- length rather than split on the separator, so a project id may contain ':'. The
-- column stays bare on the left so the primary key still prunes on it.
--
-- Rollout: the API must send the query id BEFORE these exist, or every SQL API read
-- comes back empty. Policies are name-based like the grants above, so this runs
-- before the migrations create the tables.
--
-- Deny first: on any other table of the database the writer reads nothing. This is a
-- PERMISSIVE policy (RESTRICTIVE would AND with the tenant policies and zero them),
-- and the table-level policies below replace it on spans and traces. It is created
-- before them so that a failure partway leaves the writer denied, not open.
CREATE ROW POLICY OR REPLACE sql_gateway_writer_deny ON __DB__.*
    AS PERMISSIVE FOR SELECT USING 0 TO sql_gateway_writer;
-- Every other account reads every row, as before. Stated rather than left to the
-- server flag users_without_row_policies_can_read_rows: once a table has a policy,
-- an account no policy names falls back to that flag, and a server with it off would
-- hide every row from the application.
CREATE ROW POLICY OR REPLACE sql_gateway_others_unrestricted ON __DB__.*
    AS PERMISSIVE FOR SELECT USING 1 TO ALL EXCEPT sql_gateway_writer;
CREATE ROW POLICY OR REPLACE sql_gateway_tenant_scope ON __DB__.spans
    AS PERMISSIVE FOR SELECT
    USING project_id = if(
        match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
        substring(initialQueryID(), 1, length(initialQueryID()) - 37),
        NULL)
    TO sql_gateway_writer;
CREATE ROW POLICY OR REPLACE sql_gateway_others_unrestricted ON __DB__.spans
    AS PERMISSIVE FOR SELECT USING 1 TO ALL EXCEPT sql_gateway_writer;
CREATE ROW POLICY OR REPLACE sql_gateway_tenant_scope ON __DB__.traces
    AS PERMISSIVE FOR SELECT
    USING project_id = if(
        match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
        substring(initialQueryID(), 1, length(initialQueryID()) - 37),
        NULL)
    TO sql_gateway_writer;
CREATE ROW POLICY OR REPLACE sql_gateway_others_unrestricted ON __DB__.traces
    AS PERMISSIVE FOR SELECT USING 1 TO ALL EXCEPT sql_gateway_writer;
