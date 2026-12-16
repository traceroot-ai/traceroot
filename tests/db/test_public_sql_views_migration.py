"""Static contract tests for the public SQL gateway views migration.

These assert the *text* of the EFFECTIVE views — they do not run against a live
ClickHouse (the full live security matrix lives in a separate integration suite).
They guard the curated
projection, the parameterized + DEFINER + dedup shape, and that no forbidden
column is projected.

Migration 012 created both views, and a later migration may replace one of them
(015 replaces the spans view to add ``error_type``, and 018 to take ``trace_ids``;
020 replaces both to check the tenant in the query id).
What is deployed is the last ``CREATE VIEW`` for each view, so that is what is read
here: a check pinned to 012 would keep passing on a definition no server runs any more.

The projection and the row scope are also compared against the public schema
contract in ``rest.services.sql.schema``, which the validator and rewriter are built
from. Those comparisons parse the view bodies with sqlglot rather than matching
strings, so reflowing the DDL cannot break them and a comment quoting a predicate
cannot satisfy them. Without them the views and the contract agree only because both
were written to the same spec, and a change to either side drifts silently.
"""

import re
from pathlib import Path

import pytest
import sqlglot
import sqlglot.expressions as exp

from rest.services.sql.schema import (
    PUBLIC_TABLES,
    TABLE_VIEW_MAP,
    VIEW_EVALUATION_EXCLUSION,
    VIEW_ROW_FILTERS,
)

MIGRATIONS_DIR = Path(__file__).resolve().parents[2] / "backend/db/clickhouse/migrations"

# The migration that created both views. Later migrations redefine a view by DROP +
# CREATE, never in place (see test_existing_views_are_not_replaced_in_place).
MIGRATION = MIGRATIONS_DIR / "012_create_public_sql_views.sql"

# The migration that replaced the spans view to add `error_type`.
ERROR_TYPE_MIGRATION = MIGRATIONS_DIR / "015_add_error_type_to_public_spans_view.sql"

# The migration that replaced the spans view to take the trace IDs a query filters on.
TRACE_IDS_MIGRATION = MIGRATIONS_DIR / "018_add_trace_ids_to_public_spans_view.sql"

# The predicate 018 adds to the spans view: inside the dedup subquery and in both
# evaluation sub-selects.
TRACE_IDS_PREDICATE = "(empty({trace_ids:Array(String)}) OR trace_id IN {trace_ids:Array(String)})"

# The migration that replaced both views to check the tenant in the query id.
TENANT_CHECK_MIGRATION = MIGRATIONS_DIR / "020_check_tenant_in_public_sql_views.sql"

# The scope every project-bound scan in a public view starts with.
PROJECT_SCOPE = "project_id = {project_id:String}"

# The conjunct 020 appends to every project scope: the view argument must be the tenant
# in the query id that tenant_query_id() in rest/services/sql/service.py builds.
TENANT_CHECK = (
    "{project_id:String} = if("
    "match(initialQueryID(), '^.+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),"
    " substring(initialQueryID(), 1, length(initialQueryID()) - 37),"
    " NULL)"
)

# Every contract table paired with the view it rewrites to, for per-view parametrizing.
VIEWS = sorted(TABLE_VIEW_MAP.items())

# Columns that must NEVER appear in the curated projection. `metadata` is absent
# from this list on purpose: it IS curated, but only as the queryable one-level map
# renamed from `metadata_map`. The raw JSON blob behind the physical `metadata`
# column stays unexposed, which test_metadata_comes_from_the_map_not_the_blob checks.
FORBIDDEN_PROJECTED = [
    "project_id",
    "ch_create_time",
    "ch_update_time",
    "input",
    "output",
]


def _sections(path: Path) -> tuple[str, str]:
    """A goose file's Up and Down sections, with ``--`` comment lines stripped (the
    headers quote statements to explain them, and assertions run on real SQL)."""
    up, _, down = path.read_text(encoding="utf-8").partition("-- +goose Down")

    def strip(section: str) -> str:
        return "\n".join(
            line for line in section.splitlines() if not line.lstrip().startswith("--")
        )

    return strip(up), strip(down)


# 012 creates the views with CREATE OR REPLACE; later replacements DROP then CREATE
# (see test_existing_views_are_not_replaced_in_place), so both spellings are read.
CREATE_VIEW = r"CREATE (?:OR REPLACE )?VIEW"


def _create_statement(section: str, view: str) -> str | None:
    """The ``CREATE [OR REPLACE] VIEW`` statement for ``view`` in one goose section, or
    None. No view body puts a semicolon inside a string literal, which this relies on."""
    match = re.search(rf"{CREATE_VIEW} {view}\b.*?;", section, re.DOTALL)
    return match.group(0) if match else None


def _effective_views() -> str:
    """Each view's definition as the last migration to create it leaves it.

    Migrations apply in filename order and each one ends with the view created, so the
    highest-numbered Up section naming a view is the definition a migrated server holds.
    """
    statements = []
    for view in TABLE_VIEW_MAP.values():
        defined = [
            statement
            for path in sorted(MIGRATIONS_DIR.glob("[0-9]*.sql"))
            if (statement := _create_statement(_sections(path)[0], view))
        ]
        assert defined, f"no migration creates {view}"
        statements.append(defined[-1])
    return "\n\n".join(statements)


@pytest.fixture(scope="module")
def text() -> str:
    return _effective_views()


@pytest.fixture(scope="module")
def sql() -> str:
    """The effective views, which carry no comments (count assertions run on real
    SQL, not the explanatory header comment)."""
    return _effective_views()


def _outer_projection(text: str, view: str) -> str:
    """Return the outer SELECT projection (between `AS SELECT` and the `FROM (` wrapper)."""
    block = re.search(
        rf"{CREATE_VIEW}[^\n]*\b{view}\b.*?\bAS\s+SELECT(?P<proj>.*?)\bFROM\s*\(",
        text,
        re.DOTALL | re.IGNORECASE,
    )
    assert block, f"could not locate the projection for view {view}"
    return block.group("proj")


def _view_block(text: str, view: str) -> str:
    """The whole CREATE ... statement for one view, so assertions are per-view.
    File-wide counts cannot tell "both views have it" from "one view has it twice"."""
    match = re.search(rf"{CREATE_VIEW} {view}\b", text)
    assert match, f"no CREATE VIEW for {view}"
    start = match.start()
    following = re.compile(CREATE_VIEW).search(text, start + 1)
    return text[start:] if following is None else text[start : following.start()]


def _view_select(text: str, view: str) -> exp.Select:
    """The body of one view, parsed.

    Comments are dropped before parsing, since the header quotes predicates to explain
    them. Nothing in this migration puts ``--`` inside a string literal.
    """
    up = re.sub(r"--[^\n]*", "", text.split("-- +goose Down")[0])
    match = re.search(
        rf"{CREATE_VIEW} {view}\s+DEFINER\s*=\s*sql_gateway_writer\s+SQL SECURITY DEFINER\s+AS\b"
        r"(?P<body>.*?);",
        up,
        re.DOTALL,
    )
    assert match, f"no migration creates {view} with the writer as its definer"
    tree = sqlglot.parse_one(match.group("body"), read="clickhouse")
    assert isinstance(tree, exp.Select), f"{view} body is not a single SELECT"
    return tree


def _conjuncts(select: exp.Select) -> list[exp.Expression]:
    where = select.args.get("where")
    if where is None:
        return []
    return list(where.this.flatten()) if isinstance(where.this, exp.And) else [where.this]


def _predicate(text: str) -> exp.Expression:
    return sqlglot.parse_one(f"SELECT 1 WHERE {text}", read="clickhouse").args["where"].this


def _and_onto(select: exp.Select, predicate: str) -> None:
    """AND *predicate* onto *select*'s WHERE as its last conjunct, in place."""
    select.set(
        "where",
        exp.Where(this=exp.And(this=select.args["where"].this, expression=_predicate(predicate))),
    )


def _narrow_to_trace_ids(select: exp.Select) -> None:
    """AND 018's trace_ids predicate onto *select*'s WHERE, in place."""
    _and_onto(select, TRACE_IDS_PREDICATE)


def _add_tenant_check(select: exp.Select) -> None:
    """AND 020's tenant check onto *select*'s WHERE, in place."""
    _and_onto(select, TENANT_CHECK)


def _project_scoped_selects(select: exp.Select) -> list[exp.Select]:
    """Every SELECT in a view body whose WHERE binds the project argument: the dedup
    scan and the evaluation sub-selects, today."""
    scope = _predicate(PROJECT_SCOPE)
    return [node for node in select.find_all(exp.Select) if scope in _conjuncts(node)]


def test_migration_exists(text):
    assert text.strip(), "no migration defines the public views"


def test_both_views_created(text):
    assert "spans_public_v1" in text
    assert "traces_public_v1" in text


def test_views_are_parameterized_on_project_id(sql):
    """Six scopes, not two: each view scopes its own rows once, and each of the two
    evaluation sub-selects rebinds the scope because a parameterized view cannot see
    the caller's WHERE clause. Each scope carries the tenant check (020), which names
    the argument once more, and nothing else does."""
    assert sql.count(PROJECT_SCOPE) == 6
    assert sql.count("initialQueryID()") == 6 * 3, "one tenant check per scope"
    assert sql.count("{project_id:String}") == 6 * 2
    for view in ("spans", "traces"):
        assert re.search(rf"FROM {view}\s+WHERE project_id = \{{project_id:String\}}", sql), (
            f"{view} view must scope its own rows"
        )


def test_views_use_sql_security_definer(sql):
    assert len(re.findall(r"SQL SECURITY DEFINER", sql)) == 2


def test_views_set_explicit_scoped_writer_definer(sql):
    # both views must pin the definer to the dedicated scoped writer, not default
    # to whoever applies the migration
    assert len(re.findall(r"DEFINER = sql_gateway_writer SQL SECURITY DEFINER", sql)) == 2


def test_dedup_is_by_logical_id_and_runs_before_the_row_filters(sql):
    """Dedup must resolve the row by its logical id, and must precede the filters.

    FINAL alone is not enough: ReplacingMergeTree collapses only rows sharing the
    whole sort key, and `traces` is keyed on toDate(trace_start_time), so a later
    update landing on another date survives OPTIMIZE FINAL. Verified on 25.2.1,
    where FINAL returned both rows and LIMIT 1 BY trace_id returned the newest.

    Filtering before the dedup is the other half: it lets a row whose newest version
    left customer traffic stay visible through its stale `source = 'user'` version.
    """
    # A span id is unique within its trace, not across a project, so the spans view
    # must dedup on both or it drops one of two traces that reuse a span id.
    assert "LIMIT 1 BY trace_id, span_id" in sql
    assert re.search(r"LIMIT 1 BY trace_id\s*\n", sql), "traces view dedups by trace_id"
    # Counted per view, not across the file: a global count of two is satisfied by one
    # view carrying both clauses while the other picks an arbitrary version.
    for view in ("spans_public_v1", "traces_public_v1"):
        assert "ORDER BY ch_update_time DESC" in _view_block(sql, view), (
            f"{view} does not order its dedup by ch_update_time"
        )
    assert "FINAL" not in sql, "FINAL cannot dedup across the sort key here"

    # The filters live OUTSIDE the dedup subquery, so the dedup sees every version.
    for view, key in (
        ("spans_public_v1", "LIMIT 1 BY trace_id, span_id"),
        ("traces_public_v1", "LIMIT 1 BY trace_id"),
    ):
        block = _view_block(sql, view)
        dedup = block.index(key)
        filt = block.index("WHERE source = 'user'")
        assert dedup < filt, f"{view} filters before it deduplicates"


def test_materialized_columns_are_selected_directly(sql):
    """`metadata_map` is MATERIALIZED, and `SELECT *` omits materialized columns.

    Selecting it through a `SELECT *` subquery makes every query against the view
    fail with UNKNOWN_IDENTIFIER, which is not visible at CREATE time because
    ClickHouse defers body validation for parameterized views.
    """
    assert "SELECT *" not in sql, "a SELECT * wrapper cannot resolve metadata_map"
    assert sql.count("metadata_map AS metadata") == 2
    # named in the inner SELECT too, or the outer reference cannot resolve
    assert sql.count("metadata_map,") == 2


def test_inner_select_provides_every_projected_column(sql):
    """Every column the outer projection names must be produced by the inner SELECT.

    This is the failure that shipped: `metadata_map` is MATERIALIZED so a `SELECT *`
    wrapper omitted it, and naming columns explicitly then dropped the git_source_*
    trio. Both created cleanly and failed on every read with UNKNOWN_IDENTIFIER,
    because ClickHouse defers body validation for parameterized views.
    """
    for view in ("spans_public_v1", "traces_public_v1"):
        # Read off the parsed tree rather than sliced out of the text: locating the
        # inner SELECT by its exact indentation made a reformat of the migration fail
        # this test before it checked any SQL semantics.
        select = _view_select(sql, view)
        inner = select.args["from"].this
        if isinstance(inner, exp.Subquery):
            inner = inner.this
        provided = {e.alias_or_name for e in inner.expressions}
        for projection in select.expressions:
            if not isinstance(projection, exp.Column):
                continue  # computed or renamed, checked by its own test
            assert projection.name in provided, (
                f"{view} projects {projection.name!r} but the inner SELECT does not provide it"
            )


# The range a ClickHouse Date can hold. Bounds outside it wrap during primary-key analysis
# on `toDate(trace_start_time)` and prune parts that match, so both views clamp to it.
DATE_MIN = "toDateTime64('1970-01-01 00:00:00.000', 3)"
# The last millisecond of the last representable day. The next midnight is out of range too,
# and clamping to the day's start would drop that whole day.
DATE_MAX = "toDateTime64('2149-06-06 23:59:59.999', 3)"


def test_time_bounds_are_clamped_to_what_a_date_key_can_hold(sql):
    """An open bound is 1900-01-01, which is outside the Date range. On `traces`, whose
    sort key is `toDate(trace_start_time)`, ClickHouse converted it with wraparound to
    2079-06-07 and pruned every part it could date, so an unbounded query returned 11,968
    of a project's 40,000 rows. Clamping in the view protects every caller, including a
    user who writes a bound before 1970."""
    for view, column in (
        ("spans_public_v1", "span_start_time"),
        ("traces_public_v1", "trace_start_time"),
    ):
        block = _view_block(sql, view)
        assert f"greatest({{start_time:DateTime64(3)}}, {DATE_MIN})" in block, (
            f"{view} passes the lower bound to {column} unclamped"
        )
        assert (
            f"least({{end_time:DateTime64(3)}} - toIntervalMillisecond(1), {DATE_MAX})" in block
        ), f"{view} passes the upper bound to {column} unclamped"


def test_the_clamp_is_tighter_than_the_open_sentinel_on_purpose(sql):
    """The rewriter's open end and the view's clamp are different values, deliberately.

    The rewriter sends ``2299-12-31 23:59:59.999`` when the caller gives no upper bound,
    because a sentinel inside the storable range would hide a row at 2150 from every
    unbounded query. The view then clamps that down to ``2149-06-06 23:59:59.999``,
    because `traces` keys on ``toDate(trace_start_time)`` and a bound the Date type
    cannot hold wraps during key analysis and prunes parts that match: an unbounded
    query returned 11,968 of a project's 40,000 rows before the clamp.

    The cost is recorded here so it stays a decision rather than an accident: a row
    whose timestamp really is after 2149-06-06 is unreachable through the gateway,
    though it stays in storage. Ingest does not range-check timestamps, so such a row
    is storable. Raising the clamp to meet the sentinel would reinstate the pruning
    bug; lowering the sentinel to meet the clamp would hide rows from unbounded
    queries at the rewriter instead. They are meant to differ.
    """
    from rest.services.sql.rewriter import _OPEN_END

    assert _OPEN_END == "2299-12-31 23:59:59.999", (
        "the rewriter's open end moved; the clamp below is what bounds it"
    )
    assert DATE_MAX == "toDateTime64('2149-06-06 23:59:59.999', 3)"
    assert _OPEN_END[:4] > "2149", (
        "the sentinel must sit outside the Date range so the clamp is what truncates, "
        "not the sentinel"
    )
    for view in ("spans_public_v1", "traces_public_v1"):
        assert DATE_MAX in _view_block(sql, view), (
            f"{view} no longer clamps the upper bound to what a Date key can hold"
        )


def test_views_take_a_time_range_on_their_own_time_column(sql):
    """The caller's window has to reach the view body or it cannot prune.

    LIMIT BY blocks predicate pushdown and a parameterized view cannot see the
    caller's WHERE, so without bounds of its own the view reads the whole project
    history whatever window was asked for. The bound sits beside project_id in the
    inner scan, where the sort-key prefix can use it.
    """
    for view, column in (
        ("spans_public_v1", "span_start_time"),
        ("traces_public_v1", "trace_start_time"),
    ):
        block = _view_block(sql, view)
        assert f"{column} >= greatest({{start_time:DateTime64(3)}}, {DATE_MIN})" in block, view
        assert (
            f"{column} <= least({{end_time:DateTime64(3)}} - toIntervalMillisecond(1), {DATE_MAX})"
            in block
        ), view
        bound = block.index("start_time:DateTime64(3)")
        dedup = block.index("LIMIT 1 BY")
        assert bound < dedup, f"{view} applies the bound after deduplicating"


def test_time_range_is_half_open(sql):
    """`>= start_time` and `< end_time`, matching the exclusive `end_before` upper bound.

    The upper side is written `<= end_time - 1 ms`, which is exactly `< end_time` for a
    DateTime64(3) value. The rewrite exists for the open bound: it lets the clamp itself
    be reached, so a row at the last representable millisecond is not dropped.

    The caller has to emit the identical bound. A wider one is not safe either: a row on
    the boundary would enter the deduplication, win it as the newest version, and then be
    removed by the caller's own filter, hiding an older version that was in the window.
    """
    for column in ("span_start_time", "trace_start_time"):
        assert f"{column} >= greatest({{start_time:DateTime64(3)}}, {DATE_MIN})" in sql, column
        assert (
            f"{column} <= least({{end_time:DateTime64(3)}} - toIntervalMillisecond(1), {DATE_MAX})"
            in sql
        ), column
        assert f"{column} <= least({{end_time:DateTime64(3)}}," not in sql, (
            f"{column} uses an inclusive upper bound; the read services treat it as exclusive"
        )


def test_every_direct_view_caller_passes_the_bounds(sql):
    """A declared parameter the caller omits is a hard error, not an unbounded query.

    Adding these placeholders breaks every existing direct call with
    `Code: 456 ... Substitution 'start_time' is not set`, so the checked-in probes have
    to pass explicit open bounds. The spans view also declares `trace_ids` (018), so a
    direct spans call has to pass that too, an empty list for every trace.
    """
    root = MIGRATION.parents[4]
    scripts = root / "scripts"
    assert scripts.is_dir(), f"expected {scripts} to exist; this check scans nothing otherwise"
    offenders = []
    for path in scripts.rglob("*.sh"):
        for num, line in enumerate(path.read_text().splitlines(), 1):
            # Match the call shape, not the view name: one probe builds the name from a
            # shell variable, and keying on `_public_v1(` missed it entirely.
            if "(project_id=" in line.replace(" ", "") and "start_time" not in line:
                offenders.append(f"{path.name}:{num}")
            # Only where the spans view is named outright. A call that builds the name
            # from a variable cannot be told apart from a traces call here.
            if "spans_public_v1(" in line.replace(" ", "") and "trace_ids" not in line:
                offenders.append(f"{path.name}:{num}")
    assert not offenders, (
        "these call the views without the required arguments and would fail with Code 456: "
        + ", ".join(offenders)
    )


def test_evaluation_subselects_are_never_time_bounded(sql):
    """Bounding the exclusion sub-selects puts evaluation rows in the public view.

    The exclusion tests trace membership over every version. A trace whose flagged
    span falls outside the caller's window would stop being found, so its in-window
    spans would stop being excluded. Reproduced: with the bound copied into the
    sub-selects, a span whose sibling was flagged eight months earlier is returned.
    """
    for view in ("spans_public_v1", "traces_public_v1"):
        block = _view_block(sql, view)
        exclusion = block[block.index("trace_id NOT IN (") :]
        for bound in ("start_time", "end_time"):
            assert bound not in exclusion, (
                f"{view} bounds its evaluation sub-select by {bound}, which lets an "
                "evaluation trace flagged outside the window through"
            )


def test_duration_ms_is_computed(text):
    assert "dateDiff('millisecond', span_start_time, span_end_time) AS duration_ms" in text


def test_goose_up_and_down():
    """Of the migration that creates the views; a replacement's Down restores the
    previous body instead of dropping, which
    test_error_type_migration_replaces_the_spans_view_and_down_restores_it covers."""
    created = MIGRATION.read_text(encoding="utf-8")
    assert "-- +goose Up" in created
    assert "-- +goose Down" in created
    assert "DROP VIEW IF EXISTS spans_public_v1" in created
    assert "DROP VIEW IF EXISTS traces_public_v1" in created


def test_existing_views_are_not_replaced_in_place():
    """CREATE OR REPLACE on a view that already exists swaps its metadata file with
    renameat2(RENAME_EXCHANGE), which EFS does not support, so the migration fails on
    the deployed ClickHouse while passing on local disk. A migration that redefines a
    view an earlier one created must DROP VIEW IF EXISTS and then CREATE VIEW, and the
    DROP is required too: a plain CREATE VIEW on an existing view fails everywhere with
    TABLE_ALREADY_EXISTS."""
    created: set[str] = set()
    for path in sorted(MIGRATIONS_DIR.glob("[0-9]*.sql")):
        up, down = _sections(path)
        for view in TABLE_VIEW_MAP.values():
            for section in (up, down):
                if view in created:
                    assert not re.search(rf"CREATE OR REPLACE VIEW {view}\b", section), (
                        f"{path.name} replaces {view} in place; use DROP VIEW IF EXISTS + CREATE VIEW"
                    )
                    create = re.search(rf"CREATE VIEW {view}\b", section)
                    if create:
                        drop = re.search(rf"DROP VIEW IF EXISTS {view}\s*;", section)
                        assert drop and drop.start() < create.start(), (
                            f"{path.name} creates {view} without dropping it first; "
                            "CREATE VIEW on an existing view fails with TABLE_ALREADY_EXISTS"
                        )
            if _create_statement(up, view):
                created.add(view)


def test_error_type_migration_replaces_the_spans_view_and_down_restores_it():
    """015 restates the spans view to add one column. Its Down has to put back exactly
    what 012 created, definer clause included: a rollback that leaves the view without
    its DEFINER makes it invoker-security, and the read-only account holds no grant on
    the physical tables, so every gateway query would then fail."""
    up, down = _sections(ERROR_TYPE_MIGRATION)
    created, _ = _sections(MIGRATION)
    view = TABLE_VIEW_MAP["spans"]

    replaced = _create_statement(up, view)
    restored = _create_statement(down, view)
    assert replaced, "015 Up must replace the spans view"
    assert restored, "015 Down must restore the spans view, not drop it"

    # Named writer, not just any definer: the parser below accepts any account, and a
    # rollback that hands the view to another one breaks the scoped-writer contract.
    for statement in (replaced, restored):
        assert re.search(r"DEFINER\s*=\s*sql_gateway_writer\s+SQL SECURITY DEFINER", statement), (
            "015 must keep sql_gateway_writer as the spans view definer, in Up and in Down"
        )

    original = _view_select(_create_statement(created, view), view)
    assert _view_select(restored, view) == original, "015 Down is not the 012 spans view"

    # Up differs from 012 by the one column and nothing else.
    added = _view_select(replaced, view)
    assert [e.alias_or_name for e in added.expressions] == [
        *[e.alias_or_name for e in original.expressions],
        "error_type",
    ]
    assert added.args["where"] == original.args["where"]

    # The traces view is not this migration's to change, in either direction.
    for section in (up, down):
        assert TABLE_VIEW_MAP["traces"] not in section


def test_trace_ids_migration_narrows_the_spans_view_scans_and_down_restores_it():
    """018 adds one predicate to the spans view, in three places, and nothing else.

    Inside the dedup subquery it sits beside the project and time bounds, so the sort
    key can prune on it. That is exact only because the dedup key contains `trace_id`:
    every version of a span shares its trace, so filtering on it first cannot change
    which version wins. Anything else moved inside would, which is why the rest of the
    body has to be 015's exactly.

    It is also in both evaluation sub-selects, so they prune too. That is exact because
    every row the view returns already carries one of the listed IDs, and a trace's
    membership in the exclusion set does not depend on the other traces in it. Down
    puts back 015's view, definer clause included.
    """
    up, down = _sections(TRACE_IDS_MIGRATION)
    previous, _ = _sections(ERROR_TYPE_MIGRATION)
    view = TABLE_VIEW_MAP["spans"]

    replaced = _create_statement(up, view)
    restored = _create_statement(down, view)
    assert replaced, "018 Up must replace the spans view"
    assert restored, "018 Down must restore the spans view, not drop it"
    for statement in (replaced, restored):
        assert re.search(r"DEFINER\s*=\s*sql_gateway_writer\s+SQL SECURITY DEFINER", statement), (
            "018 must keep sql_gateway_writer as the spans view definer, in Up and in Down"
        )

    original = _view_select(_create_statement(previous, view), view)
    assert _view_select(restored, view) == original, "018 Down is not the 015 spans view"

    expected = original.copy()
    _narrow_to_trace_ids(expected.args["from"].this.this)
    exclusions = list(expected.args["where"].find_all(exp.Select))
    assert len(exclusions) == 2, "015's spans view has two evaluation sub-selects"
    for exclusion in exclusions:
        _narrow_to_trace_ids(exclusion)
    assert _view_select(replaced, view) == expected, (
        "018 Up must be 015's spans view plus the trace_ids predicate inside the dedup and"
        " in both evaluation sub-selects"
    )
    assert f"\n      AND {TRACE_IDS_PREDICATE}\n    ORDER BY ch_update_time DESC\n" in replaced
    assert replaced.index("{trace_ids:Array(String)}") < replaced.index("LIMIT 1 BY")

    # The traces view is not this migration's to change, in either direction.
    for section in (up, down):
        assert TABLE_VIEW_MAP["traces"] not in section


def test_tenant_check_migration_adds_the_check_to_every_scope_and_down_restores_it():
    """020 appends one conjunct to each of the three project scopes in each view, and
    changes nothing else: spans is 018's view and traces is 012's. Down puts both back,
    definer clause included."""
    up, down = _sections(TENANT_CHECK_MIGRATION)
    previous = {
        TABLE_VIEW_MAP["spans"]: _sections(TRACE_IDS_MIGRATION)[0],
        TABLE_VIEW_MAP["traces"]: _sections(MIGRATION)[0],
    }
    for view, section in previous.items():
        replaced = _create_statement(up, view)
        restored = _create_statement(down, view)
        assert replaced, f"020 Up must replace {view}"
        assert restored, f"020 Down must restore {view}, not drop it"
        for statement in (replaced, restored):
            assert re.search(
                r"DEFINER\s*=\s*sql_gateway_writer\s+SQL SECURITY DEFINER", statement
            ), f"020 must keep sql_gateway_writer as the {view} definer, in Up and in Down"

        original = _view_select(_create_statement(section, view), view)
        assert _view_select(restored, view) == original, f"020 Down does not restore {view}"

        expected = original.copy()
        scopes = _project_scoped_selects(expected)
        assert len(scopes) == 3, f"{view} has a dedup scan and two evaluation sub-selects"
        for scope in scopes:
            _add_tenant_check(scope)
        assert _view_select(replaced, view) == expected, (
            f"020 Up must be the previous {view} plus the tenant check on every project scope"
        )
        assert "initialQueryID()" not in restored


def _public_views() -> list[str]:
    """Every view any migration creates under a ``_public_`` name, so a new public view
    is checked here the day it is added, whether or not the contract maps it yet."""
    names = set()
    for path in MIGRATIONS_DIR.glob("[0-9]*.sql"):
        names.update(re.findall(rf"{CREATE_VIEW} (\w*_public_\w*)", _sections(path)[0]))
    return sorted(names)


def test_public_views_include_the_contract_views():
    assert set(TABLE_VIEW_MAP.values()) <= set(_public_views())


@pytest.mark.parametrize("view", _public_views())
def test_every_project_scope_in_a_public_view_carries_the_tenant_check(view):
    """The backstop against a validator defect lives in the views, so it covers only
    the scans that carry it: a public view, or one scope inside it, written without
    the check would answer for any project the SQL names. The scope stays the first
    conjunct, bare, so the primary key prunes on it, and the check is the last.

    Read off the effective definition, the last migration to create the view. The
    integration suite asserts the same of the views a migrated server holds."""
    defined = [
        statement
        for path in sorted(MIGRATIONS_DIR.glob("[0-9]*.sql"))
        if (statement := _create_statement(_sections(path)[0], view))
    ]
    select = _view_select(defined[-1], view)
    scopes = _project_scoped_selects(select)
    assert scopes, f"{view} binds no project scope"
    check = _predicate(TENANT_CHECK)
    for scope in scopes:
        conjuncts = _conjuncts(scope)
        assert conjuncts[0] == _predicate(PROJECT_SCOPE), (
            f"{view} has a scan whose first conjunct is not the bare project scope"
        )
        assert conjuncts[-1] == check, f"{view} has a project scope without the tenant check"
    # Only the scopes name the argument, each once for the scope and once in the check.
    assert defined[-1].count("{project_id:String}") == 2 * len(scopes)


@pytest.mark.parametrize("table,view", VIEWS)
def test_view_projects_exactly_the_contract_columns(text, table, view):
    """Exact and in contract order. A curated column added to the contract or to the
    view alone fails here, which a presence check per listed column cannot see."""
    projected = [e.alias_or_name for e in _view_select(text, view).expressions]
    assert projected == [c.name for c in PUBLIC_TABLES[table].columns]


@pytest.mark.parametrize("table,view", VIEWS)
def test_view_projection_reads_no_forbidden_column(text, table, view):
    """Checked on what the projection reads, not on its output names, so aliasing a
    forbidden column to a curated name does not get it through."""
    read = {c.name for e in _view_select(text, view).expressions for c in e.find_all(exp.Column)}
    assert not read & set(FORBIDDEN_PROJECTED), f"{view} projects {read & set(FORBIDDEN_PROJECTED)}"


def test_metadata_comes_from_the_map_not_the_blob(text):
    """The curated column is the queryable map; the raw JSON document stays hidden."""
    for view in ("spans_public_v1", "traces_public_v1"):
        proj = _outer_projection(text, view)
        assert "metadata_map AS metadata" in proj, f"{view} must rename the map"
        # no bare `metadata` selection, which would be the physical JSON blob
        without_rename = proj.replace("metadata_map AS metadata", "")
        assert not re.search(r"\bmetadata\b", without_rename), (
            f"{view} projects the raw metadata blob"
        )


def test_views_return_customer_traffic_only(text):
    """Names the value that IS customer traffic, so a marker added later is excluded
    the day it appears rather than needing this list updated. Asserted per view: a
    file-wide count passes when one view has both filters and the other has none."""
    for view in ("spans_public_v1", "traces_public_v1"):
        assert "source = 'user'" in _view_block(text, view), (
            f"{view} must filter to customer traffic"
        )


def test_views_exclude_evaluation_traces_by_trace_membership(text):
    """Not a per-row is_evaluation = 0: ingest makes the flag monotonic only within a
    batch, and child spans of an evaluation trace are stored as 0 regardless."""
    for view in ("spans_public_v1", "traces_public_v1"):
        block = _view_block(text, view)
        assert "trace_id NOT IN (" in block, f"{view} must exclude evaluation traces"
        # both physical tables are consulted -- a trace flagged only on spans still counts
        for table in ("traces", "spans"):
            assert re.search(
                rf"FROM {table}\s+WHERE project_id = \{{project_id:String\}} AND is_evaluation = 1",
                block,
            ), f"{view} must consult {table} for the evaluation set"
        assert "UNION DISTINCT" in block, f"{view} must union both evaluation sources"
        # scoped to the view bodies: the header comment names this form to explain
        # why it is NOT used, and matching that would be a false failure
        assert not re.search(r"is_evaluation\s*=\s*0", block), (
            f"{view} uses a per-row is_evaluation = 0, which leaks; use trace membership"
        )


def test_evaluation_subselect_repeats_the_project_scope(text):
    """A parameterized view cannot see the caller's WHERE, so the sub-select must
    bind the project itself or it would scan every tenant's traces."""
    for view in ("spans_public_v1", "traces_public_v1"):
        block = _view_block(text, view)
        excl = re.search(r"trace_id NOT IN \((.*?)\n\s*\)", block, re.DOTALL)
        assert excl, f"could not locate the evaluation exclusion in {view}"
        assert excl.group(1).count("project_id = {project_id:String}") == 2, (
            f"each evaluation sub-select in {view} must be project-scoped"
        )


@pytest.mark.parametrize("table,view", VIEWS)
def test_view_applies_the_contract_row_filters_to_the_deduped_row(text, table, view):
    """Each contract row filter is a conjunct of the OUTER WHERE, and never of the inner
    scan. A per-row predicate is a statement about current state, so applying it to raw
    versions lets a stale version answer for a row that no longer qualifies."""
    select = _view_select(text, view)
    inner = select.args["from"].this
    assert isinstance(inner, exp.Subquery), f"{view} no longer deduplicates in a subquery"
    for rule in VIEW_ROW_FILTERS:
        predicate = _predicate(rule)
        assert predicate in _conjuncts(select), f"{view} does not apply {rule!r}"
        assert predicate not in _conjuncts(inner.this), f"{view} applies {rule!r} before the dedup"


@pytest.mark.parametrize("table,view", VIEWS)
def test_view_applies_the_contract_evaluation_exclusion(text, table, view):
    """The exclusion is compared as a whole expression, so both halves of the union, the
    project scope inside each, and the membership shape all have to match the contract.
    The spans view also narrows both halves to the trace IDs a query names (018)."""
    exclusion = _predicate(VIEW_EVALUATION_EXCLUSION)
    for half in exclusion.find_all(exp.Select):
        if view == TABLE_VIEW_MAP["spans"]:
            _narrow_to_trace_ids(half)
        # The contract states the scope; 020 adds the tenant check after it in the view.
        _add_tenant_check(half)
    assert exclusion in _conjuncts(_view_select(text, view)), (
        f"{view} does not apply the contract's evaluation exclusion"
    )
