# backend

Python 3.11 FastAPI and Celery code. Imports resolve from `backend/` (`rest.*`, `worker.*`, `db.*`, `shared.*`), which is also pytest's `pythonpath`.

## Layout

- `rest/main.py`: FastAPI app, middleware, exception handlers, router registration, `/health`.
- `rest/routers/`: HTTP endpoints grouped by resource. `public/` holds `/api/v1/public/*` endpoints for API keys, CLI, and SDKs. `internal/` holds service-to-service routes.
- `rest/schemas/`: Pydantic request and response models, one module per resource.
- `rest/services/`: business logic and data access (trace readers, filters, S3, SQL gateway). Routers stay thin and delegate here.
- `rest/openapi_public.py`: builds the public OpenAPI contract.
- `worker/`: Celery app (`celery_app.py`), ingest tasks, detector tasks, token pricing, OTLP transforms.
- `db/clickhouse/`: client, query settings, `migrations/` (goose), `bootstrap/` (SQL gateway users and views).
- `shared/`: `Settings` in `config.py`, enums, Redis helpers, OTLP parsing, span attributes, attachments.

## Adding an endpoint

Routers stay thin: parse the request, take auth from `rest/routers/deps.py`, apply the rate-limit decorator used by neighbouring routes, and return a schema from `rest/schemas/`. Service modules in `rest/services/` own ClickHouse and S3 access plus business logic. User-session routes live in `rest/routers/`; API-key and CLI routes live in `rest/routers/public/` and keep the `/api/v1/public/` prefix. Follow `.claude/skills/add-rest-endpoint/SKILL.md` for registration, OpenAPI regeneration, and tests.

## Celery conventions

- The app is `worker.celery_app.app`; task modules live beside it. `ingest_tasks.py` is auto-discovered, and its tasks use explicit names such as `worker.ingest_tasks.backfill_eval_result_costs`.
- Follow the existing task decorators: an explicit `name`, and for ingest tasks `bind=True`, `autoretry_for`, retry backoff, and `on_failure` quarantine. Ingest work disables retries for permanently bad payloads (`UndecodableBatchError`).
- Keep task bodies small: fetch from S3/Postgres, transform, insert into ClickHouse, and return a counts dict. Put transforms in `otel_transform.py` or `detector_transform.py` so they stay unit-testable without a broker.
- Periodic tasks belong in `app.conf.beat_schedule`. Sizing comes from `settings.worker.concurrency`.

Completion check: the task is callable by name, and a unit test in `tests/worker/` exercises the transform or handler without a running worker.

## ClickHouse migrations

Migrations are goose SQL files in `db/clickhouse/migrations/`, named `NNN_snake_case.sql` and containing `-- +goose Up` (and `-- +goose Down` where reversible). Apply them with:

```bash
docker compose run --rm migrate-clickhouse up
```

`run_goose` is defined in `db/clickhouse/migrate.py` and called from `worker/celery_app.py` on worker startup; `make dev` also applies migrations through the local `goose` binary or the Docker fallback. Follow `.claude/skills/clickhouse-migration/SKILL.md` for the procedure, version checks, and tests.

## Backend tests

```bash
uv run pytest tests/rest/test_traces_router.py -v
uv run pytest tests/worker -v
uv run coverage run -m pytest tests/ --durations=10
```

`tests/conftest.py` loads the root `.env` and defaults `RATE_LIMIT_ENABLED=false`, and resets cached ClickHouse, S3, and trace-service singletons between tests. Use `tests/fixtures/` for OTLP payloads and image bytes instead of hand-building them.
