---
name: clickhouse-migration
description: Add, apply, and verify a ClickHouse schema migration using goose in traceroot; use when changing spans, traces, detector tables, SQL gateway views, projections, or any table under backend/db/clickhouse/migrations.
---

# ClickHouse migration

## Steps

1. Read the latest migrations and the table you are changing.

   ```bash
   ls backend/db/clickhouse/migrations
   sed -n 1,80p backend/db/clickhouse/migrations/0NN_<latest>.sql
   ```

   Completion: you know the current highest version number and the table engine, sort key, and partition key involved.

2. Create the next file as `backend/db/clickhouse/migrations/NNN_snake_case.sql`, incrementing the zero-padded version. Do not reuse or renumber existing files; `tests/db/test_migration_versions_are_unique.py` enforces uniqueness.

   Completion: the new file has the next free `NNN` and a name that describes the schema change.

3. Add the goose annotations and both directions where possible.

   ```sql
   -- +goose Up
   ALTER TABLE spans ADD COLUMN IF NOT EXISTS example String;

   -- +goose Down
   ALTER TABLE spans DROP COLUMN IF EXISTS example;
   ```

   Keep migrations additive when a rollback could destroy trace data. Write a header comment when the change depends on a role, view, or bootstrap object, as `012_create_public_sql_views.sql` does for `sql_gateway_writer`.

   Completion: the file starts with `-- +goose Up`, and the SQL is valid for the ClickHouse version used by compose.

4. Apply it the way the launcher and CI do.

   ```bash
   docker compose run --rm migrate-clickhouse up
   ```

   `make dev` also applies migrations through the local `goose` binary or the Docker fallback. `run_goose`, defined in `backend/db/clickhouse/migrate.py`, is called from `backend/worker/celery_app.py` on worker startup. If the migration touches SQL gateway views, ensure `clickhouse-init` has created the gateway users first.

   Completion: the command exits 0 and the new migration is recorded by goose.

5. Update dependent code and tests. Add or adjust a test in `tests/db/` that asserts the schema or query behaviour, and update any service SQL that reads the column or view.

   ```bash
   uv run pytest tests/db -v
   ```

   Completion: all `tests/db` tests pass.

6. If the change affects the public SQL gateway views, regenerate and verify the public contract.

   ```bash
   uv run pytest tests/integration -m integration -v
   uv run python scripts/sync_public_openapi.py --check
   ```

   The integration suite needs the throwaway ClickHouse variables from `tests/AGENTS.md`. Completion: the integration suite passes against a disposable server and the OpenAPI check exits 0.

7. Run lint on the changed Python or SQL-adjacent code.

   ```bash
   uv run ruff check backend/db tests/db
   uv run ruff format --check backend/db tests/db
   ```

   Completion: both pass, and the migration is staged with its tests.
