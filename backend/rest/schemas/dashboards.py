"""Request/response models for the widget query engine.

Validation split: shape and closed enums (DisplayType, AggName, filter op
Literals) are enforced here by Pydantic. The ``field``, ``measure``, and
``breakdown`` names are deliberately plain strings — they are validated by
the SQL compiler against ``rest.services.widget_registry.REGISTRY``, which
is the single source of truth for which views and fields exist.
"""

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    WithJsonSchema,
    field_validator,
    model_validator,
)

DisplayType = Literal["line", "area", "bar", "pie", "number", "table", "histogram"]
AggName = Literal["count", "sum", "avg", "min", "max", "p50", "p75", "p90", "p95", "p99", "uniq"]

# Most values one `in` filter may list; the whole list binds as one query parameter.
MAX_IN_VALUES = 100


class _StrictModel(BaseModel):
    """Base for request-side models: reject unknown fields."""

    model_config = ConfigDict(extra="forbid")


class WidgetFilter(_StrictModel):
    """A single filter predicate applied to a widget query."""

    field: str
    # `in` takes a list of strings; every other op takes one value.
    op: Literal["=", "contains", "in", ">", ">=", "<", "<="]
    # min_length mirrors the frontend schema: an empty value means the filter
    # was never completed and would silently match only empty-valued rows.
    # allow_inf_nan=False: json.loads accepts bare NaN/Infinity tokens, but a
    # stored non-finite float can never be re-encoded by a strict JSON encoder
    # (the write proxy's httpx client included) — reject it at validation.
    # The union keeps a top-level JSON-Schema type array: this model feeds
    # generated tool schemas (via the public widget-create body), and some
    # model providers reject properties without a `type`. The empty-string
    # guard lives in a per-branch anyOf rather than beside the type array —
    # a bare minLength next to ["string", "number"] is applied to numbers by
    # the agent's argument validator, which then rejects every numeric filter
    # with no usable error.
    value: Annotated[
        Annotated[str, StringConstraints(min_length=1)]
        | Annotated[float, Field(allow_inf_nan=False)]
        | Annotated[
            list[Annotated[str, StringConstraints(min_length=1)]],
            Field(min_length=1, max_length=MAX_IN_VALUES),
        ],
        WithJsonSchema(
            {
                "type": ["string", "number", "array"],
                "anyOf": [
                    {"type": "string", "minLength": 1},
                    {"type": "number"},
                    {
                        "type": "array",
                        "items": {"type": "string", "minLength": 1},
                        "minItems": 1,
                        "maxItems": MAX_IN_VALUES,
                    },
                ],
            }
        ),
    ]
    # The map key for a keyed field. Unconstrained here: whether a key is required,
    # forbidden or over-length depends on the field, so the compiler raises those.
    # Typed as an array for the same reason as value: an anyOf-only property
    # is rejected by some model providers' tool schemas.
    key: Annotated[str | None, WithJsonSchema({"type": "string"})] = None

    @field_validator("value", mode="before")
    @classmethod
    def _reject_boolean_value(cls, value: Any) -> Any:
        """Reject JSON booleans before Pydantic's float arm coerces them to 1.0/0.0."""
        if isinstance(value, bool):
            raise ValueError("Filter value cannot be a boolean")
        return value

    @model_validator(mode="after")
    def _value_matches_op(self) -> "WidgetFilter":
        """A list value belongs to `in` and only to `in`."""
        if self.op == "in" and not isinstance(self.value, list):
            raise ValueError("Op 'in' takes a list of values")
        if self.op != "in" and isinstance(self.value, list):
            raise ValueError(f"Op '{self.op}' takes a single value, not a list")
        return self


class WidgetMetric(_StrictModel):
    """The measure and aggregation function that define the widget's y-axis."""

    measure: str
    agg: AggName


class WidgetDisplay(_StrictModel):
    """Controls how the query result is rendered on the dashboard."""

    type: DisplayType


class WidgetSpec(_StrictModel):
    """Full declarative specification of a single dashboard widget.

    Mirrors the canonical zod ``WidgetSpecSchema``
    (frontend/ui/src/features/dashboards/types.ts); the frontend
    widget-spec-parity test guards the two against structural drift.
    """

    view: Literal["spans", "traces"]
    filters: list[WidgetFilter] = Field(default_factory=list)
    metric: WidgetMetric
    breakdown: str | None = None
    display: WidgetDisplay


# The preset ids a window may be described with; the durations live in
# rest.services.date_presets (a test keeps this Literal equal to that table).
RangeId = Literal["30m", "1h", "3h", "6h", "1d", "7d", "14d", "30d", "60d", "90d"]


class WidgetQueryRequest(_StrictModel):
    """Envelope that pairs a WidgetSpec with the time window to answer it for.

    The window is either a ``range`` preset (the site picker's ids — how the
    agent and the CLI describe one) or explicit ``start_time``/``end_time``
    (how the dashboard page and the card previews do). Neither means the
    site's default window; both, or one bound alone, is rejected. The rules
    live in ``rest.services.date_presets.resolve_window`` so every query
    surface applies the same ones.
    """

    spec: WidgetSpec
    range: RangeId | None = Field(
        default=None,
        description=(
            "A preset window ending now, by the site picker's id. Give this or "
            "explicit start_time/end_time; neither means the site's 24-hour default."
        ),
    )
    start_time: datetime | None = None
    end_time: datetime | None = None
    # Time-series bucket width, when the caller needs one specific grain rather than
    # the range-derived one. Rejected (422) on displays that carry no time axis.
    # 86_400 (one day) is the coarsest grain the range-derived path ever picks,
    # so an explicit bucket may refine the automatic grain but never exceed it.
    bucket_seconds: int | None = Field(default=None, ge=1, le=86_400)
    # Which span time buckets the window. Default is the dashboard's start-time
    # semantics. Alerts and their previews ask for "span_end": a completed span
    # belongs to the window in which it ENDED, with a bounded start-time
    # lookback applied only to bound the ClickHouse scan.
    time_basis: Literal["span_start", "span_end"] = Field(
        default="span_start",
        description=(
            "span_start (default) buckets spans by their start time, as dashboards do. "
            "span_end buckets by end time with a bounded start-time scan lookback, "
            "matching alert evaluation and its live preview. On the traces view only "
            "uniq(user_id) and uniq(session_id) are supported with span_end: other "
            "trace measures describe only spans ending in the window, not the whole "
            "trace, and are refused. Filters are also refused with span_end on the "
            "traces view, so that a filter cannot match only the spans that ended "
            "in the window. Spans-view measures support span_end with filters."
        ),
    )


class QueryWindow(BaseModel):
    """The window a query was actually answered for.

    ``range`` is the preset id the caller gave (or the default's, when they
    gave nothing) and None for explicit bounds. ``clamped`` is True when the
    plan's retention pulled ``start_time`` forward — the honest reason a
    caller's window and the answered one differ.
    """

    start_time: datetime
    end_time: datetime
    range: RangeId | None
    clamped: bool


class WidgetQueryResponse(BaseModel):
    """Query result returned to the frontend; meta carries display hints (e.g. granularity for time-series displays)."""

    columns: list[str]
    rows: list[list[Any]]
    meta: dict[str, Any] = Field(default_factory=dict)
    window: QueryWindow
