"""Route inspection helpers for REST contract tests."""

from collections.abc import Iterator

from fastapi import FastAPI
from fastapi.routing import APIRoute, RouteContext, iter_route_contexts


def api_routes(app: FastAPI, prefix: str = "") -> Iterator[RouteContext]:
    """Yield API routes with their mounted prefixes and inherited dependencies."""
    for context in iter_route_contexts(app.routes):
        if isinstance(context.original_route, APIRoute):
            assert context.path is not None
            if context.path.startswith(prefix):
                yield context
