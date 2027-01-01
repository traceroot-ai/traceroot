"""FastAPI REST API server for traceroot.

This server handles:
- OTEL trace ingestion (public API with API key auth)
- Trace reading from ClickHouse
"""

import math
import os
import re
from typing import Any

from dotenv import load_dotenv

# Load environment variables from .env file
load_dotenv()

import uvicorn
from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from slowapi.errors import RateLimitExceeded
from starlette.responses import Response

from rest.openapi_public import PUBLIC_PREFIX
from rest.rate_limit import limiter, rate_limit_exceeded_handler
from rest.routers.dashboards import router as dashboards_router
from rest.routers.detectors import router as detectors_router
from rest.routers.internal import router as internal_router
from rest.routers.live import router as live_router
from rest.routers.project_alerts import router as project_alerts_router
from rest.routers.project_dashboards import router as project_dashboards_router
from rest.routers.project_evaluations import router as project_evaluations_router
from rest.routers.project_sql import router as project_sql_router
from rest.routers.project_widgets import router as project_widgets_router
from rest.routers.public.account_read import router as public_account_read_router
from rest.routers.public.account_write import router as public_account_write_router
from rest.routers.public.alerts_read import router as public_alerts_read_router
from rest.routers.public.alerts_write import router as public_alerts_write_router
from rest.routers.public.api_keys import router as public_api_keys_router
from rest.routers.public.dashboards_read import router as public_dashboards_read_router
from rest.routers.public.detectors_read import router as public_detectors_read_router
from rest.routers.public.eval import router as public_eval_router
from rest.routers.public.labels import router as public_labels_router
from rest.routers.public.labels_read import router as public_labels_read_router
from rest.routers.public.loops_read import router as public_loops_read_router
from rest.routers.public.loops_write import router as public_loops_write_router
from rest.routers.public.project_write import router as public_project_write_router
from rest.routers.public.projects import router as public_projects_router
from rest.routers.public.sessions_read import router as public_sessions_read_router
from rest.routers.public.signals_read import router as public_signals_read_router
from rest.routers.public.signals_write import router as public_signals_write_router
from rest.routers.public.sql import SqlBodyLimitMiddleware
from rest.routers.public.sql import router as public_sql_router
from rest.routers.public.trace_deletions import router as public_trace_deletions_router
from rest.routers.public.traces import router as public_traces_router
from rest.routers.public.traces_read import router as public_traces_read_router
from rest.routers.public.whoami import router as public_whoami_router
from rest.routers.public.widgets_query import router as public_widgets_query_router
from rest.routers.public.widgets_read import router as public_widgets_read_router
from rest.routers.sessions import router as sessions_router
from rest.routers.traces import router as traces_router
from rest.routers.users import router as users_router
from rest.schemas.common import HealthResponse
from rest.security_headers import SecurityHeadersMiddleware
from shared.config import settings

app = FastAPI(
    title="traceroot API",
    description="traceroot: the open-source platform that continuously improves your ai agents.",
    version="0.1.0",
)

# Compress responses (e.g. large trace payloads). Added before CORS so that
# CORS wraps it and its headers apply to every response, including gzipped
# ones.
app.add_middleware(GZipMiddleware, minimum_size=1024)
# The public SQL route and its internal mirror read a caller-authored query, and its
# field limits only apply once the body has been read and parsed. This bounds the body itself.
app.add_middleware(
    SqlBodyLimitMiddleware,
    path=re.compile(rf"^(?:{PUBLIC_PREFIX}sql|/api/v1/internal/projects/[^/]+/sql)$"),
)

# Rate limiting. Enforcement + X-RateLimit-* headers are handled by the
# per-route @limiter decorators (see rest.rate_limit); SlowAPIMiddleware is
# intentionally omitted because it exempts decorated routes anyway. The limiter
# is attached to app.state so the 429 handler can read window stats for headers.
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, rate_limit_exceeded_handler)


_VALIDATOR_LABEL = re.compile(r"function-(?:before|after|wrap|plain)\[.*\]")


def _field_path(loc: tuple[Any, ...], body: Any) -> str:
    """Join an error location into the path the caller sent.

    A union adds the label of the branch that failed to the location, and for a
    field with a validator that label is its schema, e.g.
    `function-before[_json_bool(), bool]`. That is a pydantic internal rather than
    a path the caller can act on, so it is left out, unless the body really has a
    key by that name at that point.
    """
    parts: list[str] = []
    node = body
    for part in loc:
        is_key = isinstance(node, dict) and part in node
        if not is_key and isinstance(part, str) and _VALIDATOR_LABEL.fullmatch(part):
            continue  # a label wraps the same value, so stay on this node
        parts.append(str(part))
        in_list = isinstance(node, list) and isinstance(part, int) and 0 <= part < len(node)
        node = node[part] if is_key or in_list else None
    return ".".join(parts)


def _validation_message(exc: RequestValidationError) -> str:
    """Collapse a pydantic error list into one human-readable sentence."""
    errors = exc.errors()
    if not errors:
        return "Invalid request"
    first = errors[0]
    # loc[0] is the source ("body"/"query"/"path"); the rest is the field path.
    loc = tuple(first.get("loc") or ())
    location = _field_path(loc[1:], exc.body if loc[:1] == ("body",) else None)
    message = str(first.get("msg") or "Invalid request")
    detail = f"{location}: {message}" if location else message
    remaining = len(errors) - 1
    return f"{detail} (and {remaining} more error(s))" if remaining else detail


def _json_safe(value: Any) -> Any:
    """Replace non-finite floats with their string form so an error body can be encoded.

    ``json.loads`` accepts bare ``NaN``/``Infinity`` tokens, and ``1e999`` overflows
    to ``inf``. A 422 echoes the rejected input back, and ``JSONResponse`` refuses
    non-finite floats, so such a body used to turn the 422 into a 500.
    """
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_json_safe(item) for item in value]
    return value


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError) -> Response:
    """Give the public API a single error envelope for request-validation failures.

    Every documented `/api/v1/public/*` error body is `{"detail": "<string>"}`, but
    FastAPI's default 422 puts a *list of error objects* under `detail` — so an SDK
    that formats `resp.json()["detail"]` as a message renders a repr'd list. Public
    routes therefore get the same string envelope their upstream/handler errors use.
    Non-public (dashboard/internal) routes keep FastAPI's default body, which the
    Next.js app already parses, with non-finite input values rendered as strings.
    """
    if not request.url.path.startswith(PUBLIC_PREFIX):
        return JSONResponse(
            status_code=422,
            content={"detail": _json_safe(jsonable_encoder(exc.errors()))},
        )
    return JSONResponse(status_code=422, content={"detail": _validation_message(exc)})


# CORS configuration
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
# Added last so it wraps everything, including the responses CORS and the SQL
# body limit answer on their own.
app.add_middleware(SecurityHeadersMiddleware)

# Trace reading from ClickHouse (user auth via headers from Next.js)
app.include_router(traces_router, prefix="/api/v1")
app.include_router(users_router, prefix="/api/v1")
app.include_router(sessions_router, prefix="/api/v1")
app.include_router(dashboards_router, prefix="/api/v1")
app.include_router(detectors_router, prefix="/api/v1")

# Live trace streaming (SSE, user auth)
app.include_router(live_router, prefix="/api/v1")

# Public API for SDK ingestion (API key auth)
app.include_router(public_traces_router, prefix="/api/v1")
app.include_router(public_labels_router, prefix="/api/v1")
app.include_router(public_labels_read_router, prefix="/api/v1")

# Public read API for API-key clients (e.g. the CLI)
app.include_router(public_whoami_router, prefix="/api/v1")
app.include_router(public_api_keys_router, prefix="/api/v1")
app.include_router(public_traces_read_router, prefix="/api/v1")
app.include_router(public_trace_deletions_router, prefix="/api/v1")
app.include_router(public_sessions_read_router, prefix="/api/v1")
app.include_router(public_sql_router, prefix="/api/v1")
app.include_router(public_detectors_read_router, prefix="/api/v1")
app.include_router(public_dashboards_read_router, prefix="/api/v1")
app.include_router(public_widgets_query_router, prefix="/api/v1")
app.include_router(public_widgets_read_router, prefix="/api/v1")
app.include_router(public_alerts_read_router, prefix="/api/v1")
app.include_router(public_signals_read_router, prefix="/api/v1")
app.include_router(public_loops_read_router, prefix="/api/v1")

# Public offline-eval API (dataset authoring + run reporting). Thin authenticated
# proxy to the Next.js control-plane routes so the SDK stays single-host.
app.include_router(public_eval_router, prefix="/api/v1")

# Account-scope discovery API for user credentials (the CLI login flow)
app.include_router(public_account_read_router, prefix="/api/v1")

# Public write API for user credentials: thin proxies to the Next.js internal
# write routes (workspace/project account-scope, detector/dashboard/widget/
# alert/signal/loop project-scope in the body)
app.include_router(public_account_write_router, prefix="/api/v1")
app.include_router(public_project_write_router, prefix="/api/v1")
app.include_router(public_alerts_write_router, prefix="/api/v1")
app.include_router(public_signals_write_router, prefix="/api/v1")
app.include_router(public_loops_write_router, prefix="/api/v1")
# The setup wizard's first-key write: the one project write that has to run on a
# user credential, because no project key exists yet to authenticate with.
app.include_router(public_projects_router, prefix="/api/v1")

# Internal API for worker/service communication (protected by secret).
# project_dashboards, project_widgets, project_alerts, project_evaluations and project_sql
# are the agent's read mirrors — they live on the /api/v1/internal prefix the ingress
# fixed-404s, never the ALB-routed /api/v1/projects surface.
app.include_router(internal_router, prefix="/api/v1")
app.include_router(project_dashboards_router, prefix="/api/v1")
app.include_router(project_widgets_router, prefix="/api/v1")
app.include_router(project_sql_router, prefix="/api/v1")
app.include_router(project_alerts_router, prefix="/api/v1")
app.include_router(project_evaluations_router, prefix="/api/v1")


@app.get("/health", response_model=HealthResponse)
async def health_check() -> HealthResponse:
    """Health check endpoint."""
    return HealthResponse(status="ok")


if __name__ == "__main__":
    host = os.getenv("HOST", "0.0.0.0")
    port = int(os.getenv("PORT", "8000"))
    uvicorn.run(
        "rest.main:app",
        host=host,
        port=port,
    )
