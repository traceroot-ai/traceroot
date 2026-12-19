"""Trace-related response schemas."""

from datetime import datetime

from pydantic import BaseModel

from rest.schemas.common import PaginationMeta


class SpanSkeletonResponse(BaseModel):
    """Span skeleton — tree-building / display fields only, no I/O blobs.

    Used by the trace-detail endpoint so the initial payload stays sub-MB
    regardless of trace size. Full I/O (input/output/metadata) is fetched
    per-span on demand via the dedicated ``/spans/{span_id}/io`` endpoint.

    Note: the token/cost breakdown maps (``usage_details``/``cost_details``)
    stay on the skeleton — they are small and drive the tree's token/cost
    chips. Only the large free-text I/O blobs are omitted.
    """

    span_id: str
    trace_id: str
    parent_span_id: str | None
    name: str
    span_kind: str
    span_start_time: datetime
    span_end_time: datetime | None
    status: str
    status_message: str | None
    # Exception class name stamped at ingest; "" on OK spans.
    error_type: str = ""
    model_name: str | None
    cost: float | None
    input_tokens: int | None
    output_tokens: int | None
    total_tokens: int | None
    usage_details: dict[str, int] = {}
    cost_details: dict[str, float] = {}
    git_source_file: str | None = None
    git_source_line: int | None = None
    git_source_function: str | None = None
    # Where the span's exception was raised; None unless ingest extracted it
    # from the exception event's stacktrace (issue #3909). Distinct from the
    # git_source_* call site recorded when the span was created.
    exception_source_file: str | None = None
    exception_source_line: int | None = None
    exception_source_function: str | None = None


class SpanResponse(SpanSkeletonResponse):
    """A span skeleton plus its per-span I/O blobs (``input``/``output``/``metadata``).

    The projection-capable superset returned by the trace get/export endpoints.
    The blobs default to ``None`` and are populated only when the caller requests
    the matching field group (``io``/``metadata``; see
    ``rest.projection``). The default ``skeleton`` projection leaves them ``None``
    and never runs the bulk span-I/O query, so there is no payload or query-cost
    regression for the dashboard. Keeping the fields present (as ``null``) rather
    than omitting them is additive: a few bytes per span, and it matches the
    fields the shipped CLI's generated types already declare.

    One internal-only exception: the dashboard's trace-detail read leaves a small
    SDK span-path subset in ``metadata`` on the skeleton, which it needs to
    rebuild the tree of an in-flight trace. The public routes drop it (see
    ``rest.projection.drop_span_tree_metadata``), so for API clients the contract
    above holds exactly: ``metadata`` is ``null`` unless requested.
    """

    input: str | None = None
    output: str | None = None
    metadata: str | None = None


class SpanIOResponse(BaseModel):
    """Full I/O payload for a single span, fetched on demand."""

    span_id: str
    trace_id: str
    input: str | None
    output: str | None
    metadata: str | None


class TraceListItem(BaseModel):
    """Trace summary for list view."""

    trace_id: str
    project_id: str
    name: str
    trace_start_time: datetime
    user_id: str | None
    session_id: str | None
    span_count: int
    duration_ms: float | None
    error_count: int
    input: str | None
    output: str | None
    total_input_tokens: int | None = 0
    total_output_tokens: int | None = 0
    total_cost: float | None = 0.0
    # Trace-level metadata, one entry per key — what the list's single Metadata cell
    # renders from, and its only source: ``TraceListItem`` carries no ``metadata`` string
    # sibling to fall back to, so dropping this field would empty that cell rather than
    # degrade it. Empty for traces that carry no metadata. Filters match any span, so a
    # row's cell can differ from what its filter matched — see the comment on the list
    # query in ``trace_reader.list_traces``.
    metadata_map: dict[str, str] = {}


class TraceListResponse(BaseModel):
    """Paginated list of traces."""

    data: list[TraceListItem]
    meta: PaginationMeta


class TraceDetailResponse(BaseModel):
    """Single trace with its spans.

    Spans use ``SpanResponse`` (the skeleton superset): per-span ``input``/
    ``output``/``metadata`` are present but default to ``None``. They are
    populated only when the caller requests the matching ``io``/``metadata``
    field group (see ``rest.projection``); the default ``skeleton`` projection
    leaves them ``None`` and never runs the bulk span-I/O query, preserving the
    #1040 lightweight behavior. The one exception is the dashboard's span-path
    metadata subset — see ``SpanResponse``; the public routes drop it.
    """

    trace_id: str
    project_id: str
    name: str
    trace_start_time: datetime
    user_id: str | None
    session_id: str | None
    git_ref: str | None
    git_repo: str | None
    input: str | None
    output: str | None
    metadata: str | None
    spans: list[SpanResponse]


class FilterField(BaseModel):
    """A single filterable column, serialized from the registry for the UI."""

    field: str
    label: str
    type: str
    level: str
    operators: list[str]
    value_source: str
    enum_values: list[str] = []
    # True for integer-typed numeric fields (tokens/latency/errors), so the UI can
    # restrict their inputs to whole numbers.
    integer: bool = False
    # True for the one parameterized field (metadata), whose predicate carries a key as
    # well as an operator and a value. The builder renders a key control only for these,
    # so the one-row filter shape holds for every other field.
    requires_key: bool = False


class FilterFieldsResponse(BaseModel):
    """The full set of filterable fields driving the filter dropdown."""

    fields: list[FilterField]


class FilterValueCount(BaseModel):
    """A distinct categorical value and how often it occurs."""

    value: str
    count: int


class FilterValuesResponse(BaseModel):
    """Distinct values for one categorical filter field, by frequency."""

    field: str
    values: list[FilterValueCount]


class MetadataKeysResponse(BaseModel):
    """Metadata keys observed in a window, by frequency — the discovery answer.

    Feeds one surface: the metadata filter's key combobox. The trace list's column picker
    is not a consumer — it offers fixed fields only, and metadata reaches the list as a
    single blob cell rather than a column per key. Rows reuse ``FilterValueCount``
    (``value``/``count``) because a key with an occurrence count is the same shape as a
    categorical value with one, and both are rendered by the same suggestion list.
    """

    keys: list[FilterValueCount]
