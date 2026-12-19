"""Common API schemas."""

from typing import Annotated, Any

from pydantic import BaseModel, BeforeValidator, Field


def _reject_boolean(value: Any) -> Any:
    """Keep JSON booleans from being coerced into numbers."""
    if isinstance(value, bool):
        raise ValueError("boolean values are not accepted for numeric fields")
    return value


RejectBooleanFloat = Annotated[
    float,
    Field(allow_inf_nan=False),
    BeforeValidator(_reject_boolean),
]


class HealthResponse(BaseModel):
    """Health check response."""

    status: str


class PaginationMeta(BaseModel):
    """Pagination metadata for list responses."""

    page: int
    limit: int
    total: int
