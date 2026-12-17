"""Routing for session IDs that may contain URL-encoded slashes."""

from urllib.parse import quote_from_bytes

from fastapi import Request
from fastapi.responses import RedirectResponse
from fastapi.routing import APIRoute


class SessionRoute(APIRoute):
    """Retain the router's trailing-slash redirect before read dependencies."""

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request: Request):
            session_id = request.path_params.get("session_id")
            if session_id is not None:
                raw_path = request.scope.get("raw_path")
                # A terminal %2F belongs to the ID, not the route delimiter.
                if raw_path is not None and raw_path.endswith(b"/"):
                    target_path = quote_from_bytes(raw_path[:-1], safe="/%:@!$&'()*+,;=")
                    return RedirectResponse(request.url.replace(path=target_path))
                if not session_id:
                    target_path = request.url.path.removesuffix("/")
                    return RedirectResponse(request.url.replace(path=target_path))
            return await handler(request)

        return handle
