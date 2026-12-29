"""Tests for the project-scoped AST rewriter + post-rewrite verification (Layer 2 + 3).

TDD: these tests were written before the implementation so they all fail first.

Design under test
-----------------
``scope_and_render(sql, project_id) -> (rendered_sql, bind_map)``

* Layer 2 — rewrites every whitelisted ``exp.Table`` to its parameterised curated
  view, preserving user-supplied aliases.
* Layer 3 — post-rewrite AST verification: fail closed if any whitelisted table
  survived un-rewritten.

Key sqlglot empirical findings (confirmed before writing tests)
---------------------------------------------------------------
* ``{scope_project_id:String}`` parses/renders as
  ``Placeholder(this=Var(this='scope_project_id'), kind=DataType(TEXT))``.
  sqlglot renders it as ``{scope_project_id: String}`` (note the space after the
  colon) when using the ClickHouse dialect.
* A parameterised view call, e.g.
  ``spans_public_v1(project_id = {scope_project_id:String}) AS spans``, is
  represented as ``Table(this=Anonymous(this='spans_public_v1', ...), alias=...)``.
  ``table.name`` is ``''`` (empty, because ``this`` is ``Anonymous`` not
  ``Identifier``); ``table.alias`` is the alias string.
* ``tree.transform`` visits ``Table`` nodes inside JOINs, CTE bodies, subqueries,
  and both ``UNION``/``UNION ALL`` arms.
* ARRAY JOIN right-hand sides do NOT produce ``exp.Table`` nodes; they are
  ``Alias(Column(...))`` or ``Column(...)`` inside a ``Join``.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest
import sqlglot.expressions as exp

from rest.services.sql import rewriter as rewriter_mod
from rest.services.sql.errors import SqlValidationError
from rest.services.sql.rewriter import PROJECT_ID_RE, USE_BOUND_PARAM, scope_and_render

# A safe project_id used as the fixture value throughout.
PID = "acme_corp:proj.123-abc"


# ---------------------------------------------------------------------------
# Helper: assert that a string appears in the rendered SQL (modulo whitespace
# within the placeholder; sqlglot adds a space after the colon).
# ---------------------------------------------------------------------------
def _has_placeholder(sql: str) -> bool:
    """Return True if the ClickHouse bound-parameter placeholder is present."""
    return "scope_project_id" in sql


# ---------------------------------------------------------------------------
# Comments are not part of the rendered query. The checks above run on the
# parsed tree, and a comment isn't in that tree, so ClickHouse must receive
# exactly the query without them.
# ---------------------------------------------------------------------------
class TestCommentsAreNotRendered:
    @pytest.mark.parametrize(
        ("query", "without_comments"),
        [
            ("-- note\nSELECT 1", "SELECT 1"),
            ("/* note */ SELECT 1", "SELECT 1"),
            ("SELECT 1 -- note\n", "SELECT 1"),
            ("SELECT 1 /* note */", "SELECT 1"),
            (
                "SELECT count() /* a */ FROM spans -- b\nWHERE 1 = 1",
                "SELECT count() FROM spans WHERE 1 = 1",
            ),
        ],
    )
    def test_a_query_renders_as_it_would_without_its_comments(
        self, query: str, without_comments: str
    ) -> None:
        rendered, binds = scope_and_render(query, PID)
        assert (rendered, binds) == scope_and_render(without_comments, PID)
        assert "note" not in rendered
        assert "--" not in rendered
        assert "/*" not in rendered

    def test_the_query_after_a_comment_is_still_scoped(self) -> None:
        rendered, binds = scope_and_render("-- note\nSELECT count() FROM spans", PID)
        assert "note" not in rendered
        assert "spans_public_v1(" in rendered
        assert binds == {"scope_project_id": PID}

    def test_comment_markers_inside_a_string_are_kept(self) -> None:
        rendered, _ = scope_and_render("SELECT '-- a /* b */' AS a", PID)
        assert rendered == "SELECT '-- a /* b */' AS a"


# ---------------------------------------------------------------------------
# 1.  Simple single-table rewrite — bound-parameter path
# ---------------------------------------------------------------------------
class TestSimpleRewrite:
    def test_sql_references_curated_view(self) -> None:
        rendered, _ = scope_and_render("SELECT count() FROM spans", PID)
        assert "spans_public_v1" in rendered

    def test_placeholder_present_in_sql(self) -> None:
        rendered, _ = scope_and_render("SELECT count() FROM spans", PID)
        assert _has_placeholder(rendered)

    def test_bind_map_contains_project_id(self) -> None:
        _, bind_map = scope_and_render("SELECT count() FROM spans", PID)
        assert bind_map == {"scope_project_id": PID}

    def test_pid_value_absent_from_sql(self) -> None:
        rendered, _ = scope_and_render("SELECT count() FROM spans", PID)
        assert PID not in rendered

    def test_bind_map_key_is_exactly_scope_project_id(self) -> None:
        _, bind_map = scope_and_render("SELECT count() FROM spans", PID)
        assert set(bind_map.keys()) == {"scope_project_id"}

    def test_return_type_is_tuple_of_str_and_dict(self) -> None:
        result = scope_and_render("SELECT count() FROM spans", PID)
        assert isinstance(result, tuple) and len(result) == 2
        sql, bmap = result
        assert isinstance(sql, str)
        assert isinstance(bmap, dict)


# ---------------------------------------------------------------------------
# 2.  Both tables + aliases preserved
# ---------------------------------------------------------------------------
class TestJoinBothTablesWithAliases:
    SQL = "SELECT s.span_id FROM spans s JOIN traces t ON s.trace_id = t.trace_id"

    def test_spans_view_present(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        assert "spans_public_v1" in rendered

    def test_traces_view_present(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        assert "traces_public_v1" in rendered

    def test_alias_s_preserved(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        # Up to the next token: a dropped alias renders `AS spans`, which starts
        # with `AS s` and would satisfy a prefix match.
        assert "AS s JOIN" in rendered

    def test_alias_t_preserved(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        # `AS traces` would satisfy a prefix match the same way.
        assert "AS t ON" in rendered

    def test_pid_absent(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        assert PID not in rendered


# ---------------------------------------------------------------------------
# 3.  Un-aliased table keeps AS <tablename>
# ---------------------------------------------------------------------------
class TestUnaliasedTableKeepsDefaultAlias:
    def test_spans_keeps_as_spans(self) -> None:
        rendered, _ = scope_and_render("SELECT count() FROM spans", PID)
        assert "AS spans" in rendered

    def test_traces_keeps_as_traces(self) -> None:
        rendered, _ = scope_and_render("SELECT count() FROM traces", PID)
        assert "AS traces" in rendered

    def test_a_mixed_case_table_is_aliased_canonically(self) -> None:
        # Layer 1 matches a table name case-insensitively, so a mixed-case name
        # reaches here and rewrites like any other. The caller's spelling does
        # not survive: the default alias is the canonical name, which is what
        # makes the unqualified columns of the projection resolve on a server
        # whose identifiers are case-sensitive.
        rendered, _ = scope_and_render("SELECT span_id FROM SPANS", PID)
        assert "spans_public_v1" in rendered
        assert "AS spans" in rendered
        assert "SPANS" not in rendered


# ---------------------------------------------------------------------------
# 4.  CTE body is rewritten; CTE alias reference is NOT rewritten
# ---------------------------------------------------------------------------
class TestCteBodyRewrittenAliasNot:
    SQL = (
        "WITH x AS (SELECT trace_id FROM traces) "
        "SELECT count() FROM x WHERE trace_id IN (SELECT trace_id FROM spans)"
    )

    def test_traces_view_in_cte_body(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        assert "traces_public_v1" in rendered

    def test_spans_view_in_subquery(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        assert "spans_public_v1" in rendered

    def test_no_x_public_v1_in_sql(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        assert "x_public_v1" not in rendered

    def test_cte_alias_x_appears_in_from(self) -> None:
        # The outer FROM x must remain a reference to the CTE alias, not a view call.
        rendered, _ = scope_and_render(self.SQL, PID)
        # Assert the FROM specifically, up to the next token. A bare `" x "` also
        # matches the `WITH x AS` definition, and `FROM x` alone matches a rewritten
        # `FROM x_public_v1`, so neither would catch the outer reference changing.
        assert "FROM x WHERE" in rendered


# ---------------------------------------------------------------------------
# 5.  Subquery table is rewritten
# ---------------------------------------------------------------------------
class TestSubqueryTableRewritten:
    def test_traces_view_in_subquery(self) -> None:
        sql = "SELECT trace_id FROM (SELECT trace_id FROM traces) s"
        rendered, _ = scope_and_render(sql, PID)
        assert "traces_public_v1" in rendered

    def test_pid_absent_from_subquery_rewrite(self) -> None:
        sql = "SELECT trace_id FROM (SELECT trace_id FROM traces) s"
        rendered, _ = scope_and_render(sql, PID)
        assert PID not in rendered


# ---------------------------------------------------------------------------
# 6.  UNION ALL — both arms rewritten
# ---------------------------------------------------------------------------
class TestUnionAllBothArmsRewritten:
    SQL = "SELECT span_id FROM spans UNION ALL SELECT span_id FROM spans"

    def test_two_occurrences_of_spans_public_v1(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        assert rendered.count("spans_public_v1") == 2

    def test_two_placeholders_in_sql(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        # Both arms injected a placeholder
        assert rendered.count("scope_project_id") == 2

    def test_pid_absent(self) -> None:
        rendered, _ = scope_and_render(self.SQL, PID)
        assert PID not in rendered


# ---------------------------------------------------------------------------
# 7.  Literal fallback path (USE_BOUND_PARAM = False)
# ---------------------------------------------------------------------------
class TestLiteralFallback:
    SAFE_PID = "safe_project_42"

    def test_safe_pid_embedded_in_sql(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(rewriter_mod, "USE_BOUND_PARAM", False)
        rendered, _ = scope_and_render("SELECT count() FROM spans", self.SAFE_PID)
        assert self.SAFE_PID in rendered

    def test_bind_map_empty_in_literal_mode(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(rewriter_mod, "USE_BOUND_PARAM", False)
        _, bind_map = scope_and_render("SELECT count() FROM spans", self.SAFE_PID)
        assert bind_map == {}

    def test_placeholder_absent_in_literal_mode(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(rewriter_mod, "USE_BOUND_PARAM", False)
        rendered, _ = scope_and_render("SELECT count() FROM spans", self.SAFE_PID)
        assert "scope_project_id" not in rendered

    def test_unsafe_pid_with_quote_raises(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(rewriter_mod, "USE_BOUND_PARAM", False)
        bad_pid = "'; DROP TABLE spans;--"
        with pytest.raises(SqlValidationError):
            scope_and_render("SELECT count() FROM spans", bad_pid)

    def test_unsafe_pid_with_semicolon_raises(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(rewriter_mod, "USE_BOUND_PARAM", False)
        with pytest.raises(SqlValidationError):
            scope_and_render("SELECT count() FROM spans", "proj;evil")

    def test_unsafe_pid_with_whitespace_raises(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(rewriter_mod, "USE_BOUND_PARAM", False)
        with pytest.raises(SqlValidationError):
            scope_and_render("SELECT count() FROM spans", "proj id")

    def test_empty_pid_raises(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(rewriter_mod, "USE_BOUND_PARAM", False)
        with pytest.raises(SqlValidationError):
            scope_and_render("SELECT count() FROM spans", "")

    def test_pid_embedded_only_via_literal_not_fstring(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """The literal must be SQL-escaped, not raw-injected via f-string."""
        monkeypatch.setattr(rewriter_mod, "USE_BOUND_PARAM", False)
        # A safe pid that, if injected raw, might look like SQL
        safe = "abc123"
        rendered, _ = scope_and_render("SELECT count() FROM spans", safe)
        # The pid must appear SQL-string-quoted ('abc123'), never bare. The
        # earlier `or safe in rendered` fallback made this vacuous (a quoted
        # literal always contains the bare substring), so it is removed.
        assert f"'{safe}'" in rendered


# ---------------------------------------------------------------------------
# 8.  Invalid queries are still rejected (validator pass-through)
# ---------------------------------------------------------------------------
class TestInvalidQueriesStillRejected:
    def test_drop_table_raises(self) -> None:
        with pytest.raises(SqlValidationError):
            scope_and_render("DROP TABLE spans", PID)

    def test_sleep_raises(self) -> None:
        with pytest.raises(SqlValidationError):
            scope_and_render("SELECT sleep(10)", PID)

    def test_unknown_table_raises(self) -> None:
        with pytest.raises(SqlValidationError):
            scope_and_render("SELECT * FROM users", PID)

    def test_empty_sql_raises(self) -> None:
        with pytest.raises(SqlValidationError):
            scope_and_render("", PID)


# ---------------------------------------------------------------------------
# 9.  Layer-3 fail-closed: monkeypatch _rewrite_table to be a no-op
# ---------------------------------------------------------------------------
class TestLayer3FailClosed:
    def test_skipped_rewrite_raises_sql_validation_error(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """If _rewrite_table is patched to a no-op, post-rewrite verification
        must detect the surviving un-rewritten table and raise SqlValidationError."""

        def _noop(
            node: exp.Table,
            cte_aliases: set,
            param_value: exp.Expression,
            bounds: dict | None = None,
            floor: exp.Expression | None = None,
        ) -> exp.Expression:
            return node  # deliberately skip the rewrite

        monkeypatch.setattr(rewriter_mod, "_rewrite_table", _noop)
        with pytest.raises(SqlValidationError):
            scope_and_render("SELECT count() FROM spans", PID)

    def test_skipped_rewrite_on_traces_raises(self, monkeypatch: pytest.MonkeyPatch) -> None:
        def _noop(
            node: exp.Table,
            cte_aliases: set,
            param_value: exp.Expression,
            bounds: dict | None = None,
            floor: exp.Expression | None = None,
        ) -> exp.Expression:
            return node

        monkeypatch.setattr(rewriter_mod, "_rewrite_table", _noop)
        with pytest.raises(SqlValidationError):
            scope_and_render("SELECT count() FROM traces", PID)


# ---------------------------------------------------------------------------
# 10. ARRAY JOIN column is not rewritten to a *_public_v1 reference
# ---------------------------------------------------------------------------
class TestArrayJoinNotRewritten:
    def test_array_join_col_not_rewritten(self) -> None:
        """An ARRAY JOIN operand is a column/alias, not a Table node — it must
        not be rewritten to a curated view call."""
        # spans is the only real table; ARRAY JOIN arr is a column reference.
        sql = "SELECT span_id FROM spans ARRAY JOIN arr"
        rendered, _ = scope_and_render(sql, PID)
        # spans must be rewritten
        assert "spans_public_v1" in rendered
        # arr must NOT be treated as a table to rewrite
        assert "arr_public_v1" not in rendered


# ---------------------------------------------------------------------------
# 11. Module-level constant shape tests
# ---------------------------------------------------------------------------
class TestModuleConstants:
    def test_use_bound_param_is_true_by_default(self) -> None:
        assert USE_BOUND_PARAM is True

    def test_project_id_re_accepts_safe_ids(self) -> None:
        safe_ids = ["proj123", "acme_corp:proj.123-abc", "A1.B2_C3:d4-e5"]
        for pid in safe_ids:
            assert PROJECT_ID_RE.fullmatch(pid), f"Should match: {pid!r}"

    def test_project_id_re_rejects_unsafe_ids(self) -> None:
        unsafe_ids = ["", "proj id", "proj;evil", "'; DROP TABLE", "proj\n", "proj\t"]
        for pid in unsafe_ids:
            assert not PROJECT_ID_RE.fullmatch(pid), f"Should not match: {pid!r}"


# ---------------------------------------------------------------------------
# Alias-quoting preservation (P2 regression)
# ---------------------------------------------------------------------------
def test_quoted_table_alias_with_space_is_preserved() -> None:
    """A table alias requiring quotes (contains a space) must stay quoted after
    rewrite; emitting it bare would produce invalid SQL."""
    import sqlglot

    sql, _ = scope_and_render("SELECT `weird alias`.span_id FROM spans AS `weird alias`", PID)
    assert 'AS "weird alias"' in sql
    # the rewritten SQL must still parse cleanly (no bare `AS weird alias`)
    sqlglot.parse_one(sql, read="clickhouse")


def test_reserved_word_table_alias_is_preserved() -> None:
    """A reserved-word alias must remain quoted after rewrite."""
    import sqlglot

    sql, _ = scope_and_render("SELECT `select`.span_id FROM spans AS `select`", PID)
    assert 'AS "select"' in sql
    sqlglot.parse_one(sql, read="clickhouse")


def test_unquoted_alias_stays_unquoted() -> None:
    """A plain alias is not gratuitously quoted."""
    sql, _ = scope_and_render("SELECT t.span_id FROM spans AS t", PID)
    assert "AS t" in sql
    assert 'AS "t"' not in sql


# ---------------------------------------------------------------------------
# Follow-up hardening (PR #1356): reparse, CTE-shadow, explicit placeholder
# ---------------------------------------------------------------------------
REPARSE_CASES = [
    "SELECT count() FROM spans",
    "SELECT s.span_id FROM spans s JOIN traces t ON s.trace_id = t.trace_id",
    "WITH x AS (SELECT trace_id FROM traces) "
    "SELECT count() FROM x WHERE trace_id IN (SELECT trace_id FROM spans)",
    "SELECT trace_id FROM (SELECT trace_id FROM traces) s",
    "SELECT span_id FROM spans UNION ALL SELECT span_id FROM spans",
    "SELECT count() FROM spans WHERE trace_id IN ('a', 'b')",
]


@pytest.mark.parametrize("sql", REPARSE_CASES)
def test_rendered_sql_reparses_under_clickhouse_dialect(sql: str) -> None:
    """Every representative rewrite must produce valid ClickHouse SQL that
    round-trips through the sqlglot parser (no malformed output)."""
    import sqlglot

    out, _ = scope_and_render(sql, PID)
    sqlglot.parse_one(out, read="clickhouse")  # must not raise


def test_cte_shadow_is_rejected_through_scope_and_render() -> None:
    """A CTE shadowing a public table is rejected by the validator; that
    rejection must propagate through scope_and_render (no rewrite is rendered)."""
    with pytest.raises(SqlValidationError):
        scope_and_render("WITH spans AS (SELECT 1 AS x) SELECT x FROM spans", PID)


def test_bound_placeholder_renders_as_clickhouse_string_form() -> None:
    """Bound mode emits a ClickHouse String parameter placeholder for the scope,
    never the project_id value, and binds exactly one key."""
    import re

    out, binds = scope_and_render("SELECT count() FROM spans", PID)
    # ClickHouse String parameter placeholder: {scope_project_id : String}
    # (sqlglot renders a space after the colon; ClickHouse 24.3 accepts both).
    assert re.search(r"\{\s*scope_project_id\s*:\s*String\s*\}", out)
    # the project_id value never appears literally in the rendered SQL
    assert PID not in out
    # exactly one bind key, reserved for server-side scoping
    assert binds == {"scope_project_id": PID}


# ---------------------------------------------------------------------------
# Structural assertion on the injected scope filter (a wrong column or operator
# would otherwise be invisible to substring-only checks)
# ---------------------------------------------------------------------------
def test_injected_view_filter_is_project_scoped() -> None:
    import re

    rendered, _ = scope_and_render(
        "SELECT s.span_id FROM spans s JOIN traces t ON s.trace_id = t.trace_id", PID
    )
    # Each rewritten table must carry exactly `project_id = {scope_project_id:String}`
    # (correct column, `=` operator, reserved bound param) — not e.g. a different
    # column or a `!=`.
    pattern = re.compile(r"project_id\s*=\s*\{\s*scope_project_id\s*:\s*String\s*\}")
    assert len(pattern.findall(rendered)) == 2
    # and no other column is used as the scope filter
    assert "!=" not in rendered


# ---------------------------------------------------------------------------
# The CTE exemption must not be able to shield a public table name, even if a
# query reached the rewriter without the validator's CTE-shadow check.
# ---------------------------------------------------------------------------
def test_cte_named_after_a_public_table_cannot_exempt_it(monkeypatch: pytest.MonkeyPatch) -> None:
    import sqlglot

    from rest.services.sql import rewriter as rewriter_module

    # Stand in for a validator that let a shadowing CTE through. The rewriter is
    # the layer holding the tenant boundary; it must not rely on an invariant
    # enforced in another module.
    monkeypatch.setattr(
        rewriter_module,
        "validate",
        lambda sql: sqlglot.parse_one(sql, dialect="clickhouse"),
    )

    rendered, binds = scope_and_render("WITH spans AS (SELECT 1 AS x) SELECT x FROM spans", PID)

    # The reference was rewritten to the curated view rather than exempted, and
    # Layer 3 did not forgive a surviving bare table.
    assert "spans_public_v1" in rendered
    assert binds == {"scope_project_id": PID}


# ---------------------------------------------------------------------------
# Layer-3 has three invariants. The surviving-table branch is covered above via
# the _rewrite_table no-op; these cover the other two, because this module is
# the tenant-isolation boundary and a fail-closed path that never fails closed
# in a test is an assumption rather than a guarantee.
# ---------------------------------------------------------------------------
def test_layer3_rejects_an_injected_view_it_does_not_recognise(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from rest.services.sql import rewriter as rewriter_module

    real_build = rewriter_module._build_view_table

    def _wrong_view(view_name, alias_node, param_value, start, end, **kwargs):  # type: ignore[no-untyped-def]
        return real_build("somewhere_else_v1", alias_node, param_value, start, end, **kwargs)

    monkeypatch.setattr(rewriter_module, "_build_view_table", _wrong_view)

    with pytest.raises(SqlValidationError) as exc_info:
        scope_and_render("SELECT span_id FROM spans", PID)
    assert "unexpected anonymous table reference" in str(exc_info.value)


def test_layer3_rejects_a_blocked_function_in_the_rewritten_tree(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sqlglot

    from rest.services.sql import rewriter as rewriter_module

    # A correct rewrite with a blocked function smuggled past Layer 1. Verification
    # re-scans the rewritten AST rather than trusting that Layer 1 saw this tree,
    # so it must still fire.
    monkeypatch.setattr(
        rewriter_module, "validate", lambda sql: sqlglot.parse_one(sql, dialect="clickhouse")
    )
    with pytest.raises(SqlValidationError) as exc_info:
        scope_and_render("SELECT sleep(1) FROM spans", PID)
    assert "blocked function" in str(exc_info.value)


# ---------------------------------------------------------------------------
# Time range. The curated views declare start_time (inclusive) and end_time
# (exclusive) and apply them inside the dedup subquery, so the window the
# rewriter passes decides which rows reach the dedup at all.
# ---------------------------------------------------------------------------
def _view_call(rendered: str, view: str) -> str:
    """Return the whole ``view(...)`` call, balancing parentheses.

    A bound can itself be a call such as ``toDateTime64('…', 3)``, so a lazy
    match to the first ``)`` truncates mid-argument.
    """
    start = rendered.index(view)
    depth = 0
    for i in range(start, len(rendered)):
        if rendered[i] == "(":
            depth += 1
        elif rendered[i] == ")":
            depth -= 1
            if depth == 0:
                return rendered[start : i + 1]
    raise AssertionError(f"{view} call not closed in {rendered}")


# A view argument has to be a constant, so none of these can become a bound:
# a column belongs to a row, and a subquery would be spliced into the call
# un-rewritten. They used to leave that side open and run anyway, which is the
# hazard: the view then resolves each row over all time while the caller's own
# predicate still filters, so a row whose newest version falls outside the
# window vanishes instead of being answered for by the version inside it.
UNSCOPEABLE_BOUNDS = [
    (
        "another table's column",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t ON s.trace_id = t.trace_id"
        " WHERE s.span_start_time >= t.trace_start_time",
    ),
    (
        "the other side of a self join",
        "SELECT c.span_id FROM spans AS c JOIN spans AS p ON c.parent_span_id = p.span_id"
        " WHERE c.span_start_time >= p.span_start_time",
    ),
    (
        "a scalar subquery",
        "SELECT count() FROM spans WHERE span_start_time >="
        " (SELECT max(span_start_time) - INTERVAL 1 DAY FROM spans)",
    ),
]

UNSCOPEABLE_SHAPES = [
    # The one measured on staging: same window, 0 rows against 1.
    ("wrapped in a function", "WHERE toDateTime(span_start_time) >= '2026-09-01'"),
    ("wrapped in toDate", "WHERE toDate(span_start_time) = '2026-09-01'"),
    ("under an OR", "WHERE span_start_time >= '2026-09-01' OR name = 'x'"),
    ("inside a NOT", "WHERE NOT (span_start_time >= '2026-09-01')"),
    ("compared to itself", "WHERE span_start_time >= span_start_time"),
    ("a negated BETWEEN", "WHERE span_start_time NOT BETWEEN '2026-09-01' AND '2026-09-02'"),
    ("a negated equality", "WHERE NOT (span_start_time = '2026-09-01')"),
    # The sharp one. Both halves mention the column, the first is scopeable and
    # does fill a lower bound, so the query cannot be refused for having produced
    # no bounds at all. Only insisting that every mention became a bound stops the
    # view being scoped to a window the negated half does not describe.
    (
        "a negated BETWEEN beside a scopeable window",
        "WHERE span_start_time >= '2026-01-01'"
        " AND span_start_time NOT BETWEEN '2026-09-01' AND '2026-09-02'",
    ),
    (
        "a BETWEEN under an OR",
        "WHERE span_start_time BETWEEN '2026-09-01' AND '2026-09-02' OR name = 'x'",
    ),
    # It excludes an instant rather than bounding one, so there is no window to
    # hand the view and nothing safe to expand it into.
    ("an inequality", "WHERE span_start_time != '2026-09-01'"),
]

SCOPEABLE_STILL = [
    ("no time predicate at all", "SELECT count() FROM spans WHERE name = 'x'"),
    ("time only in the projection", "SELECT toDate(span_start_time) FROM spans"),
    ("time only in ORDER BY", "SELECT span_id FROM spans ORDER BY span_start_time"),
    (
        "time only in GROUP BY",
        "SELECT toStartOfHour(span_start_time) AS h, count() FROM spans GROUP BY h",
    ),
    (
        "a direct window",
        "SELECT count() FROM spans WHERE span_start_time >= '2026-09-01'"
        " AND span_start_time < '2026-09-02'",
    ),
    (
        "a relative window",
        "SELECT count() FROM spans WHERE span_start_time >= now() - INTERVAL 1 HOUR",
    ),
]

# Sugar for a window the mapping already reads, and the pair of comparisons each
# one expands to. Without the expansion the left column is refused and the right
# column runs.
EQUIVALENT_SPELLINGS = [
    (
        "BETWEEN",
        "span_start_time BETWEEN '2026-09-01' AND '2026-09-02'",
        "span_start_time >= '2026-09-01' AND span_start_time <= '2026-09-02'",
    ),
    (
        "equality",
        "span_start_time = '2026-09-01'",
        "span_start_time >= '2026-09-01' AND span_start_time <= '2026-09-01'",
    ),
    (
        "mirrored equality",
        "'2026-09-01' = span_start_time",
        "span_start_time >= '2026-09-01' AND span_start_time <= '2026-09-01'",
    ),
]

# Negated sugar. The NOT sits directly above the node in the first two and two
# levels further out in the last two, where AND is the direct parent, so a guard
# that looked only at the parent would miss them.
NEGATED_SUGAR = [
    ("a negated BETWEEN", "span_start_time NOT BETWEEN '2026-09-01' AND '2026-09-02'"),
    ("a negated equality", "NOT (span_start_time = '2026-09-01')"),
    (
        "a BETWEEN under an outer NOT",
        "NOT (name = 'x' AND span_start_time BETWEEN '2026-09-01' AND '2026-09-02')",
    ),
    (
        "an equality under an outer NOT",
        "NOT (name = 'x' AND span_start_time = '2026-09-01')",
    ),
]

# The same sugar with a NOT on a different conjunct. The negation is nowhere
# above the time predicate, so the window it describes is still the caller's.
NOT_ON_ANOTHER_CONJUNCT = [
    (
        "a BETWEEN beside a negated name filter",
        "NOT (name = 'x') AND span_start_time BETWEEN '2026-09-01' AND '2026-09-02'",
    ),
    (
        "an equality beside a negated name filter",
        "NOT (name = 'x') AND span_start_time = '2026-09-01'",
    ),
]

# Sugar carrying a bound the view cannot take. In the BETWEEN cases the other
# side is perfectly scopeable, which is what makes them the interesting ones: the
# expansion has to account for each half separately or the good half answers for
# the one that was left open. None of these mentions a second time column, so the
# only thing that can refuse them is that accounting.
SUGAR_WITH_AN_UNSCOPEABLE_BOUND = [
    (
        "BETWEEN whose upper bound is another column",
        "SELECT count() FROM spans WHERE span_start_time BETWEEN '2026-09-01' AND span_end_time",
    ),
    (
        "BETWEEN whose lower bound is another column",
        "SELECT count() FROM spans WHERE span_start_time BETWEEN span_end_time AND '2026-09-02'",
    ),
    (
        "BETWEEN whose lower bound is a subquery",
        "SELECT count() FROM spans WHERE span_start_time BETWEEN"
        " (SELECT min(span_end_time) FROM spans) AND '2026-09-02'",
    ),
    (
        "equality against another column",
        "SELECT count() FROM spans WHERE span_start_time = span_end_time",
    ),
]


class TestTimeRange:
    def test_open_bounds_when_the_query_has_no_time_predicate(self) -> None:
        call = _view_call(scope_and_render("SELECT count() FROM spans", PID)[0], "spans_public_v1")
        # Sentinels sit outside the storable range, so an unbounded query still
        # sees a row with a bogus far-future or pre-epoch clock.
        assert "'1900-01-01 00:00:00.000'" in call
        assert "'2299-12-31 23:59:59.999'" in call

    def test_half_open_predicate_is_passed_through_exactly(self) -> None:
        rendered, _ = scope_and_render(
            "SELECT count() FROM spans WHERE span_start_time >= '2026-09-01'"
            " AND span_start_time < '2026-09-02'",
            PID,
        )
        call = _view_call(rendered, "spans_public_v1")
        # Each bound is normalised to an instant in the server's timezone.
        assert "start_time = toTimeZone(toDateTime64('2026-09-01', 3), timezone())" in call
        assert "end_time = toTimeZone(toDateTime64('2026-09-02', 3), timezone())" in call

    def test_relative_window_is_inlined_rather_than_bound(self) -> None:
        # A bound parameter carries a value; now() has none until the server runs
        # it, and this is the most common window shape in the product.
        rendered, binds = scope_and_render(
            "SELECT count() FROM spans WHERE span_start_time >= now() - INTERVAL 1 HOUR", PID
        )
        assert "NOW()" in _view_call(rendered, "spans_public_v1").upper()
        assert set(binds) == {"scope_project_id"}

    SHIFT = "+ toIntervalMillisecond(1)"

    @pytest.mark.parametrize(
        ("predicate", "side"),
        [
            ("span_start_time > '2026-09-01'", "start_time"),
            ("'2026-09-01' < span_start_time", "start_time"),
            ("span_start_time <= '2026-09-01'", "end_time"),
            ("'2026-09-01' >= span_start_time", "end_time"),
        ],
    )
    def test_an_exclusive_comparison_shifts_by_one_millisecond(
        self, predicate: str, side: str
    ) -> None:
        # The view's lower bound is inclusive and its upper bound subtracts a
        # millisecond, so both of these land on exactly what the caller asked for.
        call = _view_call(
            scope_and_render(f"SELECT count() FROM spans WHERE {predicate}", PID)[0],
            "spans_public_v1",
        )
        assert (
            f"{side} = toTimeZone(toDateTime64('2026-09-01' {self.SHIFT}, 3), timezone())" in call
        )

    def test_the_other_side_is_still_open(self) -> None:
        call = _view_call(
            scope_and_render("SELECT count() FROM spans WHERE span_start_time > '2026-09-01'", PID)[
                0
            ],
            "spans_public_v1",
        )
        assert (
            "end_time = toTimeZone(toDateTime64('2299-12-31 23:59:59.999', 3), timezone())" in call
        )

    def test_an_inclusive_comparison_is_not_shifted(self) -> None:
        # The shift is what makes the two spellings agree, so applying it to the
        # side that already matches would move the window by a millisecond.
        call = _view_call(
            scope_and_render(
                "SELECT count() FROM spans WHERE span_start_time >= '2026-09-01'"
                " AND span_start_time < '2026-09-02'",
                PID,
            )[0],
            "spans_public_v1",
        )
        assert self.SHIFT not in call

    def test_a_window_spelled_either_way_scopes_the_view_the_same(self) -> None:
        # The property the shift exists for. These describe the identical set of
        # instants, so they must reach the view as the identical window; before the
        # shift the second left both sides open and silently dropped rows whose
        # newer version sat outside it.
        inclusive = _view_call(
            scope_and_render(
                "SELECT count() FROM spans WHERE span_start_time >= '2026-09-01 00:00:00.000'"
                " AND span_start_time < '2026-09-15 00:00:00.000'",
                PID,
            )[0],
            "spans_public_v1",
        )
        exclusive = _view_call(
            scope_and_render(
                "SELECT count() FROM spans WHERE span_start_time > '2026-08-31 23:59:59.999'"
                " AND span_start_time <= '2026-09-14 23:59:59.999'",
                PID,
            )[0],
            "spans_public_v1",
        )
        assert self.SHIFT in exclusive and self.SHIFT not in inclusive
        assert "1900-01-01" not in exclusive and "2299-12-31" not in exclusive

    @pytest.mark.parametrize(
        ("label", "sugared", "expanded"),
        EQUIVALENT_SPELLINGS,
        ids=[e[0] for e in EQUIVALENT_SPELLINGS],
    )
    def test_sugar_reaches_the_view_as_the_window_it_expands_to(
        self, label: str, sugared: str, expanded: str
    ) -> None:
        # Character for character, because the bounds decide which rows reach the
        # dedup: two spellings of one window that disagreed there would answer
        # differently, and the pair on the right is the spelling already measured
        # against ClickHouse.
        sugared_call = _view_call(
            scope_and_render(f"SELECT count() FROM spans WHERE {sugared}", PID)[0],
            "spans_public_v1",
        )
        expanded_call = _view_call(
            scope_and_render(f"SELECT count() FROM spans WHERE {expanded}", PID)[0],
            "spans_public_v1",
        )
        assert sugared_call == expanded_call, label
        # Neither side fell back to a sentinel, which would prune nothing.
        assert "1900-01-01" not in sugared_call and "2299-12-31" not in sugared_call

    def test_the_callers_own_predicate_is_left_as_written(self) -> None:
        # Only the copy read for bounds is expanded. The WHERE clause that filters
        # is still the caller's, so rewriting it could only be a way to get it wrong.
        rendered, _ = scope_and_render(
            "SELECT count() FROM spans WHERE span_start_time BETWEEN '2026-09-01' AND '2026-09-02'",
            PID,
        )
        assert "WHERE span_start_time BETWEEN '2026-09-01' AND '2026-09-02'" in rendered

    @pytest.mark.parametrize("label,clause", NEGATED_SUGAR, ids=[n[0] for n in NEGATED_SUGAR])
    def test_the_expansion_leaves_a_negated_predicate_alone(self, label: str, clause: str) -> None:
        # A negated predicate names the window the caller excluded, so expanding
        # it produces a pair of comparisons describing exactly the window that
        # must not reach the view. Nothing reads that pair today, because the
        # extraction descends only through AND and parentheses, so the re-walk
        # refuses these queries either way. The expansion still has to stay off
        # them: an extraction taught to descend into NOT would otherwise find a
        # ready-made window and scope the view to it.
        import sqlglot

        where = (
            sqlglot.parse_one(f"SELECT count() FROM spans WHERE {clause}", dialect="clickhouse")
            .args["where"]
            .this
        )
        expanded = rewriter_mod._desugar_equivalents(where, "span_start_time", {"spans"}, False)
        assert expanded.sql(dialect="clickhouse") == where.sql(dialect="clickhouse"), label
        assert not list(expanded.find_all(exp.GTE)), label
        assert not list(expanded.find_all(exp.LTE)), label

    @pytest.mark.parametrize(
        "label,clause", NOT_ON_ANOTHER_CONJUNCT, ids=[n[0] for n in NOT_ON_ANOTHER_CONJUNCT]
    )
    def test_a_negation_elsewhere_does_not_cost_the_window(self, label: str, clause: str) -> None:
        # The other side of the guard above. A NOT on some other conjunct says
        # nothing about the time predicate beside it, so the window still has to
        # reach the view; refusing or opening a side here would charge the caller
        # for a negation that was never on the time column.
        call = _view_call(
            scope_and_render(f"SELECT count() FROM spans WHERE {clause}", PID)[0],
            "spans_public_v1",
        )
        assert "start_time = toTimeZone(toDateTime64('2026-09-01', 3), timezone())" in call, label
        assert "1900-01-01" not in call and "2299-12-31" not in call, label

    @pytest.mark.parametrize(
        "label,sql",
        SUGAR_WITH_AN_UNSCOPEABLE_BOUND,
        ids=[s[0] for s in SUGAR_WITH_AN_UNSCOPEABLE_BOUND],
    )
    def test_sugar_carrying_a_bound_the_view_cannot_take_refuses_the_query(
        self, label: str, sql: str
    ) -> None:
        # The expansion gives each half its own column node so that each is
        # accounted for separately. Sharing one node would let the mapped side
        # answer for the side that stayed open, and the view would then resolve
        # rows over a window wider than the caller asked for, which is the silent
        # hazard the re-walk exists to prevent.
        with pytest.raises(SqlValidationError, match="cannot be scoped"):
            scope_and_render(sql, PID)

    def test_a_relative_exclusive_bound_is_shifted_without_being_evaluated(self) -> None:
        call = _view_call(
            scope_and_render(
                "SELECT count() FROM spans WHERE span_start_time > now() - INTERVAL 1 HOUR", PID
            )[0],
            "spans_public_v1",
        )
        assert self.SHIFT in call
        assert "NOW()" in call.upper()

    def test_each_table_is_bounded_on_its_own_time_column(self) -> None:
        rendered, _ = scope_and_render(
            "SELECT s.span_id FROM spans AS s JOIN traces AS t ON s.trace_id = t.trace_id"
            " WHERE s.span_start_time >= '2026-09-01' AND t.trace_start_time >= '2026-08-01'",
            PID,
        )
        assert "'2026-09-01'" in _view_call(rendered, "spans_public_v1")
        assert "'2026-08-01'" in _view_call(rendered, "traces_public_v1")

    def test_a_nested_predicate_does_not_widen_the_outer_window(self) -> None:
        # The failure mode this guards: a global walk lets the subquery's 1999
        # bound reach the outer call and defeat the pruning the bounds exist for.
        rendered, _ = scope_and_render(
            "SELECT span_id FROM spans WHERE span_start_time >= '2026-09-01'"
            " AND trace_id IN (SELECT trace_id FROM traces WHERE trace_start_time >= '1999-01-01')",
            PID,
        )
        assert "'2026-09-01'" in _view_call(rendered, "spans_public_v1")
        assert "'1999-01-01'" in _view_call(rendered, "traces_public_v1")
        assert "'1999-01-01'" not in _view_call(rendered, "spans_public_v1")

    def test_an_ambiguous_unqualified_column_yields_open_bounds(self) -> None:
        # Two public tables in one scope and a bare column: guessing which table
        # it bounds would bound one view by the other's predicate.
        rendered, _ = scope_and_render(
            "SELECT s.span_id FROM spans AS s JOIN traces AS t ON s.trace_id = t.trace_id"
            " WHERE span_start_time >= '2026-09-01'",
            PID,
        )
        assert "'1900-01-01 00:00:00.000'" in _view_call(rendered, "spans_public_v1")

    def test_two_bounds_on_one_side_intersect(self) -> None:
        # The caller asked for both, so the effective bound is the later one. It
        # cannot be computed here when either side is an expression, so the
        # comparison goes to the server.
        call = _view_call(
            scope_and_render(
                "SELECT count() FROM spans WHERE span_start_time >= '2026-09-01'"
                " AND span_start_time >= '2026-09-05'",
                PID,
            )[0],
            "spans_public_v1",
        )
        assert "GREATEST(" in call.upper()

    def test_layer3_accepts_the_widened_view_call(self) -> None:
        # Verification checks every argument of the call. Pinned so that check
        # keeps accepting the exact call the rewriter builds.
        rendered, _ = scope_and_render(
            "SELECT count() FROM spans WHERE span_start_time >= '2026-09-01'", PID
        )
        call = _view_call(rendered, "spans_public_v1")
        assert "project_id = {scope_project_id: String}" in call
        assert "start_time = toTimeZone(toDateTime64('2026-09-01', 3), timezone())" in call
        assert (
            "end_time = toTimeZone(toDateTime64('2299-12-31 23:59:59.999', 3), timezone())" in call
        )
        assert call.endswith(", trace_ids = [])")

    @pytest.mark.parametrize(
        "label,sql", UNSCOPEABLE_BOUNDS, ids=[u[0] for u in UNSCOPEABLE_BOUNDS]
    )
    def test_a_bound_the_view_cannot_take_refuses_the_query(self, label: str, sql: str) -> None:
        with pytest.raises(SqlValidationError, match="cannot be scoped"):
            scope_and_render(sql, PID)

    @pytest.mark.parametrize(
        "label,clause", UNSCOPEABLE_SHAPES, ids=[u[0] for u in UNSCOPEABLE_SHAPES]
    )
    def test_a_time_predicate_that_cannot_be_mirrored_refuses(
        self, label: str, clause: str
    ) -> None:
        with pytest.raises(SqlValidationError, match="cannot be scoped"):
            scope_and_render(f"SELECT count() FROM spans {clause}", PID)

    def test_the_refusal_says_what_to_write_instead(self) -> None:
        # A refusal an agent cannot act on just becomes a retry of the same query.
        with pytest.raises(SqlValidationError) as exc:
            scope_and_render(
                "SELECT count() FROM spans WHERE toDate(span_start_time) = '2026-09-01'", PID
            )
        assert ">=" in str(exc.value) and "<" in str(exc.value)
        # And it names nothing internal.
        for leak in ("public_v1", "scope_project_id", PID):
            assert leak not in str(exc.value)

    def test_the_refusal_names_the_comparisons_that_can_be_scoped(self) -> None:
        # Pinned because the sentence this replaced described a rule the caller had
        # not broken: `!=` wraps nothing in a function and sits under no OR, so a
        # refusal naming those sends the caller off to rewrite something else.
        with pytest.raises(SqlValidationError) as exc:
            scope_and_render("SELECT count() FROM spans WHERE span_start_time != '2026-09-01'", PID)
        message = str(exc.value)
        for comparison in (">=", ">", "<", "<=", "=", "BETWEEN"):
            assert comparison in message, comparison
        assert "wrapping it in a function" not in message
        assert "placing it under OR" not in message

    def test_the_refusal_names_the_column_it_could_not_scope(self) -> None:
        # Either table's clock can be filtered on, and a message that always named
        # the spans column would point a traces caller at a line they never wrote.
        with pytest.raises(SqlValidationError) as exc:
            scope_and_render(
                "SELECT count() FROM traces WHERE trace_start_time != '2026-09-01'", PID
            )
        assert "trace_start_time" in str(exc.value)
        assert "span_start_time" not in str(exc.value)

    @pytest.mark.parametrize("label,sql", SCOPEABLE_STILL, ids=[s[0] for s in SCOPEABLE_STILL])
    def test_what_was_always_fine_is_still_fine(self, label: str, sql: str) -> None:
        # The refusal is scoped to the WHERE clause. Selecting, ordering or
        # grouping by a time column filters nothing, so there is no window to
        # mirror and nothing to refuse.
        rendered, _ = scope_and_render(sql, PID)
        assert "spans_public_v1" in rendered

    def test_bounds_of_mixed_kinds_combine(self) -> None:
        # Raw, these raise Code 386: no supertype for DateTime and String.
        rendered, _ = scope_and_render(
            "SELECT count() FROM spans WHERE span_start_time >= now() - INTERVAL 30 DAY"
            " AND span_start_time >= '2026-09-01'",
            PID,
        )
        call = _view_call(rendered, "spans_public_v1")
        assert "GREATEST(" in call.upper()
        assert call.upper().count("TOTIMEZONE(") >= 2


# ---------------------------------------------------------------------------
# Layer 3 on the view call's arguments. Each test breaks the rewrite in one way
# the name check alone would have let through, and expects the query refused.
# ---------------------------------------------------------------------------
def _bypass_layer1(monkeypatch: pytest.MonkeyPatch) -> None:
    import sqlglot

    monkeypatch.setattr(
        rewriter_mod, "validate", lambda sql: sqlglot.parse_one(sql, dialect="clickhouse")
    )


def _patch_view_arguments(monkeypatch: pytest.MonkeyPatch, change) -> None:  # type: ignore[no-untyped-def]
    """Build the real view call, then let *change* edit its argument list."""
    real_build = rewriter_mod._build_view_table

    def _build(view_name, alias_node, param_value, start, end, **kwargs):  # type: ignore[no-untyped-def]
        table = real_build(view_name, alias_node, param_value, start, end, **kwargs)
        table.this.set("expressions", change(list(table.this.expressions)))
        return table

    monkeypatch.setattr(rewriter_mod, "_build_view_table", _build)


def _argument(name: str, value: exp.Expression) -> exp.EQ:
    return exp.EQ(this=exp.Column(this=exp.Identifier(this=name)), expression=value)


class TestLayer3ViewCallArguments:
    def test_a_call_that_lost_a_bound_is_refused(self, monkeypatch: pytest.MonkeyPatch) -> None:
        # ClickHouse would answer Code 456 at execution; the rewrite is wrong first.
        _patch_view_arguments(monkeypatch, lambda args: args[:2])
        with pytest.raises(SqlValidationError, match="missing an argument"):
            scope_and_render("SELECT count() FROM spans", PID)

    def test_a_repeated_tenant_argument_is_refused(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_view_arguments(
            monkeypatch,
            lambda args: [*args, _argument("project_id", exp.Literal.string("someone-else"))],
        )
        with pytest.raises(SqlValidationError, match="unexpected arguments"):
            scope_and_render("SELECT count() FROM spans", PID)

    def test_an_undeclared_argument_is_refused(self, monkeypatch: pytest.MonkeyPatch) -> None:
        # ClickHouse accepts and ignores an undeclared view argument, so only this
        # check notices a rewrite that emits one.
        _patch_view_arguments(
            monkeypatch, lambda args: [*args, _argument("tenant", exp.Literal.string("x"))]
        )
        with pytest.raises(SqlValidationError, match="unexpected arguments"):
            scope_and_render("SELECT count() FROM spans", PID)

    def test_a_call_scoped_to_another_value_is_refused(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The view name is right and every argument is present, but the tenant
        # argument is not the value this render bound. The name check passed this.
        real_build = rewriter_mod._build_view_table

        def _build(view_name, alias_node, param_value, start, end, **kwargs):  # type: ignore[no-untyped-def]
            return real_build(
                view_name, alias_node, exp.Literal.string("someone-else"), start, end, **kwargs
            )

        monkeypatch.setattr(rewriter_mod, "_build_view_table", _build)
        with pytest.raises(SqlValidationError, match="not scoped to the bound project"):
            scope_and_render("SELECT count() FROM spans", PID)

    def test_literal_mode_checks_the_literal_too(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(rewriter_mod, "USE_BOUND_PARAM", False)
        real_build = rewriter_mod._build_view_table

        def _build(view_name, alias_node, param_value, start, end, **kwargs):  # type: ignore[no-untyped-def]
            return real_build(
                view_name, alias_node, exp.Literal.string("other.proj"), start, end, **kwargs
            )

        monkeypatch.setattr(rewriter_mod, "_build_view_table", _build)
        with pytest.raises(SqlValidationError, match="not scoped to the bound project"):
            scope_and_render("SELECT count() FROM spans", PID)

    def test_the_scope_parameter_inside_a_bound_is_refused(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _bypass_layer1(monkeypatch)
        with pytest.raises(SqlValidationError, match="unverified time bound"):
            scope_and_render(
                "SELECT count() FROM spans WHERE span_start_time >= {scope_project_id:DateTime64(3)}",
                PID,
            )

    @pytest.mark.parametrize("name", ["scope_project_id", "SCOPE_other", "project_id"])
    def test_a_reserved_parameter_outside_the_view_call_is_refused(
        self, name: str, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _bypass_layer1(monkeypatch)
        with pytest.raises(SqlValidationError, match="reserved parameter"):
            scope_and_render(f"SELECT {{{name}:String}} AS p FROM spans", PID)

    def test_a_column_in_a_bound_is_refused_even_if_extraction_lets_it_through(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Verification has its own constant check, so a defect in extraction
        # cannot also blind the layer meant to catch it.
        monkeypatch.setattr(rewriter_mod, "_is_constant_bound", lambda node: True)
        with pytest.raises(SqlValidationError, match="unverified time bound"):
            scope_and_render(
                "SELECT s.span_id FROM spans AS s JOIN traces AS t ON s.trace_id = t.trace_id"
                " WHERE s.span_start_time >= t.trace_start_time",
                PID,
            )

    def test_a_bound_that_skipped_normalisation_is_refused(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Without the timezone normalisation a zoned bound shifts by its offset.
        monkeypatch.setattr(rewriter_mod, "_as_bound", lambda value: value.copy())
        with pytest.raises(SqlValidationError, match="unverified time bound"):
            scope_and_render("SELECT count() FROM spans WHERE span_start_time >= '2026-09-01'", PID)

    def test_bounds_combined_the_widening_way_are_refused(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        real_narrowest = rewriter_mod._narrowest
        swapped = {"greatest": "least", "least": "greatest"}
        monkeypatch.setattr(
            rewriter_mod, "_narrowest", lambda bounds, func: real_narrowest(bounds, swapped[func])
        )
        with pytest.raises(SqlValidationError, match="unverified time bound"):
            scope_and_render(
                "SELECT count() FROM spans WHERE span_start_time >= '2026-09-01'"
                " AND span_start_time >= '2026-09-05'",
                PID,
            )

    def test_a_callers_own_parameter_in_a_bound_is_accepted(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # A caller parameter is a value, like a literal, and the service binds it.
        # Layer 1 on this branch still refuses placeholders, so it is bypassed to
        # prove Layer 3 alone does not reject the shape.
        _bypass_layer1(monkeypatch)
        rendered, binds = scope_and_render(
            "SELECT count() FROM spans WHERE span_start_time >= {since:DateTime64(3)}", PID
        )
        assert "toDateTime64({since: DateTime64(3)}, 3)" in _view_call(rendered, "spans_public_v1")
        assert binds == {"scope_project_id": PID}

    def test_a_spans_call_without_trace_ids_is_refused(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The view declares the parameter, so the call would fail with Code 456.
        _patch_view_arguments(
            monkeypatch, lambda args: [a for a in args if a.this.name != "trace_ids"]
        )
        with pytest.raises(SqlValidationError, match="missing an argument"):
            scope_and_render("SELECT count() FROM spans WHERE trace_id = 'abc'", PID)

    def test_a_traces_call_with_trace_ids_is_refused(self, monkeypatch: pytest.MonkeyPatch) -> None:
        # The traces view does not declare it, so ClickHouse would ignore it.
        _patch_view_arguments(
            monkeypatch,
            lambda args: [*args, _argument("trace_ids", exp.Array(expressions=[]))],
        )
        with pytest.raises(SqlValidationError, match="unexpected arguments"):
            scope_and_render("SELECT count() FROM traces", PID)

    def test_a_repeated_trace_ids_is_refused(self, monkeypatch: pytest.MonkeyPatch) -> None:
        _patch_view_arguments(
            monkeypatch,
            lambda args: [
                *args,
                _argument("trace_ids", exp.Array(expressions=[exp.Literal.string("other")])),
            ],
        )
        with pytest.raises(SqlValidationError, match="unexpected arguments"):
            scope_and_render("SELECT count() FROM spans WHERE trace_id = 'abc'", PID)

    @pytest.mark.parametrize(
        "value",
        [
            pytest.param(
                lambda: exp.Array(expressions=[exp.column("span_id")]), id="a column in the list"
            ),
            pytest.param(
                lambda: exp.Array(
                    expressions=[exp.Anonymous(this="lower", expressions=[exp.Literal.string("A")])]
                ),
                id="a function in the list",
            ),
            pytest.param(
                lambda: exp.Array(
                    expressions=[
                        exp.Placeholder(
                            this=exp.Var(this="t"),
                            kind=exp.DataType(this=exp.DataType.Type.TEXT),
                        )
                    ]
                ),
                id="a placeholder in the list",
            ),
            pytest.param(
                lambda: exp.Array(
                    expressions=[exp.Subquery(this=exp.select(exp.Literal.string("a")))]
                ),
                id="a subquery in the list",
            ),
            pytest.param(
                lambda: exp.Array(expressions=[exp.Literal.number(1)]), id="a number in the list"
            ),
            pytest.param(lambda: exp.Literal.string("abc"), id="a string, not a list"),
            pytest.param(lambda: exp.column("trace_id"), id="a column, not a list"),
        ],
    )
    def test_trace_ids_holding_anything_but_string_literals_are_refused(
        self, value, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        _patch_view_arguments(
            monkeypatch,
            lambda args: [
                _argument("trace_ids", value()) if a.this.name == "trace_ids" else a for a in args
            ],
        )
        with pytest.raises(SqlValidationError, match="unverified trace ID list"):
            scope_and_render("SELECT count() FROM spans WHERE trace_id = 'abc'", PID)


# ---------------------------------------------------------------------------
# Retention floor: every injected view call's start_time is raised to at least
# the plan's retention cutoff, and Layer 3 fails closed if any view call lacks it.
# ---------------------------------------------------------------------------
class TestRetentionFloor:
    FLOOR = datetime(2026, 11, 4, 12, 0, 0)
    FLOOR_LITERAL = "toDateTime64('2026-11-04 12:00:00.000', 3, 'UTC')"
    FLOOR_BOUND = f"toTimeZone(toDateTime64({FLOOR_LITERAL}, 3), timezone())"

    def test_unbounded_query_uses_floor_alone_as_start_time(self) -> None:
        rendered, binds = scope_and_render(
            "SELECT count() FROM traces", PID, retention_floor=self.FLOOR
        )
        call = _view_call(rendered, "traces_public_v1")
        assert self.FLOOR_LITERAL in rendered
        assert f"start_time = {self.FLOOR_BOUND}" in call
        assert "1900-01-01" not in call
        assert "GREATEST(" not in call.upper()
        assert (
            "end_time = toTimeZone(toDateTime64('2299-12-31 23:59:59.999', 3), timezone())" in call
        )
        assert binds == {"scope_project_id": PID}

    def test_caller_lower_bound_combines_with_floor_via_greatest(self) -> None:
        rendered, _ = scope_and_render(
            "SELECT count() FROM spans WHERE span_start_time >= '2026-01-01'",
            PID,
            retention_floor=self.FLOOR,
        )
        call = _view_call(rendered, "spans_public_v1")
        caller_bound = "toTimeZone(toDateTime64('2026-01-01', 3), timezone())"
        assert f"start_time = greatest({caller_bound}, {self.FLOOR_BOUND})" in call

    def test_multiple_caller_lower_bounds_flatten_into_one_greatest(self) -> None:
        # Layer 3 accepts only a single level of greatest over normalised bounds,
        # so several caller lower bounds plus the floor must stay flat.
        rendered, _ = scope_and_render(
            "SELECT count() FROM spans WHERE span_start_time >= '2026-01-01'"
            " AND span_start_time >= '2026-06-01'",
            PID,
            retention_floor=self.FLOOR,
        )
        call = _view_call(rendered, "spans_public_v1")
        assert call.upper().count("GREATEST(") == 1
        b1 = "toTimeZone(toDateTime64('2026-01-01', 3), timezone())"
        b2 = "toTimeZone(toDateTime64('2026-06-01', 3), timezone())"
        assert f"start_time = greatest({b1}, {b2}, {self.FLOOR_BOUND})" in call

    def test_caller_upper_bound_is_unchanged(self) -> None:
        # Even when the caller's upper bound sits earlier than the floor, end_time
        # is left untouched so the resulting empty window silently returns no rows.
        rendered, _ = scope_and_render(
            "SELECT count() FROM spans WHERE span_start_time >= '2026-01-01'"
            " AND span_start_time < '2026-02-01'",
            PID,
            retention_floor=self.FLOOR,
        )
        call = _view_call(rendered, "spans_public_v1")
        assert "end_time = toTimeZone(toDateTime64('2026-02-01', 3), timezone())" in call
        assert self.FLOOR_BOUND in call

    @pytest.mark.parametrize(
        ("label", "sql", "expected_calls"),
        [
            (
                "join of spans and traces",
                "SELECT s.span_id FROM spans s JOIN traces t ON s.trace_id = t.trace_id",
                2,
            ),
            (
                "cte body",
                "WITH x AS (SELECT trace_id FROM traces) SELECT count() FROM x",
                1,
            ),
            (
                "subquery in where in",
                "SELECT trace_id FROM traces WHERE trace_id IN (SELECT trace_id FROM spans)",
                2,
            ),
            (
                "cte plus subquery",
                "WITH x AS (SELECT trace_id FROM traces) "
                "SELECT count() FROM x WHERE trace_id IN (SELECT trace_id FROM spans)",
                2,
            ),
            (
                "union all arms",
                "SELECT span_id FROM spans UNION ALL SELECT span_id FROM spans",
                2,
            ),
        ],
        ids=[
            "join of spans and traces",
            "cte body",
            "subquery in where in",
            "cte plus subquery",
            "union all arms",
        ],
    )
    def test_floor_reaches_every_view_call(self, label: str, sql: str, expected_calls: int) -> None:
        rendered, _ = scope_and_render(sql, PID, retention_floor=self.FLOOR)
        assert rendered.count("_public_v1(") == expected_calls, label
        assert rendered.count(self.FLOOR_BOUND) == expected_calls, label
        assert "1900-01-01" not in rendered, label

    @pytest.mark.parametrize(
        ("floor", "expected_literal"),
        [
            (
                datetime(2026, 11, 4, 12, 0, 0, 123456),
                "toDateTime64('2026-11-04 12:00:00.124', 3, 'UTC')",
            ),
            (
                datetime(2026, 11, 4, 12, 0, 0, 123000),
                "toDateTime64('2026-11-04 12:00:00.123', 3, 'UTC')",
            ),
            (
                datetime(2026, 11, 4, 12, 0, 0, 999500),
                "toDateTime64('2026-11-04 12:00:01.000', 3, 'UTC')",
            ),
        ],
        ids=["rounds_up_sub_ms", "exact_ms_unchanged", "carries_into_next_second"],
    )
    def test_sub_millisecond_rounding_up(self, floor: datetime, expected_literal: str) -> None:
        rendered, _ = scope_and_render("SELECT count() FROM traces", PID, retention_floor=floor)
        assert expected_literal in _view_call(rendered, "traces_public_v1")

    def test_timezone_aware_floor_converts_to_utc(self) -> None:
        aware = datetime(2026, 11, 4, 14, 0, 0, tzinfo=timezone(timedelta(hours=2)))
        rendered, _ = scope_and_render("SELECT count() FROM traces", PID, retention_floor=aware)
        call = _view_call(rendered, "traces_public_v1")
        assert self.FLOOR_LITERAL in call
        assert "14:00:00" not in call

    def test_callers_own_parameter_still_works_with_floor(self) -> None:
        rendered, binds = scope_and_render(
            "SELECT count() FROM spans WHERE span_start_time >= {since:DateTime64(3)}",
            PID,
            retention_floor=self.FLOOR,
        )
        call = _view_call(rendered, "spans_public_v1")
        assert "toDateTime64({since: DateTime64(3)}, 3)" in call
        assert self.FLOOR_BOUND in call
        assert call.upper().count("GREATEST(") == 1
        assert binds == {"scope_project_id": PID}

    def test_floor_applies_beside_trace_ids(self) -> None:
        rendered, _ = scope_and_render(
            "SELECT count() FROM spans WHERE trace_id = 'abc'", PID, retention_floor=self.FLOOR
        )
        assert f"start_time = {self.FLOOR_BOUND}" in _view_call(rendered, "spans_public_v1")
        assert _trace_ids(rendered) == {"spans": ["abc"]}

    @pytest.mark.parametrize(
        "sql",
        [
            "SELECT count() FROM traces",
            "SELECT count() FROM spans WHERE span_start_time >= '2026-11-05'",
        ],
        ids=["unbounded", "caller_lower_bound_without_floor"],
    )
    def test_layer3_fails_closed_when_view_call_misses_floor(
        self, sql: str, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Build the view call without the floor while Layer 3 still verifies the
        # active retention floor; verification must refuse the rewritten AST.
        real_rewrite = rewriter_mod._rewrite_table

        def _without_floor(
            node: exp.Table,
            cte_aliases: set[str],
            param_value: exp.Expression,
            bounds: dict | None = None,
            floor: exp.Expression | None = None,
        ) -> exp.Expression:
            return real_rewrite(node, cte_aliases, param_value, bounds, floor=None)

        monkeypatch.setattr(rewriter_mod, "_rewrite_table", _without_floor)
        with pytest.raises(
            SqlValidationError,
            match="Post-rewrite verification failed: a view call is not bounded by the retention window",
        ):
            scope_and_render(sql, PID, retention_floor=self.FLOOR)


# ---------------------------------------------------------------------------
# Trace IDs. The spans view also takes the trace IDs a query filters on and
# applies them inside its dedup, where the sort key can prune on them. The
# caller's own predicate is left in place, so the list only ever narrows the
# scan: a query whose filter is not hoisted runs exactly as it did before.
# ---------------------------------------------------------------------------
def _view_calls(rendered: str) -> list[tuple[str, str, dict[str, exp.Expression]]]:
    """Every curated view call in *rendered*: its view, its alias, and its arguments."""
    import sqlglot

    return [
        (
            table.this.name,
            table.alias,
            {argument.this.name: argument.expression for argument in table.this.expressions},
        )
        for table in sqlglot.parse_one(rendered, read="clickhouse").find_all(exp.Table)
        if isinstance(table.this, exp.Anonymous)
    ]


def _trace_ids(rendered: str) -> dict[str, list[str] | None]:
    """The ``trace_ids`` each spans view call carries, keyed by the call's alias.

    Read off the re-parsed SQL, so the values are the strings ClickHouse reads
    rather than their quoted spelling. ``None`` marks a call without the argument.
    """
    return {
        alias: (
            [value.this for value in arguments["trace_ids"].expressions]
            if "trace_ids" in arguments
            else None
        )
        for view, alias, arguments in _view_calls(rendered)
        if view == "spans_public_v1"
    }


def _where(sql: str) -> exp.Expression:
    import sqlglot

    return sqlglot.parse_one(sql, read="clickhouse").args["where"]


HOISTED = [
    ("equality", "SELECT count() FROM spans WHERE trace_id = 'abc'", {"spans": ["abc"]}),
    ("mirrored equality", "SELECT count() FROM spans WHERE 'abc' = trace_id", {"spans": ["abc"]}),
    (
        "IN list, in order and without repeats",
        "SELECT count() FROM spans WHERE trace_id IN ('b', 'a', 'b')",
        {"spans": ["b", "a"]},
    ),
    (
        "alias-qualified column",
        "SELECT s.span_id FROM spans AS s WHERE s.trace_id = 'abc'",
        {"s": ["abc"]},
    ),
    (
        "beside other conjuncts, in parentheses",
        "SELECT count() FROM spans WHERE name = 'x' AND (span_kind = 'LLM' AND trace_id = 'abc')",
        {"spans": ["abc"]},
    ),
    (
        "beside a time window",
        "SELECT count() FROM spans WHERE span_start_time >= '2026-09-01' AND trace_id = 'abc'",
        {"spans": ["abc"]},
    ),
    (
        "an alias with another name",
        "SELECT trace_id AS t, span_id FROM spans WHERE trace_id = 'abc'",
        {"spans": ["abc"]},
    ),
]

# Each of these either does not say which traces the row belongs to, or says it in a
# form the rewriter does not read. All of them run exactly as they did before.
NOT_HOISTED = [
    ("under an OR", "trace_id = 'a' OR name = 'x'"),
    ("an OR of two equalities", "(trace_id = 'a' OR trace_id = 'b')"),
    ("inside a NOT", "NOT (trace_id = 'a')"),
    ("an inequality", "trace_id != 'a'"),
    ("NOT IN", "trace_id NOT IN ('a', 'b')"),
    ("IN a subquery", "trace_id IN (SELECT trace_id FROM traces)"),
    ("GLOBAL IN", "trace_id GLOBAL IN ('a', 'b')"),
    ("a number", "trace_id = 1"),
    ("a list holding a number", "trace_id IN ('a', 1)"),
    ("a list holding an expression", "trace_id IN ('a', concat('a', 'b'))"),
    ("an expression", "trace_id = concat('a', 'b')"),
    ("the caller's own parameter", "trace_id = {t:String}"),
    ("a function around the column", "lower(trace_id) = 'a'"),
    ("another column", "trace_id = span_id"),
]

# ClickHouse prefers an alias to a column of the same name anywhere in the query
# level, so in each of these a bare `trace_id` names the alias and filters nothing
# by trace. Hoisting the literal would drop rows the query returns.
SHADOWED = [
    ("a projection alias", "SELECT 'x' AS trace_id, span_id FROM spans WHERE trace_id = 'x'"),
    ("a WITH alias", "WITH 'x' AS trace_id SELECT span_id FROM spans WHERE trace_id = 'x'"),
    (
        "an ARRAY JOIN alias",
        "SELECT span_id FROM spans ARRAY JOIN mapKeys(metadata) AS trace_id WHERE trace_id = 'x'",
    ),
]

JOIN = "SELECT s.span_id FROM spans AS s JOIN traces AS t ON s.trace_id = t.trace_id WHERE "

# A scope with a join of any kind hoists nothing, whichever side its filter names:
# every spans call reads every trace, as it did before. In the first three, a
# hoist changed the answer.
JOINED = [
    (
        "a self-join qualified by the table's own name",
        "SELECT count() FROM spans JOIN spans AS other ON other.name = spans.name"
        " WHERE spans.trace_id = 'abc'",
    ),
    (
        "a bare name read from the left table",
        "WITH e AS (SELECT trace_id, name FROM spans)"
        " SELECT count() FROM e JOIN spans ON e.name = spans.name WHERE trace_id = 'abc'",
    ),
    (
        "the null-supplying side of a LEFT JOIN",
        "SELECT count() FROM spans AS a LEFT JOIN spans AS p ON a.parent_span_id = p.span_id"
        " WHERE a.trace_id = 'abc' AND p.trace_id = ''",
    ),
    ("INNER JOIN qualified to spans", JOIN + "s.trace_id = 'abc'"),
    ("INNER JOIN bare", JOIN + "trace_id = 'abc'"),
    ("INNER JOIN qualified to traces", JOIN + "t.trace_id = 'abc'"),
    (
        "traces on the left",
        "SELECT count() FROM traces AS t JOIN spans AS s ON s.trace_id = t.trace_id"
        " WHERE s.trace_id = 'abc'",
    ),
    (
        "the preserved side of a LEFT JOIN",
        "SELECT count() FROM spans AS a LEFT JOIN spans AS p ON a.parent_span_id = p.span_id"
        " WHERE a.trace_id = 'abc'",
    ),
    ("CROSS JOIN", "SELECT count() FROM spans CROSS JOIN traces WHERE spans.trace_id = 'abc'"),
    ("a comma join", "SELECT count() FROM spans, traces WHERE spans.trace_id = 'abc'"),
    (
        "ANY JOIN",
        "SELECT count() FROM spans AS a ANY LEFT JOIN spans AS b ON a.span_id = b.parent_span_id"
        " WHERE b.trace_id = 'abc'",
    ),
    (
        "ASOF JOIN",
        "SELECT count() FROM spans AS a ASOF JOIN spans AS b"
        " ON a.trace_id = b.trace_id AND a.span_end_time >= b.span_end_time"
        " WHERE a.trace_id = 'abc'",
    ),
    (
        "SEMI JOIN",
        "SELECT count() FROM spans AS a LEFT SEMI JOIN spans AS b ON a.span_id = b.parent_span_id"
        " WHERE a.trace_id = 'abc'",
    ),
    (
        "ARRAY JOIN",
        "SELECT span_id, k FROM spans ARRAY JOIN mapKeys(metadata) AS k WHERE trace_id = 'abc'",
    ),
    # In a bracketed join the SELECT has no joins of its own: both tables sit in FROM.
    (
        "a bracketed join",
        "SELECT count() FROM (spans AS a JOIN traces AS b ON a.trace_id = b.trace_id)"
        " WHERE a.trace_id = 'abc'",
    ),
    (
        "a bracketed SEMI JOIN",
        "SELECT count() FROM (spans AS a LEFT SEMI JOIN spans AS b ON a.span_id = b.parent_span_id)"
        " WHERE a.trace_id = 'abc'",
    ),
    (
        "a bracketed self-join that repeats the table's name",
        "SELECT count() FROM (spans JOIN spans ON spans.span_id = spans.parent_span_id)"
        " WHERE trace_id = 'abc'",
    ),
]

LEFT_ALONE = (
    [(label, f"SELECT count() FROM spans WHERE {clause}") for label, clause in NOT_HOISTED]
    + SHADOWED
    + JOINED
)


def _without_hoisting(sql: str, monkeypatch: pytest.MonkeyPatch) -> str:
    """*sql* rendered with nothing read out of its WHERE clause, as before the hoist."""
    with monkeypatch.context() as patch:
        patch.setattr(rewriter_mod, "_bounds_by_table", lambda tree: {})
        return scope_and_render(sql, PID)[0]


@pytest.mark.parametrize("wrap", ["{}", "({})"], ids=["bare", "parenthesised"])
def test_a_long_and_chain_is_scoped_without_recursing(wrap: str) -> None:
    conditions = [
        "span_start_time >= '2026-01-01'",
        *(f"name != 'n{i}'" for i in range(2000)),
        "trace_id = 't1'",
    ]
    where = " AND ".join(wrap.format(condition) for condition in conditions)

    sql, _ = scope_and_render(f"SELECT count() FROM spans WHERE {where}", PID)

    view, rendered_where = sql.split(" WHERE ")
    assert rendered_where == where.replace("!=", "<>")
    assert "2026-01-01" in view
    assert "'t1'" in view


class TestTraceIds:
    def test_a_query_without_a_trace_filter_passes_an_empty_list(self) -> None:
        rendered, _ = scope_and_render("SELECT count() FROM spans", PID)
        assert _trace_ids(rendered) == {"spans": []}

    @pytest.mark.parametrize("label,sql,expected", HOISTED, ids=[h[0] for h in HOISTED])
    def test_an_exact_trace_filter_is_hoisted(self, label: str, sql: str, expected: dict) -> None:
        rendered, _ = scope_and_render(sql, PID)
        assert _trace_ids(rendered) == expected, label
        # The caller's predicate still filters, unchanged.
        assert _where(rendered) == _where(sql), label

    @pytest.mark.parametrize("label,sql", LEFT_ALONE, ids=[n[0] for n in LEFT_ALONE])
    def test_any_other_trace_filter_is_left_alone(
        self, label: str, sql: str, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # Not refused: the view resolves each row over every trace, as it did
        # before, and the caller's predicate filters the result.
        rendered, _ = scope_and_render(sql, PID)
        trace_ids = _trace_ids(rendered)
        assert trace_ids == {alias: [] for alias in trace_ids}, label
        assert rendered == _without_hoisting(sql, monkeypatch), label

    @pytest.mark.parametrize(
        "clause",
        [
            "trace_id IN ('a', 'b', 'c') AND name = 'x' AND trace_id = 'b'",
            "trace_id = 'b' AND name = 'x' AND trace_id IN ('a', 'b', 'c')",
            "trace_id IN ('a', 'b') AND trace_id IN ('b', 'b', 'b')",
        ],
        ids=["list first", "equality first", "repeats counted once"],
    )
    def test_the_filter_with_the_fewest_values_is_hoisted(self, clause: str) -> None:
        # Any one of them alone is exact, since the caller's WHERE still applies
        # them all, and the shortest prunes the most.
        rendered, _ = scope_and_render(f"SELECT count() FROM spans WHERE {clause}", PID)
        assert _trace_ids(rendered) == {"spans": ["b"]}

    def test_a_subquery_filter_does_not_reach_the_outer_call(self) -> None:
        rendered, _ = scope_and_render(
            "SELECT o.span_id FROM spans AS o WHERE o.span_id IN"
            " (SELECT i.span_id FROM spans AS i WHERE i.trace_id = 'inner')",
            PID,
        )
        assert _trace_ids(rendered) == {"o": [], "i": ["inner"]}

    def test_an_outer_filter_does_not_reach_a_subquery_call(self) -> None:
        rendered, _ = scope_and_render(
            "SELECT o.span_id FROM spans AS o WHERE o.trace_id = 'outer' AND o.span_id IN"
            " (SELECT i.span_id FROM spans AS i)",
            PID,
        )
        assert _trace_ids(rendered) == {"o": ["outer"], "i": []}

    def test_a_cte_body_is_its_own_scope(self) -> None:
        rendered, _ = scope_and_render(
            "WITH x AS (SELECT span_id FROM spans WHERE trace_id = 'abc') SELECT count() FROM x",
            PID,
        )
        assert _trace_ids(rendered) == {"spans": ["abc"]}

    def test_a_cte_body_read_alone_still_hoists_when_joined_elsewhere(self) -> None:
        # The bare `trace_id` outside names `e`, the left table, so only the
        # body's own filter narrows a spans call.
        rendered, _ = scope_and_render(
            "WITH e AS (SELECT trace_id, name FROM spans AS f WHERE f.trace_id = 'abc')"
            " SELECT count() FROM e JOIN spans AS s ON e.name = s.name WHERE trace_id = 'abc'",
            PID,
        )
        assert _trace_ids(rendered) == {"f": ["abc"], "s": []}

    @pytest.mark.parametrize(
        "sql",
        [
            "SELECT count() FROM traces",
            "SELECT count() FROM traces WHERE trace_id = 'abc'",
            JOIN + "s.trace_id = 'abc' AND t.trace_id = 'abc'",
        ],
        ids=["traces alone", "traces filtered by trace_id", "join"],
    )
    def test_traces_calls_never_carry_trace_ids(self, sql: str) -> None:
        rendered, _ = scope_and_render(sql, PID)
        calls = [args for view, _, args in _view_calls(rendered) if view == "traces_public_v1"]
        assert calls
        for arguments in calls:
            assert set(arguments) == {"project_id", "start_time", "end_time"}

    def test_a_literal_with_a_quote_and_a_backslash_round_trips(self) -> None:
        sql = r"SELECT count() FROM spans WHERE trace_id = 'it\'s a\\b'"
        written = _where(sql).this.expression.this
        assert written == "it's a\\b"
        rendered, _ = scope_and_render(sql, PID)
        assert _trace_ids(rendered) == {"spans": [written]}
        assert _where(rendered).this.expression.this == written


HAVING_REFUSED = [
    (
        "bare range",
        "SELECT span_id, span_start_time FROM spans"
        " HAVING span_start_time >= '2026-09-01 00:00:00'"
        " AND span_start_time < '2026-09-02 00:00:00'",
    ),
    (
        "single lower bound",
        "SELECT span_id, span_start_time FROM spans HAVING span_start_time >= '2026-09-01'",
    ),
    (
        "wrapped in scalar function",
        "SELECT span_id, span_start_time FROM spans HAVING toDate(span_start_time) = '2026-09-01'",
    ),
    (
        "qualified column",
        "SELECT s.span_id, s.span_start_time FROM spans AS s"
        " HAVING s.span_start_time >= '2026-09-01'",
    ),
    (
        "narrower HAVING alongside a wider WHERE",
        "SELECT span_id, span_start_time FROM spans"
        " WHERE span_start_time >= '2026-09-01' AND span_start_time < '2026-09-02'"
        " HAVING span_start_time >= '2026-09-01 12:00:00'",
    ),
    (
        "traces table",
        "SELECT trace_id, trace_start_time FROM traces HAVING trace_start_time >= '2026-09-01'",
    ),
    (
        "bare column even when another CTE defines the same alias",
        "WITH other AS (SELECT 'x' AS span_start_time FROM spans)"
        " SELECT span_id, span_start_time FROM spans HAVING span_start_time >= '2026-09-01'",
    ),
    (
        "bare column even when a non-scalar CTE shares the column name",
        "WITH span_start_time AS (SELECT 1)"
        " SELECT span_id, span_start_time FROM spans HAVING span_start_time >= '2026-09-01'",
    ),
    (
        "bare column even when a regular JOIN table uses the column name as alias",
        "WITH e AS (SELECT trace_id FROM traces)"
        " SELECT s.span_id, s.span_start_time FROM spans AS s"
        " JOIN e AS span_start_time ON s.trace_id = span_start_time.trace_id"
        " HAVING span_start_time >= '2026-09-01'",
    ),
    (
        "pass-through projection alias wrapping the raw time column",
        "SELECT s.span_id, s.span_start_time AS span_start_time FROM spans AS s"
        " HAVING span_start_time >= '2026-09-01'",
    ),
    (
        "wrapped projection alias around the raw time column",
        "SELECT s.span_id, toDate(s.span_start_time) AS span_start_time FROM spans AS s"
        " HAVING span_start_time >= '2026-09-01'",
    ),
    (
        "scalar WITH alias wrapping the raw time column",
        "WITH s.span_start_time AS span_start_time"
        " SELECT s.span_id FROM spans AS s HAVING span_start_time >= '2026-09-01'",
    ),
    (
        "ARRAY JOIN alias wrapping the raw time column",
        "SELECT span_id FROM spans ARRAY JOIN toDate(span_start_time) AS span_start_time"
        " HAVING span_start_time >= '2026-09-01'",
    ),
    (
        "unqualified time column in HAVING when two public tables are joined",
        "SELECT s.span_id, t.trace_id FROM spans AS s"
        " JOIN traces AS t ON s.trace_id = t.trace_id"
        " HAVING span_start_time >= '2026-09-01'",
    ),
]

HAVING_ALLOWED = [
    (
        "aggregate count only",
        "SELECT trace_id, count() AS n FROM spans GROUP BY trace_id HAVING count() > 1",
    ),
    (
        "standard aggregate max",
        "SELECT trace_id, max(span_start_time) AS last_t FROM spans"
        " GROUP BY trace_id HAVING max(span_start_time) >= '2026-09-01'",
    ),
    (
        "standard aggregate min",
        "SELECT trace_id, min(span_start_time) AS first_t FROM spans"
        " GROUP BY trace_id HAVING min(span_start_time) < '2026-09-02'",
    ),
    (
        "ClickHouse combinator maxIf",
        "SELECT trace_id FROM spans GROUP BY trace_id"
        " HAVING maxIf(span_start_time, status = 'ERROR') >= '2026-09-01'",
    ),
    (
        "ClickHouse argMax",
        "SELECT trace_id FROM spans GROUP BY trace_id"
        " HAVING argMax(span_start_time, duration_ms) >= '2026-09-01'",
    ),
    (
        "ClickHouse any",
        "SELECT trace_id FROM spans GROUP BY trace_id HAVING any(span_start_time) >= '2026-09-01'",
    ),
    (
        "ClickHouse countIf",
        "SELECT trace_id FROM spans GROUP BY trace_id"
        " HAVING countIf(span_start_time >= '2026-09-01') > 0",
    ),
    (
        "aggregate FILTER (WHERE ...)",
        "SELECT trace_id FROM spans GROUP BY trace_id"
        " HAVING count() FILTER (WHERE span_start_time >= '2026-09-01') > 0",
    ),
    (
        "aggregate alias shadowing column name",
        "SELECT trace_id, max(span_start_time) AS span_start_time FROM spans"
        " GROUP BY trace_id HAVING span_start_time >= '2026-09-01'",
    ),
    (
        "scalar WITH alias shadowing column name",
        "WITH toDateTime('2026-09-01 00:00:00') AS span_start_time"
        " SELECT span_id FROM spans HAVING span_start_time >= '2026-09-01 00:00:00'",
    ),
    (
        "ARRAY JOIN alias shadowing column name",
        "SELECT span_id FROM spans ARRAY JOIN mapKeys(metadata) AS span_start_time"
        " HAVING span_start_time >= 'foo'",
    ),
    (
        "subquery inside HAVING scoped by its own WHERE",
        "SELECT span_id FROM spans GROUP BY span_id HAVING span_id IN"
        " (SELECT span_id FROM spans WHERE span_start_time >= '2026-09-01')",
    ),
]

JOIN_ON_REFUSED = [
    (
        "implicit inner join on spans time",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= '2026-09-01'",
    ),
    (
        "explicit INNER JOIN on traces time",
        "SELECT s.span_id FROM spans AS s INNER JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND t.trace_start_time < '2026-09-02'",
    ),
    (
        "LEFT JOIN on right-side time",
        "SELECT s.span_id FROM spans AS s LEFT JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND t.trace_start_time >= '2026-09-01'",
    ),
    (
        "LEFT JOIN on left-side time",
        "SELECT s.span_id FROM spans AS s LEFT JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= '2026-09-01'",
    ),
    (
        "RIGHT JOIN on time",
        "SELECT s.span_id FROM spans AS s RIGHT JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= '2026-09-01'",
    ),
    (
        "FULL JOIN on time",
        "SELECT s.span_id FROM spans AS s FULL JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= '2026-09-01'",
    ),
    (
        "CROSS JOIN with ON time",
        "SELECT s.span_id FROM spans AS s CROSS JOIN traces AS t"
        " ON s.span_start_time >= '2026-09-01'",
    ),
    (
        "mirrored constant comparison",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND '2026-09-01' <= s.span_start_time",
    ),
    (
        "BETWEEN with constant bounds",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id"
        " AND s.span_start_time BETWEEN '2026-09-01' AND '2026-09-02'",
    ),
    (
        "BETWEEN with one constant bound",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id"
        " AND s.span_start_time BETWEEN '2026-09-01' AND t.trace_start_time",
    ),
    (
        "IN with constant literal",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time IN ('2026-09-01')",
    ),
    (
        "wrapped in scalar function against constant",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND toDate(s.span_start_time) = '2026-09-01'",
    ),
    (
        "disjunction OR containing constant time comparison",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND (s.span_start_time >= '2026-09-01' OR s.name = 'x')",
    ),
    (
        "bracketed join in FROM",
        "SELECT s.span_id FROM (spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= '2026-09-01')",
    ),
    (
        "self-join on time constant",
        "SELECT a.span_id FROM spans AS a JOIN spans AS b"
        " ON a.parent_span_id = b.span_id AND a.span_start_time >= '2026-09-01'",
    ),
    (
        "tuple comparison against constants",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON (s.span_start_time, t.trace_start_time) = ('2026-09-01', '2026-09-02')",
    ),
    (
        "reversed BETWEEN with constant target",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id"
        " AND '2026-09-01' BETWEEN s.span_start_time AND '2026-09-02'",
    ),
    (
        "reversed IN with constant target",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND '2026-09-01' IN (s.span_start_time)",
    ),
    (
        "single-value IN stored in field arg",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time IN toDateTime('2026-09-01')",
    ),
    (
        "right-nested bracketed join inside JOIN (...)",
        "SELECT s.span_id FROM spans AS s JOIN"
        " (traces AS t JOIN spans AS s2 ON t.trace_id = s2.trace_id"
        " AND s2.span_start_time >= '2026-09-01') ON s.trace_id = t.trace_id",
    ),
    (
        "LIKE on formatted time column in JOIN ON",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND toString(s.span_start_time) LIKE '2026-09%'",
    ),
    (
        "ILIKE on formatted time column in JOIN ON",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND toString(s.span_start_time) ILIKE '2026-09%'",
    ),
    (
        "scalar WITH constant alias bound in JOIN ON",
        "WITH toDateTime('2026-09-01') AS cutoff"
        " SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= cutoff",
    ),
    (
        "chained scalar WITH constant alias bound in JOIN ON",
        "WITH toDateTime('2026-09-01') AS cutoff1, cutoff1 AS cutoff2"
        " SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= cutoff2",
    ),
    (
        "chained derived scalar WITH constant alias bound in JOIN ON",
        "WITH toDateTime('2026-09-01') AS cutoff1, cutoff1 + INTERVAL 1 DAY AS cutoff2"
        " SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= cutoff2",
    ),
    (
        "compound expression with scalar WITH constant alias in JOIN ON",
        "WITH toDateTime('2026-09-01') AS cutoff"
        " SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= cutoff + INTERVAL 1 DAY",
    ),
    (
        "outer scalar WITH constant inherited by nested JOIN subquery ON",
        "WITH toDateTime('2026-09-01') AS cutoff"
        " SELECT s1.span_id FROM spans AS s1 JOIN ("
        "SELECT s2.trace_id FROM traces AS t JOIN spans AS s2"
        " ON s2.trace_id = t.trace_id AND s2.span_start_time >= cutoff"
        ") AS sub ON sub.trace_id = s1.trace_id",
    ),
    (
        "scalar subquery bound in JOIN ON",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= (SELECT toDateTime('2026-09-01'))",
    ),
    (
        "compound expression with scalar subquery bound in JOIN ON",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id"
        " AND s.span_start_time >= (SELECT toDateTime('2026-09-01')) + INTERVAL 1 DAY",
    ),
    (
        "obfuscated subtraction with unrelated table column in JOIN ON",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time - length(t.name) * 0 >= '2026-09-01'",
    ),
    (
        "obfuscated dateDiff minus unrelated table column in JOIN ON",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id"
        " AND dateDiff('second', s.span_start_time, toDateTime('2026-09-01'))"
        " - length(t.name) * 0 <= 60",
    ),
    (
        "dateDiff against constant in JOIN ON",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id"
        " AND abs(dateDiff('second', s.span_start_time, toDateTime('2026-09-01'))) <= 60",
    ),
    (
        "coalesce mixing two tables against constant in JOIN ON",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id"
        " AND coalesce(s.span_start_time, t.trace_start_time) >= '2026-09-01'",
    ),
    (
        "unqualified time column in JOIN ON when two public tables are joined",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND span_start_time >= '2026-09-01'",
    ),
]

JOIN_ON_ALLOWED = [
    (
        "column-to-column join condition",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= t.trace_start_time",
    ),
    (
        "ASOF JOIN on timestamps",
        "SELECT s.span_id FROM spans AS s ASOF JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= t.trace_start_time",
    ),
    (
        "abs(dateDiff) between two tables against constant",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id"
        " AND abs(dateDiff('second', s.span_start_time, t.trace_start_time)) <= 60",
    ),
    (
        "dateDiff BETWEEN constants across two tables",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id"
        " AND dateDiff('millisecond', t.trace_start_time, s.span_start_time) BETWEEN 0 AND 5000",
    ),
    (
        "timestamp subtraction across two tables against INTERVAL",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id"
        " AND s.span_start_time - t.trace_start_time < INTERVAL 1 HOUR",
    ),
    (
        "scalar WITH alias for another table's column in JOIN ON",
        "WITH t.trace_start_time AS t_start"
        " SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= t_start",
    ),
    (
        "chained scalar WITH alias for another table's column in JOIN ON",
        "WITH t.trace_start_time AS t_start1, t_start1 AS t_start2"
        " SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time >= t_start2",
    ),
    (
        "filtered subquery on joined table",
        "SELECT s.span_id FROM spans AS s JOIN"
        " (SELECT trace_id FROM traces WHERE trace_start_time >= '2026-09-01') AS t"
        " ON s.trace_id = t.trace_id",
    ),
    (
        "time filter on a joined CTE column",
        "WITH e AS (SELECT trace_id, span_start_time FROM spans)"
        " SELECT s.span_id FROM e JOIN spans AS s"
        " ON e.trace_id = s.trace_id AND e.span_start_time >= '2026-09-01'",
    ),
    (
        "time column in IS NOT NULL check",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.span_start_time IS NOT NULL",
    ),
    (
        "standard equality join with WHERE time window",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t ON s.trace_id = t.trace_id"
        " WHERE s.span_start_time >= '2026-09-01' AND t.trace_start_time >= '2026-09-01'",
    ),
    (
        "BETWEEN on a non-time column in JOIN ON",
        "SELECT s.span_id FROM spans AS s JOIN traces AS t"
        " ON s.trace_id = t.trace_id AND s.duration_ms BETWEEN 1 AND 10",
    ),
]


class TestUnscopedHavingAndJoinOn:
    """Time filters in HAVING and JOIN ... ON must not bypass dedup-window scoping."""

    @pytest.mark.parametrize(("case", "sql"), HAVING_REFUSED, ids=[c for c, _ in HAVING_REFUSED])
    def test_having_time_filter_is_refused(self, case: str, sql: str) -> None:
        with pytest.raises(SqlValidationError, match="HAVING"):
            scope_and_render(sql, PID)

    @pytest.mark.parametrize(("case", "sql"), HAVING_ALLOWED, ids=[c for c, _ in HAVING_ALLOWED])
    def test_having_aggregate_and_aliased_time_stay_allowed(self, case: str, sql: str) -> None:
        rendered, _ = scope_and_render(sql, PID)
        assert "_public_v1(" in rendered

    @pytest.mark.parametrize(("case", "sql"), JOIN_ON_REFUSED, ids=[c for c, _ in JOIN_ON_REFUSED])
    def test_join_on_constant_time_filter_is_refused(self, case: str, sql: str) -> None:
        with pytest.raises(SqlValidationError, match="JOIN \\.\\.\\. ON"):
            scope_and_render(sql, PID)

    @pytest.mark.parametrize(("case", "sql"), JOIN_ON_ALLOWED, ids=[c for c, _ in JOIN_ON_ALLOWED])
    def test_join_on_column_conditions_stay_allowed(self, case: str, sql: str) -> None:
        rendered, _ = scope_and_render(sql, PID)
        assert "_public_v1(" in rendered
