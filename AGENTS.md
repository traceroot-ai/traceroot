# traceroot agent guide

traceroot is an open-source tracing and improvement platform for AI agents. It ingests OpenTelemetry traces over HTTP, stores them in ClickHouse, reads them through a FastAPI REST service, runs Celery ingest and detector jobs, and serves a Next.js dashboard. Postgres (through Prisma) holds product state, ClickHouse holds trace data, Redis is the Celery broker, and MinIO/S3 stores staged trace batches and attachments. Mintlify documentation lives in `docs/`.

## Repo map

- `backend/rest/`: FastAPI app, routers, schemas, services, public OpenAPI generator.
- `backend/worker/`: Celery app plus ingest, detector, attachment, and token-pricing tasks.
- `backend/db/clickhouse/`: ClickHouse client, bootstrap SQL, and goose migrations.
- `backend/shared/`: settings, enums, Redis, OTLP, attachments, span attributes.
- `frontend/`: pnpm workspace with the Next.js app, worker, MCP server, shared packages, and enterprise agent.
- `frontend/ui/`: Next.js 16 dashboard (`traceroot-ui`); design system in `frontend/ui/DESIGN.md`.
- `docs/`: Mintlify source; `docs/docs.json` owns navigation and theme.
- `tests/`: Python test suite (pytest) plus Node docs tests (`tests/docs-*.test.mjs`).
- `ee/`: Enterprise Edition license helpers; `frontend/ee/` holds EE product code.
- `docker/`: Dockerfiles and goose bootstrap assets; `docker-compose.yml` is the dev infra.
- `scripts/`: maintenance CLIs such as OpenAPI sync and doc snippet sync.
- `tmux_tools/`: the `make dev` launcher and tmux window layout.
- `examples/`: runnable Python/TypeScript samples whose marked snippets feed the docs.

## Request path

1. An SDK posts OTLP to the public ingest route in `backend/rest/routers/public/traces.py`, which stages the body in S3 and enqueues `process_s3_traces`.
2. The Celery worker in `backend/worker/ingest_tasks.py` decodes the batch, transforms it in `otel_transform.py`, and inserts traces and spans into ClickHouse.
3. Read routes in `backend/rest/routers/` query ClickHouse through `backend/rest/services/trace_reader.py` and `trace_discovery.py`.
4. The dashboard in `frontend/ui/` calls Next.js route handlers with cookies, or the Python API through `NEXT_PUBLIC_API_URL`.
5. Detector tasks in `backend/worker/detector_tasks.py` read detector config from Postgres and enqueue runs. Detector run and finding rows live in ClickHouse and are written through the internal REST routes. `frontend/worker` and `frontend/packages/core` own billing and product state through Prisma.

## Setup and dev

Prerequisites: Docker Desktop, `uv`, `pnpm` (workspace pins `pnpm@10.33.4`), `tmux`, and `goose` for ClickHouse migrations. CI uses Python 3.11 and Node 24; match those versions locally.

```bash
cp .env.example .env
make dev
```

`make dev` installs the pre-commit hook, syncs Python and frontend dependencies, starts Postgres, ClickHouse, MinIO, and Redis, runs Prisma and goose migrations, and launches one tmux window per service. Re-running it reattaches. Local ports: web 3000, REST 8000, agent 8100, MCP 8200.

| Command | Use |
| --- | --- |
| `make dev-autoreload` | Same as `make dev`, with backend auto-reload. |
| `make dev-lite` | No tmux, for Windows or CI-like shells. |
| `make dev-reset` | Destroy tmux, containers, volumes, and dependencies. |
| `make prod` / `make prod-lite` | Run the production Docker compose stack. |
| `make env-secrets` | Fill required secrets in `.env` with generated values. |

Inspect running containers with `docker compose ps` and follow logs with `docker compose logs -f <service>`. Repair or regenerate `.env` only with `uv run python tmux_tools/launcher.py --env-only`.

## Checks CI runs

Python (`.github/workflows/test.yml` and `lint.yml`):

```bash
uv sync --dev
uv run ruff check .
uv run ruff format --check .
uv run coverage run -m pytest tests/ --durations=10
```

Run one test with `uv run pytest tests/rest/test_traces_router.py -v`. `pyproject.toml` sets `testpaths = ["tests"]` and `pythonpath = ["backend"]`, so run pytest from the repo root and import modules as `rest.*`, `db.*`, `worker.*`.

SQL gateway integration tests need a throwaway ClickHouse and run only with `-m integration` plus `SQL_GATEWAY_IT_CLICKHOUSE_*` variables (see `tests/AGENTS.md`).

Frontend (`build-test.yml`, `lint.yml`, `test.yml`):

```bash
(cd frontend && pnpm install --frozen-lockfile)
pnpm --dir frontend/packages/core db:generate
pnpm --dir frontend/packages/tools build
(cd frontend && pnpm run lint && pnpm run format:check)
```

Tests run per package with `test:coverage`: `ui`, `worker`, `packages/core`, `ee/agent`, `packages/slack`, `packages/github`, `packages/tools`, `mcp`. TypeScript validation is each package's `pnpm build`, in this order: core, github, tools, ee/agent, mcp, worker. The UI is typechecked by `next build`.

Docs regression tests (CI runs both):

```bash
node --test tests/docs-*.test.mjs
uv run pytest tests/docs/test_docs_parity.py -v
```

## Conventions

- Branch from `main`; do not work on `main`. The pre-commit hook has `no-commit-to-branch --branch main`.
- Install hooks once with `make install-hooks` (or any `make dev*` command). Hooks run file hygiene, `ruff --fix` + `ruff format`, and `lint-staged` (ESLint + Prettier) for `frontend/`.
- Use Conventional Commits for commits and PR titles: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `ci:`, `chore:`, with an optional scope such as `feat(frontend):`.
- Keep a PR to one logical change and link the issue. Add tests for behaviour changes.
- UI PRs must include before/after screenshots or a short recording (CONTRIBUTING.md); PRs without them are not approved.
- Python style is owned by `pyproject.toml` (line length 100, double quotes, isort first-party `db`/`rest`/`shared`/`worker`/`traceroot`). Frontend style is owned by `frontend/eslint.config.mjs` and `frontend/.prettierrc` (100 columns, double quotes).
- CI enforces diff coverage of at least 80% on changed lines for backend and frontend, so new behaviour needs tests.
- Let the hook run on every commit and fix what it reports rather than bypassing it with `--no-verify`.

## Gotchas

- Two databases, two migration tools. Postgres schema and migrations live in `frontend/packages/core/prisma/` and use Prisma. ClickHouse migrations live in `backend/db/clickhouse/migrations/` and use goose. Do not hand-edit migration history.
- Prisma Client is generated code. Run `pnpm --dir frontend/packages/core db:generate` after pulling schema changes and before frontend tests or builds.
- `@traceroot-ai/tools` is consumed through its compiled `dist/`, unlike `@traceroot/core` which resolves from source. Build `frontend/packages/tools` before running the agent, MCP, or dependent package tests.
- Generated artifacts are committed and drift-checked: `backend/rest/openapi/public.json`, `docs/api-reference/openapi.json`, `frontend/ui/src/features/dashboards/widget-registry.generated.json`, and `frontend/packages/tools/src/registry.generated.ts`. Regenerate with `uv run python scripts/sync_public_openapi.py` and `pnpm --dir frontend/packages/tools generate`.
- Every `docs/**/*.mdx` must appear in `docs/docs.json` navigation; the parity test fails otherwise. Docs are intentionally light-only (`appearance.strict`).
- Enterprise code sits in `ee/` and `frontend/ee/`; `ee/LICENSE` is the Enterprise Edition license, while the rest of the repo is Apache 2.0. Keep EE behaviour inside those trees.
- `.env` is local and generated. `make env-secrets` creates required secrets and never replaces `ENCRYPTION_KEY` after first use; rotate it only with `make rotate-encryption-key`. Never commit or print secret values.
- `frontend/ui/AGENTS.md` contains a Next.js-managed block that `next dev` re-adds. Keep it in commits rather than deleting it.
- `tests/e2e/` is skipped unless `TRACEROOT_E2E=1` and a migrated dev stack is running.
- The pre-commit frontend hook runs `pnpm install --frozen-lockfile` if `frontend/node_modules/.bin/lint-staged` is missing, so the first commit can take a while.
- `docs/skill.md` is the published end-user skill (served by the docs site); edit it only for product-facing changes.

## Nested guidance

- `backend/AGENTS.md`: API, worker, database, and backend test workflows.
- `frontend/AGENTS.md`: workspace packages, UI structure, frontend tests.
- `frontend/ui/DESIGN.md`: design tokens, primitives, and UI conventions.
- `frontend/ui/AGENTS.md`: Next.js version caveat (read before writing UI code).
- `tests/AGENTS.md`: test layout, fixtures, services, markers.
- `docs/AGENTS.md`: Mintlify structure and integration page template.
- `.claude/skills/run-checks/SKILL.md`: pick the right lint, typecheck, and tests for a change.
- `.claude/skills/add-rest-endpoint/SKILL.md`: add a REST endpoint, schema, service, OpenAPI.
- `.claude/skills/clickhouse-migration/SKILL.md`: add and apply a ClickHouse goose migration.
- `.claude/skills/write-integration-doc/SKILL.md`: add an integration page and navigation entry.
- `.claude/skills/frontend-component/SKILL.md`: build UI with existing primitives and tests.
