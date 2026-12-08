# tests

Python tests use pytest from the repo root. Node tests cover the Mintlify docs and run with `node --test`. CI commands are in `.github/workflows/test.yml`.

## Layout

- `tests/conftest.py`: loads the root `.env`, defaults `RATE_LIMIT_ENABLED=false`, and resets cached ClickHouse, S3, trace-reader, and trace-discovery singletons between tests.
- `tests/rest/`: FastAPI router, auth, rate-limit, serialization, and service tests.
- `tests/worker/`: Celery task, ingest, OTLP transform, attachment, and token tests.
- `tests/db/`: ClickHouse client, migration, bootstrap, and query-settings tests.
- `tests/shared/`, `tests/services/`, `tests/tmux_tools/`: helpers and launcher tests.
- `tests/deploy/`: static guards over `docker-compose.prod.yml` and compose environment contracts.
- `tests/integration/`: live-service tests, marked `integration`.
- `tests/e2e/`: live end-to-end contract tests, skipped unless `TRACEROOT_E2E=1`.
- `tests/docs/`: documentation parity tests; `tests/docs-*.test.mjs` are Node checks for docs assets.
- `tests/fixtures/`: shared OTLP payloads and image byte fixtures.

## Running

```bash
uv run pytest tests/rest/test_traces_router.py -v
uv run pytest tests/worker/test_otel_transform.py -v
uv run pytest tests/rest -k rate_limit -v
uv run coverage run -m pytest tests/ --durations=10
```

`pyproject.toml` sets `testpaths = ["tests"]` and `pythonpath = ["backend"]`, so run from the root and import as `rest.*`, `worker.*`, `db.*`, `shared.*`. A few tests also live inside `backend/worker/tests/`; the canonical suite is under `tests/`.

## Services

Most tests are unit tests with stubbed clients. These need Docker:

- Postgres tests (`*.db.test.ts`) and the e2e contract need a migrated Postgres.
- ClickHouse integration tests need a throwaway ClickHouse.
- `tests/deploy/` only reads compose files.

Bring up infra and migrate the same way CI does:

```bash
docker compose up -d --wait postgres clickhouse redis
(cd frontend/packages/core && pnpm exec prisma migrate deploy)
docker compose run --rm migrate-clickhouse up
```

The SQL gateway integration suite is destructive and must target a throwaway server:

```bash
SQL_GATEWAY_IT_CLICKHOUSE_HOST=localhost \
SQL_GATEWAY_IT_CLICKHOUSE_PORT=8123 \
SQL_GATEWAY_IT_CLICKHOUSE_USER=it \
SQL_GATEWAY_IT_CLICKHOUSE_PASSWORD=it \
SQL_GATEWAY_IT_REQUIRED=1 \
uv run pytest tests/integration -m integration
```

`tests/integration/conftest.py` registers the `integration` marker. `SQL_GATEWAY_IT_REQUIRED=1` turns a missing host into a failure instead of a skip, which is what CI sets.

The e2e contract needs a running REST (`:8000`), ClickHouse, Redis, and the environment variables listed in `tests/e2e/test_agent_trace_contract.py`; without `TRACEROOT_E2E=1` it skips.

## Node docs tests

From the repo root:

```bash
node --test tests/docs-*.test.mjs
```

These check favicon rewriting, embedded fonts, and footer analytics isolation. They do not need the dev stack.

## Coverage

CI produces backend Cobertura coverage and frontend lcov coverage, then `diff-cover` enforces at least 80% on changed lines. Run `uv run coverage report` locally after the coverage command to see missed lines. New behaviour needs a test that covers the new lines.
