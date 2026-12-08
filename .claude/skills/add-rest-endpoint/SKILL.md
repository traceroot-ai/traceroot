---
name: add-rest-endpoint
description: Add a FastAPI endpoint to traceroot with a router, Pydantic schema, service logic, auth, rate limiting, OpenAPI refresh, and a test; use when adding or changing an HTTP route under backend/rest, especially a public /api/v1/public route consumed by the CLI or tools.
---

# Add a REST endpoint

## Steps

1. Choose the API surface. Session-authenticated product routes belong in `backend/rest/routers/<resource>.py`. API-key, CLI, and SDK routes belong in `backend/rest/routers/public/` and stay under `/api/v1/public/`. The public schema is built by `rest/openapi_public.py` and is the contract for `frontend/packages/tools`.

   Completion: the target router file and URL prefix are named.

2. Add request and response models in `backend/rest/schemas/`. Reuse `rest/schemas/common.py` for shared envelopes. Use Pydantic constraints for ids and page sizes.

   Completion: every non-primitive response and body has a named model, and the module imports cleanly.

3. Put data access and transformation in `backend/rest/services/`. Keep ClickHouse queries and S3 access there, not in the router. Reuse `trace_reader`, `trace_discovery`, `filters`, or `s3` services where they already cover the need.

   Completion: the router contains HTTP concerns only, and the service has a testable entry point.

4. Implement the handler. Use `rest/routers/deps.py` (`ProjectAccessInfo`, `get_project_access`, `RateLimitedProjectAccess`) rather than reimplementing auth. Add the same rate-limit decorator as neighbouring routes:

   ```python
   @router.get("", response_model=ThingResponse)
   @limiter.shared_limit(
       resolve_limit, scope=BUCKET_READ, key_func=key_read,
       exempt_when=is_request_rate_limit_exempt,
   )
   ```

   Completion: auth comes from an existing dependency, and the route has an explicit response model and rate-limit policy.

5. Register the router in `backend/rest/main.py` with `app.include_router(..., prefix="/api/v1")`, following the surrounding import and registration order. Routes under `/api/v1/public/` enter the public schema automatically; add contract annotations in `rest/openapi_public.py` only when needed.

   Completion: the route appears at the intended path when the app starts.

6. Rebuild the public contract if the route is public.

   ```bash
   uv run python scripts/sync_public_openapi.py
   uv run python scripts/sync_public_openapi.py --check
   ```

   This writes `backend/rest/openapi/public.json`, `docs/api-reference/openapi.json`, and the widget registry snapshot. Completion: the check exits 0 and both OpenAPI copies are committed with the code.

7. Add a test under `tests/rest/`. Use the FastAPI test client and `tests/rest/conftest.py` fixtures. Cover success, auth failure, and one validation failure.

   ```bash
   uv run pytest tests/rest/test_<resource>.py -v
   ```

   Completion: the new test file passes and exercises the new route.

8. Run lint and the relevant suite.

   ```bash
   uv run ruff check backend/rest tests/rest
   uv run ruff format --check backend/rest tests/rest
   ```

   Completion: both pass, and `uv run python scripts/sync_public_openapi.py --check` still passes.
