"""Response schemas for the public, API-key-authenticated API."""

import json
from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, WithJsonSchema, field_validator, model_validator

from rest.schemas.common import PaginationMeta
from rest.schemas.dashboards import QueryWindow
from rest.schemas.traces import SpanResponse, TraceDetailResponse, TraceListItem


class WhoamiResponse(BaseModel):
    """Identity a project API key resolves to, for `login` / `status`.

    Name fields are nullable: they depend on what the internal key-validation
    contract returns, and the backend never fabricates them. The full API token
    is never included — only ``key_hint``.

    ``key_scope`` is the exception to the nullability above, deliberately. A
    holder asking what their key may do needs an answer, not a maybe: a null
    would have to be handled by every caller and would mean the same thing the
    narrow scope already means. It is a closed set of values rather than a free
    string so a client can exhaust it.
    """

    project_id: str
    project_name: str | None
    workspace_id: str
    workspace_name: str | None
    key_name: str | None
    key_hint: str | None
    # Spelled out rather than imported from the auth layer: nothing else in this
    # module reaches into a router, and a response schema should not be what
    # makes it start. The two are asserted identical by
    # tests/rest/test_whoami.py::test_reported_scopes_are_the_auth_layers_scopes.
    key_scope: Literal["read", "ingest", "admin"]
    host: str
    ui_base_url: str
    integrations_url: str = Field(
        description="Public UI link to the authenticated key's workspace Integrations page."
    )


class PublicTraceListItem(TraceListItem):
    """A trace list item plus a backend-built link to its UI detail view."""

    trace_url: str


class PublicTraceListResponse(BaseModel):
    """Paginated list of traces for the public API."""

    data: list[PublicTraceListItem]
    meta: PaginationMeta


class PublicTraceDetailResponse(TraceDetailResponse):
    """Full trace payload plus a backend-built link to its UI detail view."""

    trace_url: str


class GitSource(BaseModel):
    """A single span's source location (trace-resident git metadata)."""

    span_id: str
    file: str | None
    line: int | None
    function: str | None


class GitContext(BaseModel):
    """git_context.json: repo/ref + per-span source locations."""

    git_repo: str | None
    git_ref: str | None
    sources: list[GitSource]


class ExportManifest(BaseModel):
    """manifest.json: index of the bundle's parts."""

    trace_id: str
    project_id: str
    bundle_version: str
    files: list[str]


class PublicTraceExportResponse(BaseModel):
    """V1 export bundle: trace (== `traces get`) + spans + git_context + manifest."""

    manifest: ExportManifest
    trace: PublicTraceDetailResponse
    # Same span shape as `trace.spans` (the documented export.spans == detail.spans
    # invariant). Export defaults to the `full` projection, so these carry per-span
    # input/output/metadata; a narrowed `fields=skeleton` projection leaves them
    # null. See rest.projection and the export endpoint's default `fields`.
    spans: list[SpanResponse]
    git_context: GitContext


class DetectorResultItem(BaseModel):
    """One detector's result within a finding, normalized from the stored payload.

    The stored finding ``payload`` uses camelCase keys (``detectorId`` /
    ``detectorName``); the public API exposes snake_case. Only triggered detectors
    are persisted, so ``identified`` is always ``True`` for a present item. ``data``
    is the detector's opaque output, passed through verbatim. ``template`` is looked
    up from the Postgres ``detectors`` row and is ``None`` when that row is absent
    (e.g. a deleted detector).
    """

    detector_id: str
    detector_name: str
    template: str | None
    summary: str
    identified: bool
    data: Any | None
    # The signal (recurring problem) this detector's hit belongs to; None while
    # the hit is not grouped (signals off for the detector, or not assigned yet).
    signal_id: str | None = None
    signal_title: str | None = None
    signal_status: str | None = None


class RCAResult(BaseModel):
    """Free-text root-cause analysis for a finding (Postgres ``detector_rcas``).

    The agent trace behind an RCA (``detector_rca_executions``) is internal and
    deliberately not part of this contract: its trace id is not readable through
    the public trace endpoints, so advertising it here would be misleading.
    """

    status: str
    result: str | None
    # True when the finding ran no RCA of its own because its hits joined known
    # signals: ``result`` is then those signals' RCAs, each labelled with the
    # signal and the trace it analysed.
    inherited: bool = False


class FindingSignal(BaseModel):
    """The signal one detector's hit in a finding belongs to."""

    detector_id: str
    signal_id: str
    signal_title: str
    signal_status: str


class FindingSummary(BaseModel):
    """A detector finding row for the list view; ``detectors`` are display labels."""

    finding_id: str
    project_id: str
    trace_id: str
    summary: str
    timestamp: datetime
    detectors: list[str]
    # The producing detector runs. A finding is per-trace but a run is
    # per-(trace, detector), so a finding that fired N detectors has N runs —
    # this lists all of them (parallel to ``detectors``, but as a set: not
    # index-aligned). Empty when no run row references the finding (e.g.
    # legacy/manually-created findings that predate run recording).
    run_ids: list[str] = []
    # The signals the finding's hits belong to, one per grouped detector hit.
    signals: list[FindingSignal] = []


class FindingDetail(FindingSummary):
    """A finding plus its per-detector results and optional free-text RCA."""

    results: list[DetectorResultItem]
    rca: RCAResult | None


class PublicFindingListResponse(BaseModel):
    """Paginated list of detector findings for the public API."""

    data: list[FindingSummary]
    meta: PaginationMeta


class DetectorItem(BaseModel):
    """A detector from the project's catalog (Postgres ``detectors``).

    ``detector_id`` is the value to pass to ``findings list --detector`` to filter
    findings to this detector.
    """

    detector_id: str
    name: str
    template: str
    enabled: bool
    created_at: datetime


class DetectorDetail(DetectorItem):
    """A detector's full configuration (Postgres ``detectors`` + optional trigger).

    ``trigger_conditions`` comes from ``detector_triggers.conditions`` and is
    None when the detector has no trigger row (it then runs on every sampled
    trace).
    """

    prompt: str
    output_schema: Any | None
    sample_rate: int
    enable_rca: bool
    detection_model: str | None
    detection_provider: str | None
    detection_source: str | None
    updated_at: datetime
    trigger_conditions: Any | None


class PublicDetectorListResponse(BaseModel):
    """Paginated list of the project's detectors for the public API."""

    data: list[DetectorItem]
    meta: PaginationMeta


class WorkspaceListItem(BaseModel):
    """A workspace the authenticated user belongs to, with their role in it."""

    id: str
    name: str
    role: str
    is_demo: bool = Field(
        default=False,
        description=(
            "True for the public demo workspace, which every user can read. It is "
            "listed last and is not one of the user's own workspaces."
        ),
    )


class PublicWorkspaceListResponse(BaseModel):
    """Account-scope discovery: the workspaces the user can access.

    Returned by ``list_workspaces`` — a user-credential-only op that needs no
    ``project_id``. Not paginated: a user's workspace membership is small and
    bounded.
    """

    data: list[WorkspaceListItem]


class ProjectListItem(BaseModel):
    """A project the user can access, tagged with its owning workspace."""

    id: str
    name: str
    workspace_id: str
    workspace_name: str
    workspace_is_demo: bool = Field(
        default=False, description="True when the project is in the public demo workspace."
    )


class PublicProjectListResponse(BaseModel):
    """Account-scope discovery: the projects the user can access.

    Returned by ``list_projects`` — a user-credential-only op. Projects are
    flattened across the user's workspaces; an optional ``workspace_id`` query
    narrows the result to one workspace.
    """

    data: list[ProjectListItem]


class DashboardSummary(BaseModel):
    """The dashboard fields shared by the list and detail reads.

    ``creator`` is the created-by user's display name (or email), resolved by
    the internal route; it is None when the creating account was deleted.
    """

    id: str
    name: str
    description: str | None
    is_default: bool
    creator: str | None
    create_time: datetime
    update_time: datetime


class DashboardListItem(DashboardSummary):
    """A dashboard in the project's catalog (Postgres ``dashboards``).

    ``id`` is the value ``create_widget`` takes as ``dashboard_id``.
    """

    widget_count: int


class DashboardWidgetItem(BaseModel):
    """A widget on a dashboard (Postgres ``widgets``)."""

    id: str
    title: str
    type: str
    spec: Any
    create_time: datetime


class DashboardLayoutItem(BaseModel):
    """One widget's place on a dashboard's grid, in grid units.

    ``i`` is the widget id; ``x``/``w`` count columns of the twelve-column
    grid and ``y``/``h`` count rows. A widget with no entry is placed by the
    dashboard page itself, below everything that has one.
    """

    i: str
    x: int
    y: int
    w: int
    h: int


class DashboardDetail(DashboardSummary):
    """One dashboard with its widgets, ordered by creation time.

    ``layout`` is the stored grid placement of the widgets that have one, or
    None when the dashboard service did not report it.
    """

    widgets: list[DashboardWidgetItem]
    layout: list[DashboardLayoutItem] | None = None


class DashboardWidgetData(BaseModel):
    """One widget's answer within a dashboard data read.

    ``status`` says what happened: ``ok`` carries the engine's columns/rows/
    meta (a series carries every bucket of the window; every other display's
    rows are capped, with ``truncated`` set when the cap bit); ``skipped``
    is a feed widget (a trace list, not an aggregate — read those with
    ``list_traces`` and the feed's filters); ``error`` carries a short reason
    and no rows — a broken widget, or a query widget past the per-request cap
    with a reason naming it — so neither fails the whole dashboard. ``spec``
    is the widget's stored spec whatever the status, so a caller can draw it.
    """

    id: str
    title: str
    type: str
    status: Literal["ok", "skipped", "error"]
    spec: Any | None = None
    columns: list[str] | None = None
    rows: list[list[Any]] | None = None
    meta: dict[str, Any] | None = None
    truncated: bool = False
    error: str | None = None


class DashboardDataResponse(BaseModel):
    """A dashboard's query widgets, up to the per-request cap, answered for one window.

    Widgets keep the dashboard's order. ``window`` is the window they were all
    answered for — the one to name alongside any figure taken from here.
    ``layout`` is the dashboard's grid placement, as ``get_dashboard`` returns
    it.
    """

    dashboard: DashboardSummary
    window: QueryWindow
    widgets: list[DashboardWidgetData]
    queried: int
    skipped: int
    failed: int
    layout: list[DashboardLayoutItem] | None = None


class WidgetDetail(DashboardWidgetItem):
    """One saved widget, as stored, with the dashboard it belongs to.

    ``spec`` is exactly what the create parsed (defaults filled, unknown keys
    stripped), so what a caller reads is what the engine runs. ``dashboard_id``
    and ``dashboard_name`` let a caller holding only a widget id climb to the
    dashboard without a second read. Widgets record no creator.
    """

    dashboard_id: str
    dashboard_name: str
    display_config: Any
    update_time: datetime


class WidgetRef(BaseModel):
    """The identity of the widget a data read answered, with its dashboard.

    ``spec`` is the stored spec the read ran, as ``get_widget`` returns it.
    """

    id: str
    dashboard_id: str
    title: str
    type: str
    dashboard_name: str | None = None
    spec: Any | None = None


class WidgetDataResponse(BaseModel):
    """One saved widget answered for one window.

    The per-widget answer of a dashboard data read, addressed by widget id:
    ``status`` says what happened — ``ok`` carries the engine's columns/rows/
    meta; ``skipped`` is a feed or legacy detector widget (a trace list, not
    an aggregate — read those with ``list_traces`` and the feed's filters);
    ``error`` carries a short reason and no rows when the stored spec no
    longer validates or the engine rejects it — so a broken widget is still a
    200 a script can branch on. One widget has no fan-out to protect, so the
    rows follow ``run_widget_query``: a series comes back whole and every
    other display returns what the engine returns. ``truncated`` is kept for
    parity with the dashboard read and is always false here. ``window`` is
    the window the rows were answered for — the one to name with any figure.
    """

    widget: WidgetRef
    window: QueryWindow
    status: Literal["ok", "skipped", "error"]
    columns: list[str] | None = None
    rows: list[list[Any]] | None = None
    meta: dict[str, Any] | None = None
    truncated: bool = False
    error: str | None = None


class PublicDashboardListResponse(BaseModel):
    """The project's dashboards for the public API.

    Not paginated: a project's dashboard catalog is small and bounded.
    """

    data: list[DashboardListItem]


#: Longest query accepted, in characters. Parsing, validating and rewriting run in
#: this process before any ClickHouse cap applies, and their cost grows with the
#: query: about 0.4 s and 18 MB at 55 KB, 1.8 s at 140 KB. 64 KiB is far past any
#: query a person or an agent writes.
SQL_QUERY_MAX_CHARS = 65_536

#: Most parameters one query may bind.
SQL_MAX_PARAMETERS = 100

#: Longest the whole parameter payload may be once serialised. A count alone
#: bounds nothing: one key can carry a 100 MB string or a deeply nested
#: structure, and every byte is held in this process and sent to ClickHouse.
#: Values stay untyped so a query can still bind an array or a map.
SQL_PARAMETERS_MAX_CHARS = 16_384


class SqlRequest(BaseModel):
    """A public SQL query. The project is never part of this body.

    ``extra="forbid"`` is the point rather than tidiness: scope is resolved from
    the credential, so a body carrying ``project_id`` or a ``scope_*`` key is a
    caller trying to choose a tenant. Forbidding unknown keys turns that into a
    422 instead of a silently ignored field.
    """

    model_config = {"extra": "forbid"}

    query: str = Field(
        min_length=1,
        max_length=SQL_QUERY_MAX_CHARS,
        description="A single read-only SELECT over the public schema",
    )
    parameters: dict[str, Any] | None = Field(
        default=None,
        max_length=SQL_MAX_PARAMETERS,
        description="Values for {name:Type} placeholders in the query",
    )

    @field_validator("parameters")
    @classmethod
    def _bounded_payload(cls, value: dict[str, Any] | None) -> dict[str, Any] | None:
        """Refuse a parameter payload too large to be a set of query values."""
        if value is None:
            return value
        encoded = json.dumps(value, default=str, separators=(",", ":"))
        if len(encoded) > SQL_PARAMETERS_MAX_CHARS:
            raise ValueError(
                f"parameters must serialise to at most {SQL_PARAMETERS_MAX_CHARS} characters"
            )
        return value

    max_rows: int | None = Field(
        default=None,
        ge=1,
        le=1_000_000,
        # Strict, because lax mode coerces JSON `true` to 1, `1.0` to 1 and "5" to
        # 5, so a nonsense cap would execute a query instead of being refused.
        strict=True,
        description="Rows to return, clamped down to the server ceiling",
    )
    start_after: datetime | None = Field(
        default=None,
        description="Earliest start time the query may read, applied to every table it "
        "references. A start bound only; the plan's retention cutoff still applies",
    )


class SqlColumn(BaseModel):
    """One column of a result, named and typed as ClickHouse reported it.

    A result with no rows carries no metadata from the driver, so the service
    asks the server to describe the statement it just ran. Either way the name
    and the type are the server's own, so neither is ever absent.
    """

    name: str
    type: str


class SqlResponse(BaseModel):
    """A completed query, already trimmed to what the caller may receive."""

    columns: list[SqlColumn]
    rows: list[list[Any]]
    row_count: int
    truncated: bool = Field(description="True when more rows matched than were returned")
    elapsed_ms: int


class SqlSchemaColumn(BaseModel):
    """A curated column a caller may select."""

    name: str
    type: str


class SqlSchemaTable(BaseModel):
    """A logical table the gateway exposes."""

    name: str
    columns: list[SqlSchemaColumn]


class SqlSchemaResponse(BaseModel):
    """The curated analytical schema, which is all a caller can query."""

    tables: list[SqlSchemaTable]


class AlertSummary(BaseModel):
    """The alert fields shared by the list and detail reads (Postgres ``alerts``).

    ``threshold`` is stored as a decimal and served as a JSON number.
    ``creator`` is the created-by user's display name (or email), resolved by
    the internal route; it is None when the creating account was deleted.
    """

    id: str
    name: str
    view: str
    measure: str
    aggregation: str
    window: str
    threshold_operator: str
    threshold: float
    status: str
    severity: str
    severity_changed_at: datetime | None
    alerted_at: datetime | None
    last_evaluated_at: datetime | None
    last_error: str | None
    last_error_at: datetime | None
    last_notify_status: str | None
    last_notify_error: str | None
    last_notify_at: datetime | None
    create_time: datetime
    update_time: datetime
    creator: str | None


class AlertFilterItem(BaseModel):
    """A row predicate an alert's measure is evaluated over.

    Mirrors the alert filter vocabulary in the frontend core package: ``op``
    is one of the two alert operators, and ``key`` names the map entry on a
    keyed field (metadata).
    """

    field: str
    key: str | None = None
    op: Literal["=", "contains"]
    # allow_inf_nan=False on the float arm only: a stored non-finite value can
    # never be re-encoded by a strict JSON encoder, so it is malformed upstream.
    value: str | Annotated[float, Field(allow_inf_nan=False)]


class AlertRenotify(BaseModel):
    """How often an alert re-notifies while it stays in the alerting state.

    Kept a single-level object rather than a discriminated union, matching
    the request-side shape. The cross-field rule is enforced by a validator
    instead, so a contradictory stored rule fails the detail read closed
    rather than passing through half-typed.
    """

    mode: Literal["OFF", "EVERY"]
    interval_minutes: int | None = None

    @model_validator(mode="after")
    def _interval_matches_mode(self) -> "AlertRenotify":
        """Require a positive interval for EVERY and forbid one for OFF.

        Returns:
            AlertRenotify: The validated model.

        Raises:
            ValueError: When EVERY has no positive interval or OFF carries one.
        """
        if self.mode == "EVERY":
            if self.interval_minutes is None or self.interval_minutes <= 0:
                raise ValueError("interval_minutes must be a positive integer when mode is EVERY")
        elif self.interval_minutes is not None:
            raise ValueError("interval_minutes is not allowed when mode is OFF")
        return self


class AlertChannels(BaseModel):
    """The notification destinations for a single alert rule."""

    model_config = ConfigDict(extra="forbid")
    slack: bool
    email: Annotated[
        str | None, WithJsonSchema({"type": ["string", "null"], "format": "email"})
    ] = Field(description="One recipient address, or null to turn email off")


class AlertDetail(AlertSummary):
    """One alert with its full rule: the summary plus filters and gap handling."""

    channels: AlertChannels = Field(
        description="Rule destinations. The email address is null for project API keys and demo viewers."
    )
    filters: list[AlertFilterItem]
    renotify: AlertRenotify
    no_data_mode: str


class AlertCapacity(BaseModel):
    """How many alerts the project holds against its per-project cap."""

    used: int
    max: int


class AlertListMeta(PaginationMeta):
    """Pagination plus the project's alert capacity."""

    capacity: AlertCapacity


class PublicAlertListResponse(BaseModel):
    """Paginated list of the project's alerts for the public API."""

    data: list[AlertSummary]
    meta: AlertListMeta


# ── loops ───────────────────────────────────────────────────────────────

# Mirrors LOOP_RUN_STATUSES in frontend/packages/core/src/loops/contracts.ts (parity-tested).
LoopRunStatus = Literal[
    "pending",
    "running",
    "succeeded",
    "quiet",
    "failed",
    "timed_out",
    "skipped_blocked",
    "skipped_paused",
    "skipped_no_traces",
]


class LoopSchedule(BaseModel):
    """When a Loop runs: every N hours, or daily / weekly at an hour in an IANA timezone.

    A field the kind does not use is null. ``weekday`` is 1 for Monday to 7 for Sunday.
    """

    kind: Literal["interval", "daily", "weekly"]
    interval_hours: int | None = None
    hour: int | None = None
    weekday: int | None = None
    timezone: str | None = None


class LoopRunModel(BaseModel):
    """The model a Loop run ran on."""

    model: str | None
    provider: str | None
    source: str | None


class LoopRun(BaseModel):
    """One run of a Loop.

    A ``quiet`` run finished without recording any findings. ``slot_at`` is the
    scheduled time the run was for, null for a manual run. ``trace_reads`` counts
    each time the run read a trace or a session, repeats and failed reads included.
    """

    id: str
    loop_id: str
    seq: int
    trigger: str
    slot_at: datetime | None
    status: LoopRunStatus
    started_at: datetime | None
    finished_at: datetime | None
    summary: str | None
    finding_keys: list[str]
    trace_reads: int
    tool_calls: int | None
    model_used: LoopRunModel | None
    cost_usd: float | None
    error: str | None
    create_time: datetime


class LoopSummary(BaseModel):
    """A Loop with its roll-ups: last run, run count, mean run cost and signal count.

    ``detector_id`` is the Loop's hidden detector; the signals it raises carry it.
    """

    id: str
    name: str
    template: str | None
    schedule: LoopSchedule
    status: str
    dry_run: bool
    model: str | None
    provider: str | None
    source: str | None
    lookback_hours: int
    detector_id: str
    next_run_at: datetime | None
    last_run_at: datetime | None
    failure_streak: int
    create_time: datetime
    update_time: datetime
    last_run: LoopRun | None
    run_count: int
    avg_cost_usd: float | None
    signal_count: int


class LoopDetail(LoopSummary):
    """One Loop with its instructions."""

    instructions: str


class LoopCapacity(BaseModel):
    """How many Loops the project holds against its per-project cap."""

    used: int
    max: int


class LoopListMeta(PaginationMeta):
    """Pagination plus the project's Loop capacity."""

    capacity: LoopCapacity


class PublicLoopListResponse(BaseModel):
    """Paginated list of the project's Loops (oldest first)."""

    data: list[LoopSummary]
    meta: LoopListMeta


class PublicLoopRunListResponse(BaseModel):
    """Paginated list of a Loop's runs (newest first)."""

    data: list[LoopRun]
    meta: PaginationMeta


class LoopMemoryNote(BaseModel):
    """A memory note the project's Loops share. ``loop_id`` is the Loop that last wrote it."""

    id: str
    key: str
    content: str
    loop_id: str | None
    loop_name: str | None
    expires_at: datetime | None
    expired: bool
    updated_by_run_id: str | None
    update_time: datetime


class PublicLoopMemoryResponse(BaseModel):
    """The project's Loop memory notes, newest first."""

    data: list[LoopMemoryNote]


# ── signals ─────────────────────────────────────────────────────────────

# Mirrors SIGNAL_STATUSES in frontend/packages/core/src/ee/signals/constants.ts
# (a parity test reads that file).
SignalStatus = Literal["open", "resolved", "dismissed"]


class SignalSourceDetector(BaseModel):
    """A signal raised by a detector, the one ``detector_id`` names."""

    kind: Literal["detector"]


class SignalSourceLoop(BaseModel):
    """A signal raised by a Loop. ``detector_id`` is then the Loop's own detector,
    not one the detector reads return; the Loop's findings open with their trace."""

    kind: Literal["loop"]
    loop_id: str
    loop_name: str


class SignalSourceDeletedLoop(BaseModel):
    """A signal raised by a Loop that has since been deleted."""

    kind: Literal["deleted_loop"]


# Mirrors SignalSource in frontend/packages/core/src/ee/signals/reads.ts, with
# the public API's snake_case field names.
SignalSource = Annotated[
    SignalSourceDetector | SignalSourceLoop | SignalSourceDeletedLoop,
    Field(discriminator="kind"),
]


class SignalSummary(BaseModel):
    """A signal: a recurring problem that one detector's or Loop's findings are grouped into.

    ``source`` names what raised the signal: a detector, a Loop, or a deleted
    Loop. ``detector_name`` names detectors only and is null for a Loop's
    signal. ``reopen_count`` counts the automatic reopens (a new finding after
    the signal was resolved). ``rca_state`` is the state of the root cause
    analysis of the current opening, null when none ran for it.
    """

    signal_id: str
    detector_id: str
    detector_name: str | None
    source: SignalSource
    title: str
    status: SignalStatus
    hit_count: int
    reopen_count: int
    first_seen_at: datetime
    last_seen_at: datetime
    created_at: datetime
    rca_state: str | None = None


class SignalHit(BaseModel):
    """One trace a signal hit.

    On a detector's signal, ``finding_id`` is the finding the detector produced
    on the trace, read with ``GET /api/v1/public/detectors/findings/{finding_id}``.
    On a Loop's or a deleted Loop's signal it is null: a Loop's findings are not
    detector findings, so the hit opens with its trace,
    ``GET /api/v1/public/traces/{trace_id}``.

    ``trace_start_time`` is when the trace started: the time the hits are sorted
    and bounded on, and the one ``GET /api/v1/public/traces/{trace_id}`` checks
    against the retention window.
    """

    trace_id: str
    finding_id: str | None
    trace_start_time: datetime
    git_ref: str | None = Field(
        None, description="The code version the trace ran (its git_ref); null when it sent none"
    )


class SignalVersion(BaseModel):
    """A signal's hits from one code version, over the signal's whole life.

    ``git_ref`` is the commit SHA or release tag the traces reported, or null for
    the hits whose traces reported none. ``first_seen_at`` and ``last_seen_at``
    are when the detector found those hits.
    """

    git_ref: str | None
    hits: int
    first_seen_at: datetime | None
    last_seen_at: datetime | None


class SignalReopen(BaseModel):
    """The most recent time a new finding reopened a resolved signal.

    ``git_ref`` is the commit SHA or tag of the trace behind that finding, or null
    when the trace sent none. A later finding from another version leaves it
    unchanged until a finding reopens the signal again.
    """

    reopened_at: datetime
    git_ref: str | None


class SignalDetail(SignalSummary):
    """One signal, including when it was resolved, whether it was merged and the
    traces it hit most recently.

    A merged signal is still answered, with ``merged_into_id`` naming the signal
    its findings moved to; lists leave merged signals out. ``recent_hits`` holds
    up to 20 hits, latest trace start first, whose trace started inside the
    plan's retention window, so each ``trace_id`` can be fetched.
    """

    resolved_at: datetime | None
    merged_into_id: str | None
    recent_hits: list[SignalHit]
    versions: list[SignalVersion] = Field(
        default_factory=list,
        description="Hits per code version, the most recently hit first (up to 20)",
    )
    last_reopen: SignalReopen | None = Field(
        None,
        description=(
            "The most recent automatic reopen and the code version that triggered it; "
            "null when no new finding has ever reopened the signal"
        ),
    )


class PublicSignalListResponse(BaseModel):
    """Paginated list of the project's signals for the public API (newest first)."""

    data: list[SignalSummary]
    meta: PaginationMeta


# ── labels ──────────────────────────────────────────────────────────────


class PublicLabel(BaseModel):
    """One label assignment. ``span_id`` is null for a trace label."""

    id: str
    trace_id: str
    span_id: str | None
    value: str
    source: Literal["human", "sdk"] = Field(
        description="`human` for a label a project member applied in TraceRoot, `sdk` for "
        "one sent with a project API key."
    )
    create_time: datetime


class PublicLabelListResponse(BaseModel):
    """A keyset page of label assignments ordered by ``(create_time, id)``."""

    data: list[PublicLabel]
    next_cursor: str | None
