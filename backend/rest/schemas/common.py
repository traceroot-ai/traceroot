"""Shared API schema types."""

from typing import Annotated

from pydantic import BaseModel, Field

# JSON booleans are not numbers. Non-finite values cannot round-trip through JSON.
FilterNumber = Annotated[float, Field(strict=True, allow_inf_nan=False)]


class HealthResponse(BaseModel):
    """Health check response."""

    status: str


class PaginationMeta(BaseModel):
    """Pagination metadata for list responses."""

    page: int
    limit: int
    total: int
