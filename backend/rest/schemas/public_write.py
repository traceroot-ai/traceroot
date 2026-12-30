"""Request/response schemas for the public write API (create, update, delete).

Validation here is deliberately shape-level only (types + required-ness): the
deep field validation — exact messages, ranges, enum registries — lives in the
Next.js write services, whose own error strings pass through the proxy routes
unchanged. Duplicating those rules here would let the two surfaces drift and
mask the service's canonical messages.

The one exception is the widget ``spec``: it is a structured contract in its
own right (two dialects keyed by the widget ``type``), typed here so the
OpenAPI document — and every tool schema generated from it — shows the real
shape instead of a bare object.

Every create response carries a ``created`` flag: ``True`` for a fresh row,
``False`` when an idempotent re-create returned the existing one.

Updates are PATCH (partial) semantics: every field of an ``Update*Request`` is
optional, an absent field leaves the stored value untouched, and an explicit
``null`` clears the field where it is nullable (typed ``T | None``) and is a
422 where it is not. The :data:`MISSING` sentinel is the default that keeps
the two cases apart — it is excluded from the JSON schema and from
``model_dump(exclude_unset=True)``, so a handler forwards exactly what the
caller sent. Unknown keys are refused (``extra="forbid"``) so an immutable
field such as a detector's template or a widget's type is a 422, never a
silent drop. Full replacement (PUT: send the whole resource and the server
stores exactly that) is a deliberate future extension that slots in beside
these models as ``Replace*Request`` bodies validated like the creates.
"""

import json
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, WithJsonSchema, model_validator
from pydantic.experimental.missing_sentinel import MISSING
from pydantic.json_schema import SkipJsonSchema
from pydantic_core import PydanticCustomError

from rest.schemas.dashboards import WidgetSpec
from rest.schemas.eval import (
    EVAL_METADATA_MAX,
    EVAL_PAYLOAD_TEXT_MAX,
    JsonBool,
    JsonInt,
)
from rest.schemas.public import (
    AlertChannels,
    AlertDetail,
    AlertFilterItem,
    LoopDetail,
    LoopRun,
    LoopSchedule,
)
from rest.services.filters.translate import MAX_FILTERS, MAX_KEY_LENGTH, MAX_VALUE_LENGTH

# Per-field byte ceiling for JSON payloads persisted verbatim into Postgres
# JSONB (measured on the serialized form). The write rate bucket only limits
# request COUNT, so without a size bound one caller could write unbounded
# JSONB volume within their request budget. 32 KiB is orders of magnitude
# above any legitimate widget spec, display config, or detector schema.
MAX_JSON_PAYLOAD_BYTES = 32 * 1024

# Who pays for a model call: the platform or the caller's own key.
ModelSource = Literal["system", "byok"]


def _require_encodable_json(value: Any) -> Any:
    """Reject payloads no strict JSON encoder can serialize, and bound size.

    ``json.loads`` accepts bare ``NaN``/``Infinity`` tokens, but the proxy's
    httpx client re-encodes bodies with ``allow_nan=False`` — a non-finite
    float that got past validation would raise there and surface as a 500.
    Catch it here so the caller gets a 422 naming the field instead. The
    same serialization pass measures the payload against
    :data:`MAX_JSON_PAYLOAD_BYTES`.

    Args:
        value (Any): The parsed JSON payload (dict or list) to check.

    Returns:
        Any: ``value`` unchanged when it is strictly JSON-encodable and
            within the size bound.

    Raises:
        ValueError: When the payload contains NaN or Infinity, or serializes
            past the per-field byte cap.
    """
    if len(_strict_json(value).encode("utf-8")) > MAX_JSON_PAYLOAD_BYTES:
        raise ValueError(f"must serialize to at most {MAX_JSON_PAYLOAD_BYTES} bytes of JSON")
    return value


def _strict_json(value: Any) -> str:
    """Encode ``value`` the way the proxy's httpx client will, refusing NaN and Infinity.

    Args:
        value (Any): The parsed JSON payload to encode.

    Returns:
        str: The strict JSON encoding of ``value``.

    Raises:
        ValueError: When the payload contains NaN or Infinity.
    """
    try:
        return json.dumps(value, allow_nan=False)
    except ValueError as e:
        raise ValueError("must not contain NaN or Infinity") from e


def _require_finite_json(value: Any) -> Any:
    """Reject a payload the proxy's strict JSON encoder would refuse, with no size bound.

    For a field bounded by another contract's cap rather than
    :data:`MAX_JSON_PAYLOAD_BYTES`; the field adds that bound itself.

    Args:
        value (Any): The parsed JSON payload to check.

    Returns:
        Any: ``value`` unchanged when it is strictly JSON-encodable.

    Raises:
        PydanticCustomError: When the payload contains NaN or Infinity, with the
            plain message (no "Value error, " prefix).
    """
    try:
        _strict_json(value)
    except ValueError as e:
        raise PydanticCustomError("value_error", str(e)) from None
    return value


# JSON payload fields forwarded verbatim to the write service. Shape-level
# only, per the module docstring — but they must survive strict re-encoding.
JsonPayloadDict = Annotated[dict, AfterValidator(_require_encodable_json)]
JsonPayloadList = Annotated[list, AfterValidator(_require_encodable_json)]


def _require_bounded_spec(spec: BaseModel) -> BaseModel:
    """Hold a deep-validated spec to the same per-field byte cap as the loose JSON fields.

    Typing the spec bounds its shape, not its size: a filter value is an
    unbounded string, and the spec is persisted verbatim as JSONB.

    Args:
        spec (BaseModel): The validated spec model.

    Returns:
        BaseModel: ``spec`` unchanged when its JSON form is within the cap.

    Raises:
        ValueError: When the spec serializes past the per-field byte cap.
    """
    _require_encodable_json(spec.model_dump(mode="json", exclude_none=True))
    return spec


class CreateWorkspaceRequest(BaseModel):
    """Body for creating a workspace the caller will administer."""

    name: str


class WorkspaceRow(BaseModel):
    """A workspace as the write service returns it: id, name, the caller's role."""

    id: str
    name: str
    role: str


class CreateWorkspaceResponse(WorkspaceRow):
    """The created (or idempotently matched) workspace."""

    created: bool


class CreateProjectRequest(BaseModel):
    """Body for creating a project inside a workspace."""

    workspace_id: str
    name: str
    trace_ttl_days: int | None = None


class ProjectRow(BaseModel):
    """A project as the write service returns it."""

    id: str
    name: str
    workspace_id: str


class CreateProjectResponse(ProjectRow):
    """The created (or idempotently matched) project."""

    created: bool


class CreateDetectorRequest(BaseModel):
    """Body for creating a detector in a project."""

    project_id: str
    name: str
    template: str
    prompt: str | None = Field(
        default=None,
        description=(
            "Detector instructions. Omit to adopt the canonical instructions "
            "of a standard template; required for any other template."
        ),
    )
    sample_rate: int | None = None
    output_schema: JsonPayloadList | None = None
    trigger_conditions: JsonPayloadList | None = Field(
        default=None,
        description=(
            "Conditions gating WHICH completed traces the detector evaluates; "
            "omit or pass [] to evaluate every completed trace. Each condition "
            "is {field, op, value} (metadata also takes key): "
            "model_name/environment take =, !=; "
            "cost/total_tokens/duration_ms/errors take >, >=, <, <=, =; "
            "metadata takes =, contains. A condition is a deterministic "
            "pre-filter, not the flag decision - the prompt still judges every "
            "trace that passes."
        ),
    )
    detection_source: str | None = None
    detection_model: str | None = None
    detection_provider: str | None = None
    enable_rca: bool | None = None
    enabled: bool | None = None


class DetectorRow(BaseModel):
    """A detector as the write service returns it."""

    id: str
    name: str
    project_id: str
    enabled: bool
    sample_rate: int


class CreateDetectorResponse(DetectorRow):
    """The created (or idempotently matched) detector."""

    created: bool


class CreateDashboardRequest(BaseModel):
    """Body for creating a dashboard in a project."""

    project_id: str
    name: str
    description: str | None = None


class DashboardRow(BaseModel):
    """A dashboard as the write service returns it."""

    id: str
    name: str
    project_id: str


class CreateDashboardResponse(DashboardRow):
    """The created (or idempotently matched) dashboard."""

    created: bool


# ── widget spec dialects ────────────────────────────────────────────────
#
# A widget's ``spec`` is one of two dialects, keyed by the sibling ``type``
# field. ``type: "query"`` uses the chart spec the widget query engine runs
# (:class:`rest.schemas.dashboards.WidgetSpec`, mirroring the canonical zod
# ``WidgetSpecSchema`` in frontend/ui/src/features/dashboards/types.ts —
# guarded by the widget-spec-parity frontend test). ``type: "trace_feed"``
# uses the trace-list predicate wire format below.


class _TraceFeedPredicateBase(BaseModel):
    """Common shape of one trace-feed filter predicate.

    Mirrors the trace-list predicate wire format the dashboard trace-feed
    renderer accepts (``isValidPredicate`` in
    frontend/ui/src/features/filters/predicate.ts). ``field`` names a trace
    filter column; whether ``key`` is required (keyed fields such as metadata)
    or must be absent is registry-dependent and enforced by the write service
    and the trace-list query, not here.
    """

    model_config = ConfigDict(extra="forbid")

    field: str
    key: Annotated[str, Field(min_length=1, max_length=MAX_KEY_LENGTH)] | SkipJsonSchema[None] = (
        None
    )


class TraceFeedInPredicate(_TraceFeedPredicateBase):
    """Membership predicate: the field's value is one of the listed strings."""

    op: Literal["in"]
    value: list[Annotated[str, Field(max_length=MAX_VALUE_LENGTH)]] = Field(min_length=1)


class TraceFeedNumericPredicate(_TraceFeedPredicateBase):
    """Numeric comparison predicate (equality or ordering) on a finite number."""

    op: Literal["eq", "gt", "gte", "lt", "lte"]
    value: float = Field(allow_inf_nan=False)


class TraceFeedTextPredicate(_TraceFeedPredicateBase):
    """Text predicate: exact match or substring containment."""

    op: Literal["eq", "contains"]
    value: str = Field(min_length=1, max_length=MAX_VALUE_LENGTH)


TraceFeedPredicate = TraceFeedInPredicate | TraceFeedNumericPredicate | TraceFeedTextPredicate


class TraceFeedSpec(BaseModel):
    """Spec for a ``trace_feed`` widget: a filtered live list of recent traces.

    Mirrors the trace-list predicate wire format (canonical shape: what
    ``isValidPredicate`` in frontend/ui/src/features/filters/predicate.ts
    accepts and the dashboard seed produces). ``limit`` carries the trace-list
    page-size bound; it defaults to 10 rows in the renderer when omitted.
    """

    model_config = ConfigDict(extra="forbid")

    filters: list[TraceFeedPredicate] = Field(default_factory=list, max_length=MAX_FILTERS)
    limit: Annotated[int, Field(ge=1, le=200)] | SkipJsonSchema[None] = None


class CreateWidgetRequest(BaseModel):
    """Body for creating a widget on a dashboard.

    Unlike the other create bodies, ``spec`` is deep-validated here: it is a
    structured contract the agent/CLI must compose (a wrong shape only
    surfaces at render time otherwise), and the union below is what generated
    tool schemas show the model.
    """

    project_id: str
    dashboard_id: str
    title: str
    type: str
    spec: Annotated[WidgetSpec | TraceFeedSpec, AfterValidator(_require_bounded_spec)] = Field(
        description=(
            'The widget\'s content. For type "query": a chart spec '
            '(view/filters/metric/breakdown/display). For type "trace_feed": '
            "a trace-list feed spec (predicate filters + row limit)."
        )
    )
    display_config: JsonPayloadDict | None = None

    @model_validator(mode="after")
    def _spec_matches_type(self) -> "CreateWidgetRequest":
        """Reject a spec parsed into the dialect the ``type`` field doesn't name.

        Returns:
            CreateWidgetRequest: The validated request.

        Raises:
            ValueError: If ``type`` is ``query``/``trace_feed`` but ``spec``
                parsed as the other dialect. Unknown types pass through so the
                write service's canonical type message stays authoritative.
        """
        expected = {"query": WidgetSpec, "trace_feed": TraceFeedSpec}.get(self.type)
        if expected is not None and not isinstance(self.spec, expected):
            raise ValueError(
                f"spec does not match widget type {self.type!r}: "
                f"expected the {expected.__name__} dialect"
            )
        return self


class WidgetRow(BaseModel):
    """A widget as the write service returns it."""

    id: str
    dashboard_id: str
    title: str
    type: str


class CreateWidgetResponse(WidgetRow):
    """The created widget (widget creation is strict, never idempotent)."""

    created: bool


# Alert vocabulary mirrored from the frontend core package (ALERT_VIEWS,
# ALERT_AGGREGATIONS, ALERT_WINDOWS, ALERT_THRESHOLD_OPERATORS,
# ALERT_NO_DATA_MODES, AlertRenotify). Only these stable enums are pinned
# here so the generated tool schema can offer them; measure-per-view and
# filter evaluability stay with the write service, the single validator for
# the UI and the API.
AlertView = Literal["SPANS"]
AlertAggregation = Literal[
    "sum", "avg", "count", "max", "min", "p50", "p75", "p90", "p95", "p99", "uniq"
]
AlertWindow = Literal["1m", "5m", "10m", "30m", "1h", "2h"]
AlertThresholdOperator = Literal[">", ">=", "<", "<=", "=", "!="]
AlertNoDataMode = Literal["HOLD", "ZERO", "NOTIFY"]


class AlertRenotifyRequest(BaseModel):
    """How often an alert re-notifies while it stays in the alerting state."""

    mode: Literal["OFF", "EVERY"]
    # The None arm is skipped in the JSON schema: nested schemas are emitted
    # as-is into the tool registry, and a typeless anyOf there breaks the
    # model tool definitions. Optionality still shows through ``required``.
    interval_minutes: int | SkipJsonSchema[None] = Field(
        None, description="Minutes between repeat notifications; required when mode is EVERY"
    )

    @model_validator(mode="after")
    def _interval_matches_mode(self) -> "AlertRenotifyRequest":
        """Require a positive interval for EVERY and forbid one for OFF.

        The write service's strict shape refuses the same contradictions; the
        check runs here too so the caller gets a 422 naming the field before
        the proxy call.

        Returns:
            AlertRenotifyRequest: The validated model.

        Raises:
            ValueError: When EVERY has no positive interval or OFF carries one.
        """
        if self.mode == "EVERY":
            if self.interval_minutes is None or self.interval_minutes <= 0:
                raise ValueError("interval_minutes must be a positive integer when mode is EVERY")
        elif self.interval_minutes is not None:
            raise ValueError("interval_minutes is not allowed when mode is OFF")
        return self


def _require_bounded_filters(filters: list[AlertFilterItem]) -> list[AlertFilterItem]:
    """Bound the serialized size of a filter list like any other JSON payload.

    Args:
        filters (list[AlertFilterItem]): The parsed filter items.

    Returns:
        list[AlertFilterItem]: ``filters`` unchanged when within the byte cap.

    Raises:
        ValueError: When the items serialize past :data:`MAX_JSON_PAYLOAD_BYTES`.
    """
    _require_encodable_json([f.model_dump(exclude_none=True) for f in filters])
    return filters


# The request-side filter item. The tool registry generator resolves the items
# reference inline, so the docstring below is what a model reads. Every
# property declares a type (a list for the two-armed value, no None arm on the
# key) because some model providers reject tool parameters that carry only an
# anyOf. Unknown keys are a 422, as the emitted schema says, never a silent
# drop.
class AlertFilterItemRequest(AlertFilterItem):
    """A row predicate an alert's measure is evaluated over."""

    model_config = ConfigDict(extra="forbid")

    field: str = Field(description="A span field, e.g. model_name or metadata")
    key: str | SkipJsonSchema[None] = Field(
        None, description="The map entry to compare; required for the metadata field"
    )
    value: Annotated[
        str | Annotated[float, Field(allow_inf_nan=False)],
        WithJsonSchema({"type": ["string", "number"]}),
    ]


AlertFilters = Annotated[
    list[AlertFilterItemRequest],
    AfterValidator(_require_bounded_filters),
    Field(description="Row predicates the measure is evaluated over"),
]


class CreateAlertRequest(BaseModel):
    """Body for creating a threshold alert in a project."""

    project_id: str
    name: str
    view: AlertView
    measure: str = Field(description="A measure of the view, e.g. latency, cost, count")
    aggregation: AlertAggregation
    filters: AlertFilters = Field(default_factory=list)
    window: AlertWindow
    threshold_operator: AlertThresholdOperator
    threshold: float = Field(allow_inf_nan=False)
    renotify: AlertRenotifyRequest
    channels: AlertChannels | MISSING = Field(
        MISSING, description="Delivery channels; omitted on create uses Slack only"
    )
    no_data_mode: AlertNoDataMode | None = Field(
        None, description="What a window that measured nothing means; column default when omitted"
    )


class CreateAlertResponse(BaseModel):
    """The created alert with its full rule (alert creation is strict, never idempotent)."""

    created: bool
    alert: AlertDetail


# The fields each schedule kind uses (frontend/packages/core/src/loops/schedule.ts).
_LOOP_SCHEDULE_FIELDS = {
    "interval": ("interval_hours",),
    "daily": ("hour", "timezone"),
    "weekly": ("weekday", "hour", "timezone"),
}


class LoopScheduleRequest(LoopSchedule):
    """When a Loop runs: every N hours, or daily / weekly at an hour in an IANA timezone."""

    model_config = ConfigDict(extra="forbid")

    # None arms skipped in the JSON schema, as on AlertRenotifyRequest.
    interval_hours: JsonInt | SkipJsonSchema[None] = Field(
        None, description="Hours between runs (1-24); required when kind is interval"
    )
    hour: JsonInt | SkipJsonSchema[None] = Field(
        None, description="Hour of the day (0-23); required when kind is daily or weekly"
    )
    weekday: JsonInt | SkipJsonSchema[None] = Field(
        None, description="1 (Monday) to 7 (Sunday); required when kind is weekly"
    )
    timezone: str | SkipJsonSchema[None] = Field(
        None, description="IANA timezone name; required when kind is daily or weekly"
    )

    @model_validator(mode="after")
    def _fields_match_kind(self) -> "LoopScheduleRequest":
        """Require the fields the kind uses and refuse the others."""
        used = _LOOP_SCHEDULE_FIELDS[self.kind]
        for name in ("interval_hours", "hour", "weekday", "timezone"):
            value = getattr(self, name)
            if name in used and value is None:
                raise ValueError(f"{name} is required when kind is {self.kind}")
            if name not in used and value is not None:
                raise ValueError(f"{name} is not allowed when kind is {self.kind}")
        return self


class CreateLoopRequest(BaseModel):
    """Body for creating a Loop in a project."""

    # A misspelt dry_run must not create a Loop that records findings.
    model_config = ConfigDict(extra="forbid")

    project_id: str
    name: str = Field(description="The Loop's name, unique in the project")
    instructions: str = Field(description="The whole prompt each run works from")
    schedule: LoopScheduleRequest
    dry_run: JsonBool | None = Field(
        None, description="Run and record a summary, but write no findings; its runs still cost"
    )
    lookback_hours: JsonInt | None = Field(
        None, description="How far back each run reads traces, in hours (1-720, default 720)"
    )
    model: str | None = Field(
        None, description="The model each run uses; unset follows the project's Agent model"
    )
    provider: str | None = Field(
        None, description="Your model provider's name; only used when source is byok"
    )
    source: ModelSource | None = Field(
        None, description="byok to run the model on your own provider's key"
    )


class CreateLoopResponse(BaseModel):
    """The created Loop."""

    created: bool
    loop: LoopDetail


# ── partial updates (PATCH) ──────────────────────────────────────────────
#
# See the module docstring for the null rule. Field sets are the create's
# fields minus the immutable ones (tenancy, a detector's template, a widget's
# dashboard and type) plus what the UI already edits; the write service owns
# the deep validation and the diff, and reports the fields it changed.

# The spec union shared by the widget create and update bodies. The update has
# no ``type`` beside it: the stored type is authoritative and the write
# service checks the dialect against it, so a foreign dialect is its 400.
WidgetSpecBody = Annotated[WidgetSpec | TraceFeedSpec, AfterValidator(_require_bounded_spec)]


class _UpdateRequest(BaseModel):
    """Base of every PATCH body: unknown keys are a 422, never a silent drop."""

    model_config = ConfigDict(extra="forbid")


class UpdateWorkspaceRequest(_UpdateRequest):
    """Body for renaming a workspace the caller administers."""

    name: str | MISSING = MISSING


class UpdateProjectRequest(_UpdateRequest):
    """Body for editing a project (requires ADMIN in its workspace)."""

    name: str | MISSING = MISSING
    trace_ttl_days: int | None | MISSING = Field(
        MISSING, description="Trace retention in days (1-365); null returns to the plan default"
    )


class UpdateDetectorRequest(_UpdateRequest):
    """Body for editing a detector; ``template`` is immutable and not accepted."""

    project_id: str
    name: str | MISSING = MISSING
    prompt: str | MISSING = Field(
        MISSING,
        description=(
            "Detector instructions, stored verbatim. There is no reset to a "
            "template's default on update: send the canonical text to restore it."
        ),
    )
    enabled: bool | MISSING = Field(
        MISSING,
        description=(
            "The pause switch. Detection is ingestion-triggered, so enabling "
            "starts nothing retroactively."
        ),
    )
    sample_rate: int | MISSING = MISSING
    enable_rca: bool | MISSING = MISSING
    output_schema: JsonPayloadList | MISSING = Field(
        MISSING, description="Replaces the whole output schema array"
    )
    trigger_conditions: JsonPayloadList | MISSING = Field(
        MISSING,
        description=(
            "Replaces the whole trigger array; [] removes the trigger so every "
            "completed trace is evaluated. Each condition is {field, op, value} "
            "(metadata also takes key): model_name/environment take =, !=; "
            "cost/total_tokens/duration_ms/errors take >, >=, <, <=, =; "
            "metadata takes =, contains."
        ),
    )
    detection_source: Literal["system", "byok"] | None | MISSING = MISSING
    detection_model: str | None | MISSING = MISSING
    detection_provider: str | None | MISSING = MISSING


class UpdateDashboardRequest(_UpdateRequest):
    """Body for editing a dashboard's name or description (layout stays UI-only)."""

    project_id: str
    name: str | MISSING = MISSING
    description: str | None | MISSING = Field(MISSING, description="null clears the description")


class UpdateWidgetRequest(_UpdateRequest):
    """Body for editing a widget; ``type`` and ``dashboard_id`` are immutable."""

    project_id: str
    title: str | MISSING = MISSING
    spec: WidgetSpecBody | MISSING = Field(
        MISSING,
        description=(
            "Replaces the whole spec, in the dialect of the widget's stored type. "
            'For type "query": a chart spec (view/filters/metric/breakdown/display). '
            'For type "trace_feed": a trace-list feed spec (predicate filters + row limit).'
        ),
    )
    display_config: JsonPayloadDict | None | MISSING = Field(
        MISSING, description="Replaces the whole display config; null resets it to {}"
    )


class UpdateAlertRequest(_UpdateRequest):
    """Body for editing an alert rule (the ten rule fields, all optional).

    The write service validates the patch merged with the stored rule; an
    edit to any evaluated field resets the evaluation state (and clears an
    open page), which the response reports. Status has its own route.
    """

    project_id: str
    name: str | MISSING = MISSING
    view: AlertView | MISSING = MISSING
    measure: str | MISSING = Field(
        MISSING, description="A measure of the view, e.g. latency, cost, count"
    )
    aggregation: AlertAggregation | MISSING = MISSING
    filters: AlertFilters | MISSING = MISSING
    window: AlertWindow | MISSING = MISSING
    threshold_operator: AlertThresholdOperator | MISSING = MISSING
    threshold: Annotated[float, Field(allow_inf_nan=False)] | MISSING = MISSING
    renotify: AlertRenotifyRequest | MISSING = MISSING
    channels: AlertChannels | MISSING = Field(
        MISSING, description="Replace the alert's delivery channels"
    )
    no_data_mode: AlertNoDataMode | MISSING = Field(
        MISSING, description="What a window that measured nothing means"
    )


class AlertStatusRequest(_UpdateRequest):
    """Body for pausing or resuming an alert.

    Only ACTIVE and PAUSED are settable: PARKED is the evaluator's verdict.
    """

    project_id: str
    status: Literal["ACTIVE", "PAUSED"]


class UpdateLoopRequest(_UpdateRequest):
    """Body for editing a Loop. Status has its own route."""

    project_id: str
    name: str | MISSING = Field(MISSING, description="The Loop's name, unique in the project")
    instructions: str | MISSING = Field(MISSING, description="The whole prompt each run works from")
    schedule: LoopScheduleRequest | MISSING = MISSING
    dry_run: JsonBool | MISSING = Field(
        MISSING, description="Run and record a summary, but write no findings; its runs still cost"
    )
    lookback_hours: JsonInt | MISSING = Field(
        MISSING, description="How far back each run reads traces, in hours (1-720)"
    )
    model: str | None | MISSING = Field(
        MISSING, description="The model each run uses; null follows the project's Agent model"
    )
    provider: str | None | MISSING = Field(
        MISSING, description="Your model provider's name; only used when source is byok"
    )
    source: ModelSource | None | MISSING = Field(
        MISSING, description="byok to run the model on your own provider's key"
    )


class LoopStatusRequest(_UpdateRequest):
    """Body for pausing or resuming a Loop. paused_by_system is the scheduler's verdict."""

    project_id: str
    status: Literal["active", "paused"]


class RunLoopRequest(BaseModel):
    """Body for starting a Loop run now."""

    model_config = ConfigDict(extra="forbid")

    project_id: str


class _UpdateResponse(BaseModel):
    """Common head of every update response.

    ``changed`` lists the public (snake_case) names of the fields the request
    actually changed; a patch whose values all equal the stored ones is a 200
    with an empty list and writes nothing.
    """

    updated: bool
    changed: list[str]


class UpdateWorkspaceResponse(_UpdateResponse):
    """The updated workspace."""

    workspace: WorkspaceRow


class UpdateProjectResponse(_UpdateResponse):
    """The updated project."""

    project: ProjectRow


class UpdateDetectorResponse(_UpdateResponse):
    """The updated detector."""

    detector: DetectorRow


class UpdateDashboardResponse(_UpdateResponse):
    """The updated dashboard."""

    dashboard: DashboardRow


class UpdateWidgetResponse(_UpdateResponse):
    """The updated widget."""

    widget: WidgetRow


class UpdateLoopResponse(_UpdateResponse):
    """The Loop after the write."""

    loop: LoopDetail


class UpdateAlertResponse(_UpdateResponse):
    """The updated alert with its full rule, plus what the edit did to its state."""

    alert: AlertDetail
    state_reset: bool = Field(
        False,
        description=(
            "True when the edit voided the evaluation state and made the rule "
            "due now (any evaluated field changed, or the alert was resumed)"
        ),
    )
    page_cleared: bool = Field(
        False, description="True when the alert was firing and the edit discarded that page"
    )


# ── deletes ──────────────────────────────────────────────────────────────


class DeletedResource(BaseModel):
    """What a delete removed: the row's id and name, for the receipt."""

    id: str
    name: str


class _DeleteResponse(BaseModel):
    """Common head of every delete response: the reason is echoed as recorded."""

    deleted: bool
    reason: str


class DeleteWorkspaceResponse(_DeleteResponse):
    """A hard-deleted workspace and the counts of what cascaded with it."""

    cascaded: dict[str, int] | None = None
    workspace: DeletedResource


class DeleteProjectResponse(_DeleteResponse):
    """A soft-deleted project (its data stays for the retention window)."""

    project: DeletedResource


class DeleteDetectorResponse(_DeleteResponse):
    """A hard-deleted detector (its findings stay readable)."""

    detector: DeletedResource


class DeleteDashboardResponse(_DeleteResponse):
    """A hard-deleted dashboard and the count of widgets removed with it."""

    cascaded: dict[str, int] | None = None
    dashboard: DeletedResource


class DeleteWidgetResponse(_DeleteResponse):
    """A hard-deleted widget (its layout entry is removed with it)."""

    widget: DeletedResource


class DeleteAlertResponse(_DeleteResponse):
    """A hard-deleted alert; ``page_cleared`` reports an open page it discarded."""

    page_cleared: bool = False
    alert: DeletedResource


class DeleteLoopResponse(_DeleteResponse):
    """A deleted Loop (its runs go with it; its hidden detector and signals stay)."""

    loop: DeletedResource


class RunLoopResponse(BaseModel):
    """The queued run."""

    created: bool
    run: LoopRun


# ── signal status ───────────────────────────────────────────────────────

# Mirror RESOLVE_REASONS and SIGNAL_NOTE_MAX_LENGTH in
# frontend/packages/core/src/ee/signals/constants.ts (a parity test reads it).
SignalResolveReason = Literal["fixed_elsewhere", "fixed_by_pr", "already_fixed_before", "other"]
SIGNAL_NOTE_MAX_LENGTH = 4000


class SignalStatusRequest(BaseModel):
    """Body for resolving or reopening a signal.

    Only ``resolved`` and ``open`` are settable here. A dismissed signal never
    reopens on a new finding, so dismissing stays a decision a person makes in
    the web app. Resolving needs a ``reason``; the reason ``other`` also needs
    a ``note``. The write service is the single validator of those rules.
    """

    model_config = ConfigDict(extra="forbid")

    project_id: str
    status: Literal["resolved", "open"]
    reason: SignalResolveReason | SkipJsonSchema[None] = Field(
        None, description='Why the signal is resolved; required when status is "resolved"'
    )
    note: Annotated[str, Field(max_length=SIGNAL_NOTE_MAX_LENGTH)] | SkipJsonSchema[None] = Field(
        None, description='A free-text note; required when reason is "other"'
    )
    expected_status: Literal["open", "resolved", "dismissed"] | SkipJsonSchema[None] = Field(
        None,
        description=(
            "The status the caller last read. When the signal's current status "
            "differs, nothing is written and the answer is a 409."
        ),
    )


class SignalStatusRow(BaseModel):
    """A signal as the status write returns it."""

    signal_id: str
    project_id: str
    detector_id: str
    title: str
    status: Literal["open", "resolved", "dismissed"]
    resolved_at: str | None = Field(json_schema_extra={"format": "date-time"})
    reopen_count: int


class SignalStatusResponse(BaseModel):
    """The signal after the write. ``changed`` is empty when it already had that status."""

    updated: bool
    changed: list[str]
    signal: SignalStatusRow


# ── test case from a trace ──────────────────────────────────────────────

# Mirror REVIEW_STATUSES and CAPTURE_REASONS in
# frontend/packages/core/src/eval-contract.ts (a parity test reads it). A case
# this route creates is always needs_review and manual; a repeat save answers
# the existing case, which the web app may have saved with another reason.
CaseReview = Literal["needs_review", "ready"]
CaseCaptureReason = Literal["manual", "error", "failed_tool", "negative_feedback"]


def _within_service_metadata_cap(value: dict[str, Any] | None) -> dict[str, Any] | None:
    """Bound case metadata as the write service does, with the service's message.

    The service measures ``JSON.stringify(value).length``: compact, non-ASCII
    written as is, and counted in UTF-16 code units. That is the encoding below.
    Some numbers still measure differently, as the two languages write them
    differently. Python's ``1.0`` and ``1e-07`` are JavaScript's ``1`` and
    ``1e-7``, so an object can be refused a few characters early. Python's
    ``1e+16`` is JavaScript's ``10000000000000000``, so an object forwarded
    here can still get the service's own 400.

    Args:
        value (dict[str, Any] | None): The finite metadata object, or None when the
            caller sent none.

    Returns:
        dict[str, Any] | None: ``value`` unchanged when it is None or within the cap.

    Raises:
        PydanticCustomError: When it measures over ``EVAL_METADATA_MAX``, or when it
            holds a lone surrogate. JSON lets a body escape one (``"\\ud800"``), but no
            Unicode encoding can write it, and the case's ``jsonb`` column refuses it.
            The message is plain (no "Value error, " prefix).
    """
    if value is None:
        return None
    encoded = json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    try:
        units = len(encoded.encode("utf-16-le")) // 2
    except UnicodeEncodeError:
        raise PydanticCustomError("value_error", "metadata must be valid Unicode text") from None
    if units > EVAL_METADATA_MAX:
        raise PydanticCustomError(
            "value_error", f"metadata must serialize to at most {EVAL_METADATA_MAX} characters"
        )
    return value


# Free-form like the other JSON payload fields, but bounded by the eval
# contract's EVAL_METADATA_MAX, the write service's own cap on case metadata,
# rather than MAX_JSON_PAYLOAD_BYTES. The validators wrap the whole union, not
# its dict member: inside the union a refusal's location named the member's
# validator chain, and the None member added a second error, so the 422 read
# "metadata.function-after[…]: … (and 1 more error(s))". Here it is one error
# at ``metadata``, and None passes through.
CaseMetadata = Annotated[
    dict[str, Any] | SkipJsonSchema[None],
    AfterValidator(_require_finite_json),
    AfterValidator(_within_service_metadata_cap),
]


class CreateTestCaseFromTraceRequest(BaseModel):
    """Body for saving a trace's span as a new test case in a dataset.

    The write service copies the span's input into the case, so the caller
    never sends it. It also sets the capture reason and leaves the case to be
    reviewed, so neither is a field here: unknown keys are refused.
    """

    model_config = ConfigDict(extra="forbid")

    project_id: str
    trace_id: str = Field(min_length=1, description="The trace to save as a test case")
    span_id: Annotated[str, Field(min_length=1)] | SkipJsonSchema[None] = Field(
        None,
        description=(
            "The span whose input becomes the case's input; omit it for the trace's root span"
        ),
    )
    expected: Annotated[str, Field(max_length=EVAL_PAYLOAD_TEXT_MAX)] | None = Field(
        None,
        description=(
            "The correct answer, if you know it; omit it otherwise. The trace's observed "
            "output is never the expected answer."
        ),
    )
    metadata: CaseMetadata = Field(None, description="Free-form key/value pairs stored on the case")


class SavedTestCase(BaseModel):
    """The test case a save created, or the existing case for the same trace and span."""

    test_case_id: str
    dataset_id: str = Field(description="The dataset's id, as list_datasets reports it")
    review: CaseReview
    expected_set: JsonBool = Field(description="Whether the case has an expected answer")
    capture_reason: CaseCaptureReason
    source_trace_id: str
    source_span_id: str
    source_span_name: str | None
    source_span_kind: str | None
    input_preview: str = Field(description="The first 200 characters of the case's input")


class CreateTestCaseFromTraceResponse(BaseModel):
    """The saved case and the dataset version that holds it.

    ``created`` is false when the same trace and span were already saved: the
    answer then names the existing case and the dataset's current version.
    """

    created: JsonBool
    test_case: SavedTestCase
    dataset_version_id: str
    version_number: JsonInt
    url: str = Field(description="The dataset's page in the web app")
