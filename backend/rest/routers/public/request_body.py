"""Read a public API request body under a byte cap."""

from collections.abc import Callable, Coroutine
from typing import Any

from fastapi import HTTPException, Request, Response, status
from fastapi.routing import APIRoute
from starlette.requests import ClientDisconnect

#: The largest JSON body a route that declares a body model reads, unless its
#: route class says otherwise. The models' own limits are enforced by pydantic,
#: which runs only after the whole body has been read and parsed, and before
#: any dependency, auth included. So these limits bound what reaches a handler,
#: not what reaches this process. This bounds the body itself.
#:
#: The fields these routes do bound fit far inside it: a JSON payload field is
#: at most 32 KiB, a signal note 4000 characters. Many have no bound of their
#: own: detector prompts, names, descriptions and ids, and a widget query's
#: filters and the strings in an ``in`` filter. For those this is a new upper
#: limit, chosen well above what the routes' own clients (the CLI, the
#: dashboard, the agent's tools) were found to send.
MAX_JSON_BODY_BYTES = 1024 * 1024


async def read_capped_body(
    request: Request, max_bytes: int, too_large: Callable[[], HTTPException]
) -> bytes:
    """Buffer the request body, refusing anything over ``max_bytes``.

    A declared ``Content-Length`` over the cap is refused before any of the body
    is read. The running count is what enforces the cap, since a chunked body has
    no length and a declared one can be wrong.

    Args:
        request (Request): The request.
        max_bytes (int): The most body bytes accepted, as sent on the wire.
        too_large (Callable[[], HTTPException]): Builds the error for a body over
            the cap, so each route keeps its own 413 detail.

    Returns:
        bytes: The body as sent.

    Raises:
        HTTPException: The one ``too_large`` builds, if the body exceeds ``max_bytes``;
            400 if the client disconnects before the body is complete.
    """
    declared = request.headers.get("content-length")
    # isdigit() alone also accepts digits int() refuses, such as superscripts.
    if (
        declared is not None
        and declared.isascii()
        and declared.isdigit()
        and int(declared) > max_bytes
    ):
        raise too_large()
    chunks: list[bytes] = []
    total = 0
    try:
        async for chunk in request.stream():
            total += len(chunk)
            if total > max_bytes:
                raise too_large()
            chunks.append(chunk)
    except ClientDisconnect as e:
        # Nobody is left to read the answer. Refuse it the way FastAPI's own body
        # read does, rather than letting it surface as a server error.
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="There was an error parsing the body"
        ) from e
    return b"".join(chunks)


def _body_too_large() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_413_CONTENT_TOO_LARGE, detail="Request body too large"
    )


class CappedBodyRoute(APIRoute):
    """A route that reads a declared body under ``max_body_bytes`` before FastAPI parses it.

    FastAPI reads and parses a route's body model before it resolves the route's
    dependencies, so without this an unauthenticated caller decides how much the
    process reads and parses. Routes without a body model are left as they are.
    Set it as a router's ``route_class``; subclass it to change the cap.
    """

    max_body_bytes: int = MAX_JSON_BODY_BYTES

    def __init__(self, path: str, endpoint: Callable[..., Any], **kwargs: Any) -> None:
        super().__init__(path, endpoint, **kwargs)
        if self.body_field is not None:
            # Every route the cap applies to can answer 413, so each one says so,
            # in the same error envelope the public schema's other errors use.
            self.responses.setdefault(
                status.HTTP_413_CONTENT_TOO_LARGE,
                {
                    "description": "Request body too large",
                    "content": {
                        "application/json": {
                            "schema": {"$ref": "#/components/schemas/ErrorResponse"}
                        }
                    },
                },
            )

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()
        if self.body_field is None:
            return handler
        max_bytes = self.max_body_bytes

        async def capped_handler(request: Request) -> Response:
            # Starlette keeps the body it read on the request, so FastAPI's own
            # read, and any later one in the handler, gets these same bytes.
            request._body = await read_capped_body(request, max_bytes, _body_too_large)
            return await handler(request)

        return capped_handler
