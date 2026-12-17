"""Public SQL endpoints: run a query, or ask what can be queried.

``POST /api/v1/public/sql`` runs one read-only query against the caller's own
trace data. ``GET /api/v1/public/sql/schema`` returns the curated analytical
schema, which is the whole surface a caller may write SQL against.

The project is resolved from the credential and never read from the request. A
body cannot name a project, because the request model forbids unknown keys, and
a parameter cannot be called ``project_id`` or ``scope_*``, because both the
validator and the execution service refuse those names. Those are three
independent refusals of the same thing, which is deliberate: the tenant boundary
should not rest on any single one of them holding.
"""

import json
import logging
import re
from collections import Counter
from collections.abc import Awaitable, Callable, MutableMapping
from datetime import datetime
from typing import Any

import anyio
from fastapi import APIRouter, HTTPException, Request, Response, status

from rest.rate_limit import (
    BUCKET_SQL,
    is_request_rate_limit_exempt,
    key_sql,
    limiter,
    resolve_limit,
)
from rest.retention import _to_naive_utc, get_retention_cutoff
from rest.routers.public.deps import DualStampedAuth
from rest.schemas.eval import ErrorResponse
from rest.schemas.public import (
    SQL_PARAMETERS_MAX_CHARS,
    SQL_QUERY_MAX_CHARS,
    SqlColumn,
    SqlRequest,
    SqlResponse,
    SqlSchemaColumn,
    SqlSchemaResponse,
    SqlSchemaTable,
)
from rest.services.sql.errors import SqlExecutionError, SqlValidationError
from rest.services.sql.schema import PUBLIC_TABLES
from rest.services.sql.service import SqlQueryService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/public/sql", tags=["SQL"])

#: Returned when something fails in a way the caller had no part in. Deliberately
#: identical for every such case: an error surface that varies with the internal
#: failure is an oracle, and these responses are the one place a rewritten query
#: could otherwise become visible.
_GENERIC_FAILURE = "Query execution failed."

#: The largest request body this route reads. The field limits on the request
#: model are enforced by pydantic, which runs after the whole body has been read
#: and parsed, so they bound what reaches the service and not what reaches this
#: process. This bounds the body itself, and deliberately only that: the public
#: limits stay the character counts the schema advertises, and this is sized so
#: that every body which could carry a valid request is read.
#:
#: A character costs at most 12 bytes in a JSON string: an astral code point is
#: one character to the field limit but a surrogate pair, and each half may
#: arrive escaped as ``\uXXXX``. Sizing this in bytes as though a character were
#: one byte would 413 a query in any non-Latin script before pydantic could
#: measure it.
_JSON_BYTES_PER_CHAR = 12
SQL_REQUEST_MAX_BYTES = (
    SQL_QUERY_MAX_CHARS + SQL_PARAMETERS_MAX_CHARS
) * _JSON_BYTES_PER_CHAR + 16_384

_TOO_LARGE = "Request body too large."


class SqlBodyLimitMiddleware:
    """Refuse an oversized body on the SQL routes before anything parses it.

    Reads at most ``max_bytes + 1`` and answers 413 as soon as the body passes
    the cap, so the rest is never read into this process. Written as raw ASGI
    rather than a ``BaseHTTPMiddleware``, which would buffer the body itself.

    ``path`` is matched as the router matches a route, anchored with ``^`` and ``$``,
    so every path that reaches a route is capped, one ending in a newline included.
    """

    def __init__(
        self, app: Any, path: re.Pattern[str], max_bytes: int = SQL_REQUEST_MAX_BYTES
    ) -> None:
        self.app = app
        self.path = path
        self.max_bytes = max_bytes

    async def __call__(
        self,
        scope: MutableMapping[str, Any],
        receive: Callable[[], Awaitable[MutableMapping[str, Any]]],
        send: Callable[[MutableMapping[str, Any]], Awaitable[None]],
    ) -> None:
        if (
            scope["type"] != "http"
            or scope.get("method") != "POST"
            or self.path.match(scope.get("path", "")) is None
        ):
            await self.app(scope, receive, send)
            return

        body = bytearray()
        more_body = True
        while more_body:
            message = await receive()
            if message["type"] != "http.request":
                # A disconnect: hand it on and let the app unwind normally.
                await self.app(scope, _replay([message]), send)
                return
            body.extend(message.get("body", b""))
            if len(body) > self.max_bytes:
                await _reject(send)
                return
            more_body = bool(message.get("more_body", False))

        await self.app(scope, _replay([{"type": "http.request", "body": bytes(body)}]), send)


def _replay(
    messages: list[MutableMapping[str, Any]],
) -> Callable[[], Awaitable[MutableMapping[str, Any]]]:
    """Hand the already-read body to the app, then behave as a drained stream."""
    pending = list(messages)

    async def receive() -> MutableMapping[str, Any]:
        if pending:
            return pending.pop(0)
        return {"type": "http.disconnect"}

    return receive


async def _reject(send: Callable[[MutableMapping[str, Any]], Awaitable[None]]) -> None:
    payload = json.dumps({"detail": _TOO_LARGE}).encode()
    await send(
        {
            "type": "http.response.start",
            "status": status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(payload)).encode()),
            ],
        }
    )
    await send({"type": "http.response.body", "body": payload})


#: Returned when there is no free slot for another query right now.
_BUSY = "Too many queries are running. Retry shortly."

#: How many queries one process runs at once, and how many of those one project
#: may hold. Both are per process, so the fleet-wide figure scales with workers.
_MAX_CONCURRENT_QUERIES = 16
_MAX_CONCURRENT_QUERIES_PER_PROJECT = 4


class _QueryGate:
    """Admits a query only while this process and its project both have room.

    Queries run on their own worker threads rather than the pool every other
    synchronous handler and dependency shares. A query can hold its thread for
    the full execution cap, so a burst the rate limit allows would otherwise
    starve requests that have nothing to do with SQL. Excess is refused rather
    than queued, and the per-project share stops one tenant holding every slot.

    Claiming and releasing both happen on the event loop with no await between
    the check and the update, so the counts cannot race.
    """

    def __init__(self, total: int, per_project: int) -> None:
        self.total = total
        self.per_project = per_project
        self.in_flight: Counter[str] = Counter()
        self._limiter: anyio.CapacityLimiter | None = None

    @property
    def limiter(self) -> anyio.CapacityLimiter:
        """The thread limiter queries run under, created on first use.

        Sized to the gate, so it never makes a query wait. Its job is to keep these
        threads out of the shared pool's accounting. Built lazily from a request
        rather than at import, so constructing the gate never depends on whether
        the installed AnyIO can create a limiter outside a running event loop.
        """
        if self._limiter is None:
            self._limiter = anyio.CapacityLimiter(self.total)
        return self._limiter

    def try_claim(self, project_id: str) -> bool:
        if self.in_flight.total() >= self.total:
            return False
        if self.in_flight[project_id] >= self.per_project:
            return False
        self.in_flight[project_id] += 1
        return True

    def release(self, project_id: str) -> None:
        self.in_flight[project_id] -= 1
        if self.in_flight[project_id] <= 0:
            del self.in_flight[project_id]


_gate = _QueryGate(_MAX_CONCURRENT_QUERIES, _MAX_CONCURRENT_QUERIES_PER_PROJECT)


#: What ClickHouse's DateTime64(3) can hold. A start bound before it hides no row and
#: one after it hides every row, so holding the floor to this range changes no answer.
_FLOOR_MIN = datetime(1900, 1, 1)
_FLOOR_MAX = datetime(2299, 12, 31, 23, 59, 59, 999_000)


def _read_floor(billing_plan: str, start_after: datetime | None) -> datetime | None:
    """The later of the plan's retention cutoff and the caller's start bound, naive UTC."""
    try:
        bounds = [
            _to_naive_utc(bound)
            for bound in (get_retention_cutoff(billing_plan), start_after)
            if bound is not None
        ]
    except OverflowError as exc:
        raise SqlValidationError("start_after is outside the supported range.") from exc
    if not bounds:
        return None
    return min(max(*bounds, _FLOOR_MIN), _FLOOR_MAX)


async def _execute_sql_with_service(
    project_id: str,
    billing_plan: str,
    body: SqlRequest,
    *,
    include_evaluation_count: bool = False,
) -> tuple[SqlResponse, int | None]:
    """Execute one SQL query through the shared gate, optionally counting eval traces."""
    if not _gate.try_claim(project_id):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=_BUSY,
            headers={"Retry-After": "1"},
        )
    try:
        service = SqlQueryService()
        # Lists clamp start_after silently to the plan's retention cutoff. The SQL
        # route does the equivalent by flooring every view call's start bound at
        # the later of that cutoff and the caller's start_after, so a query
        # reaching before it simply sees no older rows.
        retention_floor = _read_floor(billing_plan, body.start_after)

        def _run() -> tuple[Any, int | None]:
            res = service.run(
                body.query,
                project_id,
                parameters=body.parameters,
                max_rows=body.max_rows,
                retention_floor=retention_floor,
            )
            eval_count: int | None = None
            if include_evaluation_count and retention_floor is not None:
                try:
                    eval_count = service.count_evaluation_traces(
                        project_id, retention_floor=retention_floor
                    )
                except Exception:
                    logger.warning(
                        "evaluation trace count failed; returning SQL result without count",
                        exc_info=True,
                    )
            return res, eval_count

        # Offloaded to a worker thread. The ClickHouse driver is synchronous, and a
        # blocking call made directly inside an async handler runs on the event loop
        # itself: one query held for the full execution cap would stall every other
        # request this worker is serving, including requests that have nothing to do
        # with SQL. The thread comes from the gate's own lane rather than the pool
        # shared with other handlers, for the reason given on _QueryGate.
        result, eval_count = await anyio.to_thread.run_sync(_run, limiter=_gate.limiter)
    except SqlValidationError as exc:
        # Validation messages are written to be safe to return: they never echo
        # the SQL, the project, or an internal view name.
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except SqlExecutionError as exc:
        if exc.is_client_error:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=_GENERIC_FAILURE
        ) from exc
    except Exception as exc:
        # Nothing else should reach here. If it does, the caller learns nothing
        # from it, and the detail goes to the log instead.
        logger.exception("unexpected failure running sql")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=_GENERIC_FAILURE
        ) from exc
    finally:
        _gate.release(project_id)

    return (
        SqlResponse(
            columns=[SqlColumn(name=c.name, type=c.type) for c in result.columns],
            rows=result.rows,
            row_count=result.row_count,
            truncated=result.truncated,
            elapsed_ms=result.elapsed_ms,
        ),
        eval_count,
    )


async def execute_sql(project_id: str, billing_plan: str, body: SqlRequest) -> SqlResponse:
    """Run one query for a project through the shared gate; the public and internal routes' body.

    Raises:
        HTTPException: 400 when the query breaks the read-only contract or asks
            for more than the server allows, 429 when no query slot is free,
            500 when execution fails for a reason the caller cannot act on.
    """
    response, _ = await _execute_sql_with_service(project_id, billing_plan, body)
    return response


def sql_schema() -> SqlSchemaResponse:
    """The curated tables and columns a query may reference."""
    return SqlSchemaResponse(
        tables=[
            SqlSchemaTable(
                name=table.name,
                columns=[SqlSchemaColumn(name=c.name, type=c.type) for c in table.columns],
            )
            for table in PUBLIC_TABLES.values()
        ]
    )


#: Errors both operations share. Declared so the published contract matches what
#: the routes actually return: the CLI generates its client from this spec, so an
#: undocumented status is an error shape a generated client has no type for. The
#: auth dependency supplies 400 (a user credential with no project), 401 and 403,
#: and the shared post-processing in openapi_public adds its 503.
_SHARED_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    401: {"model": ErrorResponse, "description": "Authentication failed"},
    403: {"model": ErrorResponse, "description": "The credential cannot access this project"},
    # FastAPI documents 422 as a list of error objects, but `main.py` rewrites it
    # into the same {"detail": "<string>"} envelope for every public route.
    422: {"model": ErrorResponse, "description": "Validation error"},
}

_SQL_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    **_SHARED_ERROR_RESPONSES,
    400: {
        "model": ErrorResponse,
        "description": "The query breaks the read-only contract, asked for more than the "
        "server allows, or the credential names no project",
    },
    413: {"model": ErrorResponse, "description": "Request body too large"},
    429: {
        "model": ErrorResponse,
        "description": "Rate limit exceeded, or too many queries are already running",
    },
    500: {"model": ErrorResponse, "description": "Query execution failed"},
}

_SCHEMA_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    **_SHARED_ERROR_RESPONSES,
    400: {"model": ErrorResponse, "description": "The credential names no project"},
    429: {"model": ErrorResponse, "description": "Rate limit exceeded"},
}


@router.post("", response_model=SqlResponse, operation_id="run_sql", responses=_SQL_ERROR_RESPONSES)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_SQL, key_func=key_sql, exempt_when=is_request_rate_limit_exempt
)
async def run_sql(
    request: Request,
    response: Response,
    auth: DualStampedAuth,
    body: SqlRequest,
) -> SqlResponse:
    """Run one read-only SQL query scoped to the caller's project.

    Args:
        auth (DualStampedAuth): Resolved credential context. Its ``project_id``
            is the only project this query can ever see.
        body (SqlRequest): The query, optional parameter values, an optional
            row cap that the service clamps down to the server ceiling, and an
            optional start bound.

    Returns:
        SqlResponse: Columns, rows, and whether more rows matched than were
            returned.

    Raises:
        HTTPException: 400 when the query breaks the read-only contract or asks
            for more than the server allows, 429 when no query slot is free,
            500 when execution fails for a reason the caller cannot act on.
    """
    return await execute_sql(auth.project_id, auth.billing_plan, body)


@router.get(
    "/schema",
    response_model=SqlSchemaResponse,
    operation_id="get_sql_schema",
    responses=_SCHEMA_ERROR_RESPONSES,
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_SQL, key_func=key_sql, exempt_when=is_request_rate_limit_exempt
)
async def get_sql_schema(
    request: Request,
    response: Response,
    auth: DualStampedAuth,
) -> SqlSchemaResponse:
    """Return the curated tables and columns available to public SQL.

    Read from the same contract the validator and the rewriter derive from, so
    what this advertises and what a query may reference cannot drift apart.
    """
    return sql_schema()
