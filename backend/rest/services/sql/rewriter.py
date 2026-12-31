"""Project-scoped SQL AST rewriter + post-rewrite verification (Layer 2 + Layer 3).

Takes SQL that has passed Layer-1 validation and rewrites each whitelisted
logical table reference into its project-scoped, parameterised curated view,
then verifies the rewrite with a fail-closed AST walk.

Public interface
----------------
``USE_BOUND_PARAM : bool``
    When ``True`` (the default) the project_id value is placed in the returned
    bind map and the SQL carries the ClickHouse bound-parameter placeholder
    ``{scope_project_id:String}``.  When ``False`` the value is embedded as a
    SQL literal after passing ``PROJECT_ID_RE`` validation.

``PROJECT_ID_RE : re.Pattern``
    Literal-fallback guard — accepts only alphanumerics plus ``_``, ``:``,
    ``.``, and ``-``.

``scope_and_render(sql, project_id, retention_floor=None) -> (str, dict[str, str])``
    Validate → rewrite → verify → render.  Every injected curated-view call
    carries ``project_id``, ``start_time`` and ``end_time``, and a spans view
    call also carries ``trace_ids``.  When *retention_floor* is given,
    every injected curated-view call's ``start_time`` is raised to at least
    that UTC instant, and Layer-3 verification refuses any call without it.

Sqlglot empirical findings (confirmed by probing before implementation)
-----------------------------------------------------------------------
* ``{scope_project_id:String}`` is represented as
  ``Placeholder(this=Var(this='scope_project_id'),
                kind=DataType(this=Type.TEXT, nested=False, nullable=False))``
  and rendered by the ClickHouse dialect as ``{scope_project_id: String}``
  (sqlglot inserts a space after the colon).
* A parameterised-view table call such as
  ``spans_public_v1(project_id = {scope_project_id:String}) AS spans`` is a
  ``Table`` node whose ``this`` is ``Anonymous(this='spans_public_v1', ...)``.
  ``table.name`` returns ``''`` because ``table.this`` is not an
  ``exp.Identifier``; ``table.alias`` returns the alias string.
* ``tree.transform`` visits ``Table`` nodes inside JOINs, CTE bodies,
  subqueries, and both ``UNION``/``UNION ALL`` arms.
* ARRAY JOIN right-hand sides do NOT produce ``exp.Table`` nodes; they appear
  as ``Alias(Column(...))`` or ``Column(...)`` inside a ``Join``.

This module is pure: no database access, no network, no configuration
dependency, no I/O, no side effects.
"""

from __future__ import annotations

import re
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import sqlglot.expressions as exp
from sqlglot.optimizer.scope import build_scope

from rest.services.sql.errors import SqlValidationError
from rest.services.sql.schema import TABLE_VIEW_MAP
from rest.services.sql.validator import (
    is_blocked_function,
    validate,
)

# ---------------------------------------------------------------------------
# Public interface
# ---------------------------------------------------------------------------

#: When True (the default), the project_id value goes into the returned bind
#: map and the SQL carries the ClickHouse bound-parameter placeholder
#: ``{scope_project_id:String}``.  When False, the project_id is embedded as
#: a SQL literal after passing PROJECT_ID_RE validation.
USE_BOUND_PARAM: bool = True

#: Regex guard for the literal-fallback path.  Accepts only alphanumerics plus
#: ``_``, ``:``, ``.``, and ``-``.  Rejects quotes, semicolons, whitespace,
#: and empty strings.
PROJECT_ID_RE = re.compile(r"^[A-Za-z0-9_:.\-]+$")

# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

#: Curated view names from TABLE_VIEW_MAP, lowercased.  Used for Layer-3
#: verification to recognise injected view-call nodes and to exempt them from
#: the blocked-function re-scan.
_VIEW_NAMES: frozenset[str] = frozenset(v.lower() for v in TABLE_VIEW_MAP.values())

#: The arguments each injected view call carries, each exactly once, by view.
#: Layer 3 refuses a call with any other set: a missing argument fails at
#: execution with Code 456, and an extra or repeated argument means the rewrite
#: went wrong. ClickHouse ignores an argument a view does not declare, so only
#: this check notices ``trace_ids`` on a traces call.
_VIEW_ARGUMENTS: dict[str, frozenset[str]] = {
    TABLE_VIEW_MAP["spans"]: frozenset({"project_id", "start_time", "end_time", "trace_ids"}),
    TABLE_VIEW_MAP["traces"]: frozenset({"project_id", "start_time", "end_time"}),
}

#: The column each curated view bounds its scan on. The views declare
#: ``start_time`` inclusive and ``end_time`` exclusive, applied INSIDE the dedup
#: subquery, so the bounds we pass decide which rows reach the dedup at all.
_TIME_COLUMN: dict[str, str] = {"spans": "span_start_time", "traces": "trace_start_time"}

#: The column a view narrows its scan to when handed ``trace_ids``, applied
#: inside the dedup subquery like the time bounds. Only the spans view declares
#: the argument: its sort key is ``(project_id, trace_id, …)``, so a list of
#: trace IDs lets the primary key skip every other trace.
_TRACE_ID_COLUMN: dict[str, str] = {"spans": "trace_id"}

#: What one table reference is handed: its start, its end and its trace IDs.
_Bounds = tuple[exp.Expression, exp.Expression, list[exp.Literal]]

#: Passed when the caller's query carries no bound we can express exactly. These
#: must sit outside the STORABLE range, not merely outside the plausible one: a
#: row at 1969 or 2150 is storable, and a sentinel inside the domain would hide
#: it from every unbounded query, which the views answered before they took a
#: range. ``2300-01-01`` is not usable as the ceiling because ``toDateTime64``
#: turns it into ``2299-12-31 00:00:00.000`` and would cut off that final day.
_OPEN_START = "1900-01-01 00:00:00.000"
_OPEN_END = "2299-12-31 23:59:59.999"


def _as_bound(value: exp.Expression) -> exp.Expression:
    """Normalise *value* into an instant the view reads the way the caller meant.

    Rendered as ``toTimeZone(toDateTime64(<value>, 3), timezone())``.

    Two reasons, both silent corruption without it. ClickHouse substitutes a view
    argument by rendering the value as text in the value's own timezone and
    parsing that text back in the server's, so a bound written as
    ``toDateTime('2026-09-01 09:00:00', 'Asia/Tokyo')`` reaches the view as
    09:00 UTC rather than the 00:00 UTC the caller meant. Verified on 25.2: the
    caller's own predicate matches 3 rows, the verbatim bound matches 1, this
    form matches 3. A positive offset drops rows from the start of the window and
    widens the end, and widening is the dedup hazard described above.

    It also gives ``greatest`` and ``least`` a common type. Raw bounds of mixed
    kinds raise ``Code: 386`` (no supertype for DateTime and String), and two raw
    strings compare as text, so ``greatest('2026-09-01T00:00:00', '2026-09-01
    12:00:00')`` returns the T form, which is the earlier instant, and the window
    silently widens.
    """
    return exp.Anonymous(
        this="toTimeZone",
        expressions=[
            exp.Anonymous(this="toDateTime64", expressions=[value.copy(), exp.Literal.number(3)]),
            exp.Anonymous(this="timezone", expressions=[]),
        ],
    )


def _next_millisecond(value: exp.Expression) -> exp.Expression:
    """The instant one millisecond after *value*.

    The view's own bounds are ``>= start_time`` and ``<= end_time - 1 ms``, so a
    caller's exclusive lower bound and inclusive upper bound both map onto them by
    shifting one millisecond. Written as an expression rather than a computed
    value because the bound may be relative, such as ``now() - INTERVAL 1 HOUR``,
    and has no value until the server evaluates it.

    Exact at any precision, because ``_as_bound`` truncates to milliseconds after
    the shift. For a caller bound of ``12:00:00.0005``, ``> X`` admits a
    ``DateTime64(3)`` column from ``12:00:00.001``, and the shift gives
    ``toDateTime64(12:00:00.0015, 3)``, which truncates to exactly that. On the
    upper side the view subtracts the millisecond again, so ``<= X`` reaches the
    view as ``<= 12:00:00.000``, which is what ``<= 12:00:00.0005`` admits.
    Verified against ClickHouse 25.2.
    """
    return exp.Add(
        this=value.copy(),
        expression=exp.Anonymous(this="toIntervalMillisecond", expressions=[exp.Literal.number(1)]),
    )


def _open(value: str) -> exp.Expression:
    """The sentinel for a side the caller did not usefully constrain."""
    return _as_bound(exp.Literal.string(value))


def _floor_bound(floor: datetime) -> exp.Expression:
    """Build the normalised UTC bound node for a plan's *retention_floor*.

    Aware datetimes are converted to naive UTC first.  Sub-millisecond digits
    are rounded up to the next whole millisecond so no row earlier than the
    cutoff can ever be admitted, and ``'UTC'`` is passed explicitly because a
    bare string literal would be parsed in the ClickHouse server's timezone.
    """
    if floor.tzinfo is not None and floor.utcoffset() is not None:
        floor = floor.astimezone(UTC).replace(tzinfo=None)
    sub_ms = floor.microsecond % 1000
    if sub_ms:
        floor = floor + timedelta(microseconds=1000 - sub_ms)
    # This timestamp literal is server-computed and digit-only, so it is not an
    # injection surface.
    literal = f"{floor.strftime('%Y-%m-%d %H:%M:%S')}.{floor.microsecond // 1000:03d}"
    return _as_bound(
        exp.Anonymous(
            this="toDateTime64",
            expressions=[
                exp.Literal.string(literal),
                exp.Literal.number(3),
                exp.Literal.string("UTC"),
            ],
        )
    )


def _floored(start: exp.Expression, floor_node: exp.Expression) -> exp.Expression:
    """Raise *start* to at least *floor_node*, keeping the bound flat.

    The open sentinel carries no caller constraint, so it is replaced outright.
    Multiple caller lower bounds are flattened into a single ``greatest`` call
    rather than nested, because Layer-3 verification only accepts one level of
    ``greatest`` over normalised bounds.
    """
    if start == _open(_OPEN_START):
        return floor_node.copy()
    if _call_name(start) == "greatest":
        return exp.Anonymous(
            this="greatest",
            expressions=[*(bound.copy() for bound in start.expressions), floor_node.copy()],
        )
    return exp.Anonymous(
        this="greatest",
        expressions=[start.copy(), floor_node.copy()],
    )


def _is_constant_bound(node: exp.Expression) -> bool:
    """True if *node* can legally be a view argument.

    A parameterised view takes constants. A bound reaching for a column or a
    subquery is refused here and leaves that side open, covering two failures
    that look different and share a cause:

    * ``WHERE s.span_start_time >= t.trace_start_time`` rendered a view argument
      naming another table's column, which fails with ``Code: 456`` because the
      substitution has no value, or ``Code: 47`` for an unknown identifier.
    * ``WHERE span_start_time >= (SELECT max(span_start_time) … FROM spans)``
      carried a whole subquery into the view call. That copy is spliced in during
      the transform and is never itself visited, so the ``spans`` inside it stays
      un-rewritten and Layer 3 correctly refuses the result.

    A scalar ``WITH`` alias is a column node too, so it loses pruning here. That
    is the conservative side of the trade.
    """
    return not any(isinstance(n, (exp.Column, exp.Select, exp.Subquery)) for n in node.walk())


def _is_time_column(node: exp.Expression, column: str, aliases: set[str], qualified: bool) -> bool:
    """True if *node* is the bounding column for the table being rewritten.

    *qualified* is set when the scope selects from more than one public table, in
    which case a bare column reference is ambiguous and is refused rather than
    guessed at. Guessing wrong here would bound one view by the other's predicate.
    """
    if not isinstance(node, exp.Column) or node.name.lower() != column:
        return False
    table = node.table.lower()
    if table:
        return table in aliases
    return not qualified


def _narrowest(bounds: list[exp.Expression], func: str) -> exp.Expression | None:
    """Combine several bounds on the same side into the one the caller implies.

    Two predicates on the same side intersect, so the effective bound is the
    greatest lower bound or the least upper bound. These cannot be compared here,
    because a bound may be an expression such as ``now() - INTERVAL 1 HOUR`` that
    only has a value at execution time, so the comparison is handed to the server.
    """
    if not bounds:
        return None
    if len(bounds) == 1:
        return bounds[0]
    return exp.Anonymous(this=func, expressions=[b.copy() for b in bounds])


def _closed_range(
    column_node: exp.Expression, low: exp.Expression, high: exp.Expression
) -> exp.Expression:
    """``column_node >= low AND column_node <= high``, every part a fresh copy."""
    return exp.And(
        this=exp.GTE(this=column_node.copy(), expression=low.copy()),
        expression=exp.LTE(this=column_node.copy(), expression=high.copy()),
    )


def _desugar_equivalents(
    where: exp.Expression, column: str, aliases: set[str], qualified: bool
) -> exp.Expression:
    """Expand ``BETWEEN`` and ``=`` on the time column into the pair of
    comparisons each one means, on a copy of *where*.

    Both are spellings of a window the extraction below already reads, so this
    changes which queries are refused and nothing about the window a query that
    already ran receives. ``BETWEEN x AND y`` is inclusive on both sides, and
    ``col = x`` is the window that starts and ends at ``x``.

    The column node is copied into each half rather than shared between them.
    Sharing it would give the two comparisons one identity, and the re-walk below
    refuses on identity, so a consumed lower bound would be counted as covering
    an upper bound that was never mapped: ``BETWEEN '2026-09-01' AND
    span_end_time`` would run with its end left open, which is exactly the
    widening this module refuses everywhere else.

    ``!=`` is deliberately absent. It excludes an instant rather than bounding
    one, so there is no window to hand the view and it stays refused.

    Nothing under a ``NOT`` is expanded. A negated predicate names the interval
    the caller excluded, which is no window to hand the view, so those queries
    stay refused.
    """

    def expand(node: exp.Expression) -> exp.Expression:
        # The whole ancestor chain is checked rather than the parent alone.
        # ``col NOT BETWEEN x AND y`` parses as ``Not(this=Between(...))``, but a
        # ``NOT`` further out leaves ``AND`` directly above the node, as in
        # ``NOT (name = 'x' AND col BETWEEN x AND y)``. The transform runs on a
        # copy of the WHERE clause, so the chain ends at that clause. The re-walk
        # below refuses both shapes today; this keeps them refused if the
        # extraction ever learns to descend into ``Not``.
        if node.find_ancestor(exp.Not) is not None:
            return node
        if isinstance(node, exp.Between) and _is_time_column(node.this, column, aliases, qualified):
            return _closed_range(node.this, node.args["low"], node.args["high"])
        if isinstance(node, exp.EQ):
            for time_side, value in ((node.this, node.expression), (node.expression, node.this)):
                if _is_time_column(time_side, column, aliases, qualified):
                    return _closed_range(time_side, value, value)
        return node

    return where.transform(expand)


def _conjuncts(where: exp.Expression) -> Iterator[exp.Expression]:
    """Yield the top-level ``AND`` conjuncts left to right, looking through parentheses.

    Iterative: sqlglot nests one ``And`` per condition, so a long WHERE clause
    would otherwise run past Python's recursion limit.
    """
    pending = [where]
    while pending:
        node = pending.pop()
        if isinstance(node, exp.And):
            pending += (node.expression, node.this)
        elif isinstance(node, exp.Paren):
            pending.append(node.this)
        else:
            yield node


def _extract_time_bounds(
    where: exp.Expression | None, column: str, aliases: set[str], qualified: bool
) -> tuple[exp.Expression | None, exp.Expression | None]:
    """Read the caller's time window out of one scope's WHERE clause.

    Only top-level ``AND`` conjuncts are read. A predicate under ``OR``, or one
    wrapping the column in a function, tells us nothing we can hand to the view
    without widening the window, and widening is not safe: a row admitted on a
    widened boundary enters the view's dedup, can win it as the newest version,
    and is then dropped by the caller's own filter, hiding an older version that
    was genuinely inside the window. Such predicates yield no bound, which leaves
    that side open and reproduces today's behaviour exactly.

    All four comparisons map onto the view's parameters. ``>=`` and ``<`` match
    them directly; ``>`` and ``<=`` are shifted by one millisecond, which is exact
    at any precision and needs no literal parsing. See ``_next_millisecond``.
    ``BETWEEN`` and ``=`` are expanded into those comparisons first, on a copy,
    so they reach the view as the window they already described. See
    ``_desugar_equivalents``.

    Reading them as no bound instead is not the neutral choice it looks like, and
    that is the whole reason they are mapped. A side left open while the other is
    bounded gives the view a window wider than the caller's, which is the hazard
    above: measured on ClickHouse 25.2, one window spelled ``>= A AND < B``
    returned a span whose older version sat inside it, and the identical window
    spelled ``> A - 1ms AND <= B - 1ms`` did not.

    The bound expression is passed through verbatim rather than bound as a
    parameter. A parameter carries a value, and the most common window in this
    product is relative (``now() - INTERVAL 1 HOUR``), which has no value until
    the server evaluates it. The expression has already passed Layer 1.
    """
    if where is None:
        return None, None

    where = _desugar_equivalents(where, column, aliases, qualified)

    starts: list[exp.Expression] = []
    ends: list[exp.Expression] = []
    consumed: set[int] = set()

    def keep(
        side: list[exp.Expression],
        value: exp.Expression,
        column_node: exp.Expression,
        *,
        exclusive: bool = False,
    ) -> None:
        if _is_constant_bound(value):
            side.append(_as_bound(_next_millisecond(value) if exclusive else value))
            consumed.add(id(column_node))

    for node in _conjuncts(where):
        # col >= X, or the mirrored X <= col
        if isinstance(node, exp.GTE) and _is_time_column(node.this, column, aliases, qualified):
            keep(starts, node.expression, node.this)
        elif isinstance(node, exp.LTE) and _is_time_column(
            node.expression, column, aliases, qualified
        ):
            keep(starts, node.this, node.expression)
        # col < X, or the mirrored X > col
        elif isinstance(node, exp.LT) and _is_time_column(node.this, column, aliases, qualified):
            keep(ends, node.expression, node.this)
        elif isinstance(node, exp.GT) and _is_time_column(
            node.expression, column, aliases, qualified
        ):
            keep(ends, node.this, node.expression)
        # col > X, or the mirrored X < col. The view's lower bound is inclusive,
        # so an exclusive one becomes the next millisecond.
        elif isinstance(node, exp.GT) and _is_time_column(node.this, column, aliases, qualified):
            keep(starts, node.expression, node.this, exclusive=True)
        elif isinstance(node, exp.LT) and _is_time_column(
            node.expression, column, aliases, qualified
        ):
            keep(starts, node.this, node.expression, exclusive=True)
        # col <= X, or the mirrored X >= col. The view's upper bound is exclusive
        # and subtracts the millisecond back off, so this lands on exactly X.
        elif isinstance(node, exp.LTE) and _is_time_column(node.this, column, aliases, qualified):
            keep(ends, node.expression, node.this, exclusive=True)
        elif isinstance(node, exp.GTE) and _is_time_column(
            node.expression, column, aliases, qualified
        ):
            keep(ends, node.this, node.expression, exclusive=True)

    # Every mention of the time column in this WHERE has to have become a bound.
    # One that did not is a filter the view cannot be told about, so the view
    # resolves each row over a wider window than the caller asked for and the
    # caller's own filter then drops whichever version won. That is the dedup
    # hazard described above, and it is silent: the row is simply absent, and
    # measured on staging a window spelled with toDateTime() around the column
    # returned nothing where the same window compared directly returned a row.
    # Refusing costs a caller one rewrite and says what to write instead. The
    # message names the rule this loop enforces rather than the mistake it would
    # otherwise have to guess at.
    for node in where.walk():
        if _is_time_column(node, column, aliases, qualified) and id(node) not in consumed:
            raise SqlValidationError(
                "Query filters on a time column in a form that cannot be scoped. A filter "
                f"on `{column}` has to compare it directly against a constant, using `>=`, "
                "`>`, `<`, `<=`, `=` or `BETWEEN`, and has to be joined to the rest of the "
                f"WHERE clause by AND, as in `{column} >= X AND {column} < Y`."
            )

    return _narrowest(starts, "greatest"), _narrowest(ends, "least")


def _extract_trace_ids(
    where: exp.Expression | None, column: str, aliases: set[str], qualified: bool
) -> list[exp.Literal]:
    """Read the trace IDs one scope's WHERE clause restricts the spans table to.

    The view applies them inside its dedup. That is exact because the dedup key
    contains ``trace_id``: every version of a span shares its trace, so leaving
    other traces out first cannot change which version wins.

    Only top-level ``AND`` conjuncts are read, in two shapes: the column compared
    with ``=`` to a string literal, either way round, and the column ``IN`` a
    plain list of string literals. The column is matched by ``_is_time_column``,
    and only in a scope whose one source is the spans table. Anything else,
    such as a predicate under ``OR`` or ``NOT``, ``!=``, ``NOT IN``, a subquery,
    a parameter or a function around the column, yields nothing. Unlike a time
    filter the rewriter cannot read, that is not refused: the view then reads
    every trace, as it did before it took the argument, and the caller's
    predicate, which stays in the WHERE clause, filters the same rows as before.

    Each recognised conjunct alone is exact, since the caller's WHERE clause still
    applies all of them, so the one naming the fewest traces is used. Its values
    keep their order and lose their repeats.
    """
    if where is None:
        return []

    candidates: list[list[exp.Literal]] = []

    def values(node: exp.Expression) -> list[exp.Expression] | None:
        if isinstance(node, exp.EQ):
            for side, value in ((node.this, node.expression), (node.expression, node.this)):
                if _is_time_column(side, column, aliases, qualified):
                    return [value]
        # A plain list only: not GLOBAL IN, and not IN a subquery, UNNEST or function.
        if (
            isinstance(node, exp.In)
            and _is_time_column(node.this, column, aliases, qualified)
            and not any(
                value for key, value in node.args.items() if key not in ("this", "expressions")
            )
        ):
            return node.expressions
        return None

    for node in _conjuncts(where):
        found = values(node) or []
        literals = [value for value in found if isinstance(value, exp.Literal) and value.is_string]
        if found and len(literals) == len(found):
            # Keyed by value: repeats collapse, first-seen order is kept.
            candidates.append(list({literal.this: literal for literal in literals}.values()))

    return min(candidates, key=len, default=[])


def _direct_sources(select: exp.Select) -> list[exp.Expression]:
    """Return table/subquery sources introduced directly by *select*'s FROM/JOINs."""
    sources: list[exp.Expression] = []

    def add(source: exp.Expression | None) -> None:
        if source is None:
            return
        # Bracketed join: `FROM (spans s JOIN traces t ON ...)` wraps the left
        # source and its joins inside a Subquery whose `.this` is not a query.
        if isinstance(source, exp.Subquery) and not isinstance(
            source.this, (exp.Select, exp.Union)
        ):
            add(source.this)
            for join in source.args.get("joins") or []:
                if isinstance(join, exp.Join):
                    add(join.this)
            return
        sources.append(source)

    from_clause = select.args.get("from")
    if isinstance(from_clause, exp.From):
        add(from_clause.this)
        for extra in from_clause.expressions:
            add(extra)
    for join in select.args.get("joins") or []:
        if isinstance(join, exp.Join):
            add(join.this)
    return sources


def _scalar_with_aliases(node: exp.Expression) -> dict[str, exp.Expression]:
    """Return scalar WITH aliases attached directly to *node*."""
    return {
        cte.alias.lower(): cte.this
        for cte in node.ctes
        if cte.args.get("scalar") and cte.alias and isinstance(cte.this, exp.Expression)
    }


def _enclosing_scalar_with_aliases(select: exp.Expression) -> dict[str, exp.Expression]:
    """Return scalar WITH aliases visible on *select* and enclosing set operations."""
    chain: list[exp.Expression] = [select]
    parent = select.parent
    while isinstance(parent, exp.Union):
        chain.append(parent)
        parent = parent.parent
    result: dict[str, exp.Expression] = {}
    for owner in reversed(chain):
        result.update(_scalar_with_aliases(owner))
    return result


def _qualify_filters_on_time(
    qualify: exp.Expression, select: exp.Expression, column: str, aliases: set[str]
) -> bool:
    """True if this scope's QUALIFY predicate filters on *column*.

    A bare reference counts even beside other public tables: the two time
    columns have distinct names, so a bare ``trace_start_time`` beside a
    spans join can only be the traces column (and in a self-join either
    side filtering is the same hazard). That is the opposite of the WHERE
    extraction rule, where guessing wrong would bound a view by the other
    table's predicate; here the only outcome is refusal.

    SELECT projection aliases and scalar WITH aliases from the current scope
    are resolved to their expressions, since ClickHouse resolves a bare name
    to an alias first: ``span_start_time AS t`` (in SELECT or WITH) filtered
    as ``t`` in QUALIFY is a time filter. Correlated subqueries are walked so
    an outer reference such as ``s.span_start_time`` cannot hide behind
    ``EXISTS (...)`` or a scalar subquery, while columns owned or shadowed by
    the subquery's own FROM/JOIN sources are skipped. Inside a window
    definition only PARTITION BY / ORDER BY mentions are exempt; a time
    column consumed by the window function itself, as in
    ``max(span_start_time) OVER ()``, still controls the predicate.
    """

    def select_aliases_of(node: exp.Expression) -> dict[str, exp.Expression]:
        return {
            expr.alias.lower(): expr.this
            for expr in node.expressions
            if isinstance(expr, exp.Alias) and expr.alias and isinstance(expr.this, exp.Expression)
        }

    def scan_children(
        node: exp.Expression,
        active_aliases: frozenset[str],
        allow_bare: bool,
        select_aliases: dict[str, exp.Expression],
        with_aliases: dict[str, exp.Expression],
        seen_select: frozenset[str],
        seen_with: frozenset[str],
    ) -> bool:
        for key, value in node.args.items():
            if key == "with" and isinstance(value, exp.With):
                # Scalar WITH aliases are resolved lazily on reference so an
                # unused alias does not trigger a false positive; tabular CTEs
                # are still scanned for correlated outer references.
                for cte in value.expressions:
                    if (
                        isinstance(cte, exp.CTE)
                        and not cte.args.get("scalar")
                        and isinstance(cte.this, exp.Expression)
                        and scan(
                            cte.this,
                            active_aliases,
                            allow_bare,
                            select_aliases,
                            with_aliases,
                            seen_select,
                            seen_with,
                        )
                    ):
                        return True
                continue
            children = value if isinstance(value, list) else [value]
            for child in children:
                if isinstance(child, exp.Expression) and scan(
                    child,
                    active_aliases,
                    allow_bare,
                    select_aliases,
                    with_aliases,
                    seen_select,
                    seen_with,
                ):
                    return True
        return False

    def scan(
        node: exp.Expression,
        active_aliases: frozenset[str],
        allow_bare: bool,
        select_aliases: dict[str, exp.Expression],
        with_aliases: dict[str, exp.Expression],
        seen_select: frozenset[str],
        seen_with: frozenset[str],
    ) -> bool:
        if isinstance(node, exp.Select):
            inner_with = _scalar_with_aliases(node)
            next_with = {**with_aliases, **inner_with} if inner_with else with_aliases
            next_seen_with = seen_with - inner_with.keys() if inner_with else seen_with

            sources = _direct_sources(node)
            local_names = {src.alias_or_name.lower() for src in sources if src.alias_or_name}
            next_aliases = active_aliases - local_names
            next_allow_bare = allow_bare and (
                not sources
                or all(
                    isinstance(src, exp.Table)
                    and isinstance(src.this, exp.Identifier)
                    and src.name.lower() in _TIME_COLUMN
                    and _TIME_COLUMN[src.name.lower()] != column
                    for src in sources
                )
            )
            inner_select = select_aliases_of(node)
            if sources:
                next_select = inner_select
                next_seen_select: frozenset[str] = frozenset()
            else:
                next_select = {**select_aliases, **inner_select} if inner_select else select_aliases
                next_seen_select = (
                    seen_select - inner_select.keys() if inner_select else seen_select
                )

            return scan_children(
                node,
                next_aliases,
                next_allow_bare,
                next_select,
                next_with,
                next_seen_select,
                next_seen_with,
            )

        if isinstance(node, exp.Union):
            inner_with = _scalar_with_aliases(node)
            next_with = {**with_aliases, **inner_with} if inner_with else with_aliases
            next_seen_with = seen_with - inner_with.keys() if inner_with else seen_with
            return scan_children(
                node,
                active_aliases,
                allow_bare,
                select_aliases,
                next_with,
                seen_select,
                next_seen_with,
            )

        if isinstance(node, exp.Column):
            name = node.name.lower()
            if not node.table:
                if name in select_aliases and name not in seen_select:
                    return scan(
                        select_aliases[name],
                        active_aliases,
                        allow_bare,
                        select_aliases,
                        with_aliases,
                        seen_select | {name},
                        seen_with,
                    )
                if name in with_aliases and name not in seen_with:
                    return scan(
                        with_aliases[name],
                        active_aliases,
                        allow_bare,
                        select_aliases,
                        with_aliases,
                        seen_select,
                        seen_with | {name},
                    )
            return _is_time_column(node, column, set(active_aliases), qualified=not allow_bare)

        if isinstance(node, exp.Window):
            # PARTITION BY / ORDER BY mentions are exempt and not scanned;
            # the window function itself is not.
            return node.this is not None and scan(
                node.this,
                active_aliases,
                allow_bare,
                select_aliases,
                with_aliases,
                seen_select,
                seen_with,
            )

        return scan_children(
            node,
            active_aliases,
            allow_bare,
            select_aliases,
            with_aliases,
            seen_select,
            seen_with,
        )

    return scan(
        qualify,
        active_aliases=frozenset(aliases),
        allow_bare=True,
        select_aliases=select_aliases_of(select),
        with_aliases=_enclosing_scalar_with_aliases(select),
        seen_select=frozenset(),
        seen_with=frozenset(),
    )


def _bounds_by_table(tree: exp.Expression) -> dict[int, _Bounds]:
    """Map each public table node to the bounds of the scope that owns it: its
    time window and, for the spans table, the trace IDs it is filtered on.

    Extraction is per scope, never a query-wide walk. A global walk lets a
    subquery's predicate bound the outer view call: in
    ``WHERE t >= '2024-01-01' AND id IN (SELECT id FROM traces WHERE t >= '1999-01-01')``
    the outer call would be bounded at 1999, which is still tenant-scoped but
    defeats the pruning the bounds exist to provide.
    """
    bounds: dict[int, _Bounds] = {}
    root = build_scope(tree)
    if root is None:
        return bounds

    # ClickHouse resolves a bare name to an alias before a column of that name, so
    # in a query that uses `trace_id` as an alias, a bare `trace_id` in a WHERE
    # clause may not be the column, and hoisting its literal would drop rows the
    # query returns. Such a query hoists no trace IDs at all, which costs it only
    # the pruning.
    aliased = {node.alias.lower() for node in tree.walk() if isinstance(node, (exp.Alias, exp.CTE))}

    for scope in root.traverse():
        select = scope.expression
        where_arg = select.args.get("where") if isinstance(select, exp.Expression) else None
        where = where_arg.this if isinstance(where_arg, exp.Where) else None
        # Trace IDs are read only in a scope whose one source is the spans table,
        # with no join of any kind (comma joins, ARRAY JOIN and a bracketed join
        # inside FROM included). `references` counts the tables inside brackets
        # too, where `selected_sources` raises if a name repeats. Beside a
        # second source a hoist can change the answer: the qualifier `spans.`
        # matches both sides of an aliased self-join here but only one in
        # ClickHouse, a bare name both sides carry is read from the left table,
        # and narrowing the null-supplying side of an outer join, or the side an
        # ANY, ASOF or SEMI join picks its match from, changes which rows match.
        # A join reads every trace, as it did before.
        joins = select.args.get("joins") if isinstance(select, exp.Expression) else None
        alone = not joins and len(scope.references) == 1

        public = [
            (name, source)
            for name, source in scope.sources.items()
            if isinstance(source, exp.Table)
            and isinstance(source.this, exp.Identifier)
            and source.name.lower() in TABLE_VIEW_MAP
        ]
        qualified = len(public) > 1

        qualify_arg = select.args.get("qualify") if isinstance(select, exp.Expression) else None

        for name, source in public:
            column = _TIME_COLUMN[source.name.lower()]
            aliases = {name.lower(), source.name.lower()}
            if source.alias:
                aliases.add(source.alias.lower())
            # A time filter in QUALIFY is a filter the view cannot be told
            # about: bounds are read from WHERE only, so the view would
            # resolve each row over a wider window than the caller asked for
            # and QUALIFY would then drop whichever version won — the dedup
            # hazard _extract_time_bounds refuses unhoistable WHERE predicates
            # for. Refuse it the same way, and say where the filter belongs.
            # Mentions inside a window definition (ORDER BY / PARTITION BY)
            # are not filters and stay allowed.
            if qualify_arg is not None and _qualify_filters_on_time(
                qualify_arg, select, column, aliases
            ):
                raise SqlValidationError(
                    "Query filters on a time column in a form that cannot be scoped. "
                    f"A filter on `{column}` has to be in the WHERE clause, comparing it "
                    "directly against a constant, using `>=`, `>`, `<`, `<=`, `=` or "
                    f"`BETWEEN`, as in `{column} >= X AND {column} < Y`; a QUALIFY "
                    "filter cannot be scoped."
                )
            start, end = _extract_time_bounds(where, column, aliases, qualified)
            trace_column = _TRACE_ID_COLUMN.get(source.name.lower())
            trace_ids: list[exp.Literal] = []
            if alone and trace_column is not None and trace_column not in aliased:
                trace_ids = _extract_trace_ids(where, trace_column, aliases, qualified)
            bounds[id(source)] = (
                start.copy() if start is not None else _open(_OPEN_START),
                end.copy() if end is not None else _open(_OPEN_END),
                trace_ids,
            )

    return bounds


def _make_placeholder() -> exp.Placeholder:
    """Build the ``{scope_project_id:String}`` ClickHouse bound-parameter node.

    Rendered by the ClickHouse dialect as ``{scope_project_id: String}``
    (sqlglot adds a space after the colon).
    """
    return exp.Placeholder(
        this=exp.Var(this="scope_project_id"),
        kind=exp.DataType(this=exp.DataType.Type.TEXT, nested=False, nullable=False),
    )


def _build_view_table(
    view_name: str,
    alias: exp.TableAlias,
    param_value: exp.Expression,
    start: exp.Expression,
    end: exp.Expression,
    trace_ids: list[exp.Literal] | None = None,
) -> exp.Table:
    """Build ``view_name(project_id = …, start_time = …, end_time = …) AS alias``,
    with ``trace_ids = [...]`` appended when *trace_ids* is not ``None``.

    *trace_ids* is ``None`` for a view that does not declare the argument and a
    list, possibly empty, for one that does: a declared argument the call omits
    fails with Code 456, and an empty list means every trace.

    The resulting ``Table`` node has ``this=Anonymous(this=view_name, ...)``
    (not ``Identifier``), so Layer-3 verification can distinguish injected
    view-call nodes from surviving plain table references.

    *alias* is the ``exp.TableAlias`` node to attach.  The caller passes the
    user's original alias node (copied, including its ``quoted`` metadata) so a
    quoted or reserved-word alias survives the rewrite intact.
    """
    arguments = [
        exp.EQ(
            this=exp.Column(this=exp.Identifier(this="project_id", quoted=False)),
            expression=param_value.copy(),
        ),
        exp.EQ(
            this=exp.Column(this=exp.Identifier(this="start_time", quoted=False)),
            expression=start.copy(),
        ),
        exp.EQ(
            this=exp.Column(this=exp.Identifier(this="end_time", quoted=False)),
            expression=end.copy(),
        ),
    ]
    if trace_ids is not None:
        arguments.append(
            exp.EQ(
                this=exp.Column(this=exp.Identifier(this="trace_ids", quoted=False)),
                expression=exp.Array(expressions=[value.copy() for value in trace_ids]),
            )
        )
    return exp.Table(this=exp.Anonymous(this=view_name, expressions=arguments), alias=alias)


def _rewrite_table(
    node: exp.Table,
    cte_aliases: set[str],
    param_value: exp.Expression,
    bounds: dict[int, _Bounds] | None = None,
    floor: exp.Expression | None = None,
) -> exp.Expression:
    """Rewrite a single whitelisted physical ``exp.Table`` to its curated view.

    Returns the replacement node on a match, or *node* unchanged otherwise.

    This function is module-level so that the Layer-3 fail-closed path can be
    exercised in tests by monkeypatching ``rewriter._rewrite_table``.  The
    lambda in ``scope_and_render`` looks up the name in module globals each
    time it is called, so ``monkeypatch.setattr(rewriter, '_rewrite_table', …)``
    takes effect immediately.
    """
    # Only rewrite simple Identifier-backed table references (not view calls,
    # not table functions).
    if not isinstance(node.this, exp.Identifier):
        return node
    table_name = node.name.lower()
    # CTE aliases are not physical tables; leave them unchanged.
    if table_name in cte_aliases:
        return node
    # Only rewrite tables in the whitelist.
    if table_name not in TABLE_VIEW_MAP:
        return node
    view_name = TABLE_VIEW_MAP[table_name]
    # Preserve the user's original alias node, including its quoting metadata, so
    # a quoted or reserved-word alias (e.g. ``FROM spans AS "weird alias"``)
    # survives the rewrite.  Fall back to the bare table name so that un-aliased
    # ``FROM spans`` becomes ``… AS spans``.
    original_alias = node.args.get("alias")
    if original_alias is not None:
        alias_node = original_alias.copy()
    else:
        alias_node = exp.TableAlias(this=exp.Identifier(this=table_name, quoted=False))
    start, end, trace_ids = (bounds or {}).get(id(node), (_open(_OPEN_START), _open(_OPEN_END), []))
    if floor is not None:
        start = _floored(start, floor)
    return _build_view_table(
        view_name,
        alias_node,
        param_value,
        start,
        end,
        trace_ids=trace_ids if table_name in _TRACE_ID_COLUMN else None,
    )


# ---------------------------------------------------------------------------
# Layer-3 post-rewrite verification
# ---------------------------------------------------------------------------


def _call_name(node: exp.Expression) -> str | None:
    """The lowercased name of a call the rewriter built, or None for anything else."""
    if isinstance(node, exp.Anonymous) and isinstance(node.this, str):
        return node.this.lower()
    return None


def _is_reserved_placeholder(node: exp.Expression) -> bool:
    """True for a bound parameter in the namespace reserved for tenant scoping.

    The same rule as the validator's, applied again because Layer 3 does not
    assume Layer 1 saw this tree.
    """
    if not isinstance(node, exp.Placeholder):
        return False
    var = node.this
    name = (var.name if isinstance(var, exp.Expression) else str(var or "")).lower()
    return name == "project_id" or name.startswith("scope_")


def _is_normalised_bound(node: exp.Expression) -> bool:
    """True if *node* is ``toTimeZone(toDateTime64(<value>, 3), timezone())``.

    The value inside is checked independently of ``_is_constant_bound``, so a
    defect in extraction cannot also blind verification: it must reference no
    column, subquery or table, and no reserved parameter. A caller's own
    ``{name:Type}`` parameter is allowed, since it is a value.
    """
    if _call_name(node) != "totimezone" or len(node.expressions) != 2:
        return False
    inner, zone = node.expressions
    if _call_name(zone) != "timezone" or zone.expressions:
        return False
    if _call_name(inner) != "todatetime64" or len(inner.expressions) != 2:
        return False
    value, precision = inner.expressions
    if not (isinstance(precision, exp.Literal) and precision.is_number and precision.this == "3"):
        return False
    return not any(
        isinstance(n, (exp.Column, exp.Select, exp.Subquery, exp.Table))
        or _is_reserved_placeholder(n)
        for n in value.walk()
    )


def _is_verified_bound(node: exp.Expression, combiner: str) -> bool:
    """True if *node* is one normalised bound, or several joined by *combiner*.

    The combiner is side-specific: several lower bounds intersect with
    ``greatest`` and several upper bounds with ``least``. The opposite function
    would widen the window, which the rewriter never does on purpose.
    """
    if _is_normalised_bound(node):
        return True
    return (
        _call_name(node) == combiner
        and len(node.expressions) >= 2
        and all(_is_normalised_bound(bound) for bound in node.expressions)
    )


def _is_trace_id_list(node: exp.Expression) -> bool:
    """True if *node* is an array of string literals.

    Checked independently of extraction, as the time bounds are, so a column,
    function, subquery or parameter in the list fails closed whatever put it there.
    """
    return isinstance(node, exp.Array) and all(
        isinstance(value, exp.Literal) and value.is_string for value in node.expressions
    )


def _verify_view_call(
    call: exp.Anonymous,
    param_value: exp.Expression,
    floor: exp.Expression | None = None,
) -> exp.Expression:
    """Check one injected view call's arguments, returning its tenant argument.

    Raises ``SqlValidationError`` unless the call carries exactly the arguments
    its view declares (``project_id``, ``start_time`` and ``end_time``, and for
    the spans view ``trace_ids``), the tenant argument is the scope value this
    render bound, both time bounds are in the normalised shape, ``trace_ids`` is
    a list of string literals, and (when *floor* is given) ``start_time`` is
    bounded by *floor*.
    """
    expected = _VIEW_ARGUMENTS.get(_call_name(call) or "", frozenset())
    arguments: dict[str, exp.Expression] = {}
    for argument in call.expressions:
        name = (
            argument.this.name.lower()
            if isinstance(argument, exp.EQ)
            and isinstance(argument.this, exp.Column)
            and not argument.this.table
            else None
        )
        if name not in expected or name in arguments:
            raise SqlValidationError(
                "Post-rewrite verification failed: a view call has unexpected arguments"
            )
        arguments[name] = argument.expression
    if arguments.keys() != expected:
        raise SqlValidationError(
            "Post-rewrite verification failed: a view call is missing an argument"
        )
    if arguments["project_id"] != param_value:
        raise SqlValidationError(
            "Post-rewrite verification failed: a view call is not scoped to the bound project"
        )
    if not (
        _is_verified_bound(arguments["start_time"], "greatest")
        and _is_verified_bound(arguments["end_time"], "least")
    ):
        raise SqlValidationError(
            "Post-rewrite verification failed: a view call carries an unverified time bound"
        )
    if "trace_ids" in arguments and not _is_trace_id_list(arguments["trace_ids"]):
        raise SqlValidationError(
            "Post-rewrite verification failed: a view call carries an unverified trace ID list"
        )
    if floor is not None:
        start_time = arguments["start_time"]
        has_floor = start_time == floor or (
            _call_name(start_time) == "greatest"
            and any(bound == floor for bound in start_time.expressions)
        )
        if not has_floor:
            raise SqlValidationError(
                "Post-rewrite verification failed: "
                "a view call is not bounded by the retention window"
            )
    return arguments["project_id"]


def _verify_rewritten_ast(
    tree: exp.Expression,
    cte_aliases: set[str],
    param_value: exp.Expression,
    floor: exp.Expression | None = None,
) -> None:
    """Walk the rewritten AST and raise ``SqlValidationError`` if any security
    invariant is violated (fail-closed policy).

    Verification is purely AST-based — no substring matching.

    Invariants:
    1. No whitelisted physical table survived un-rewritten (``exp.Table`` with
       ``Identifier`` ``this`` whose name is in ``TABLE_VIEW_MAP`` and is not a
       CTE alias).
    2. Every injected table node names a known curated view (the ``Anonymous``
       ``this.this`` value must be in ``_VIEW_NAMES``).
    3. No blocked function was introduced: re-scan every node with the
       validator's public ``is_blocked_function`` helper.  The injected
       ``*_public_v1`` view-call ``Anonymous`` nodes are not blocked (their
       names are not in the blocklist), so they need no special exemption.
    4. Every injected view call carries exactly the arguments its view
       declares, its tenant argument is *param_value*, its time bounds are
       normalised constants, and a spans call's ``trace_ids`` is a list of
       string literals.
    5. A reserved parameter appears nowhere except as a view call's tenant
       argument, so nothing else in the query can read or displace the scope.
    6. When a retention *floor* is supplied, every injected view call's
       ``start_time`` argument is either *floor* itself or a ``greatest`` call
       containing *floor*, so no query can scan earlier than the retention
       window.
    """
    # --- Invariant 4 & 6: view call arguments and retention floor ------------
    # Collected in a pass of its own, so invariant 5 below knows every tenant
    # argument before it meets a placeholder, whatever order the walk takes.
    tenant_arguments: set[int] = set()
    for node in tree.walk():
        if (
            isinstance(node, exp.Table)
            and isinstance(node.this, exp.Anonymous)
            and _call_name(node.this) in _VIEW_NAMES
        ):
            tenant_arguments.add(id(_verify_view_call(node.this, param_value, floor=floor)))

    for node in tree.walk():
        # --- Invariant 5: reserved parameters only as tenant arguments ---------
        if _is_reserved_placeholder(node) and id(node) not in tenant_arguments:
            raise SqlValidationError(
                "Post-rewrite verification failed: a reserved parameter is used outside the scope"
            )

        # --- Invariant 1 & 2: Table node shape checks -------------------------
        if isinstance(node, exp.Table):
            if isinstance(node.this, exp.Identifier):
                # Plain table reference — must not be a whitelisted table name.
                table_name = node.name.lower()
                if table_name in TABLE_VIEW_MAP and table_name not in cte_aliases:
                    raise SqlValidationError(
                        "Post-rewrite verification failed: a whitelisted table was not rewritten"
                    )
            elif isinstance(node.this, exp.Anonymous):
                # Injected view-call node — must name a known curated view.
                fn_raw = node.this.this
                fn_name = fn_raw.lower() if isinstance(fn_raw, str) else str(fn_raw).lower()
                if fn_name not in _VIEW_NAMES:
                    raise SqlValidationError(
                        "Post-rewrite verification failed: "
                        "unexpected anonymous table reference introduced"
                    )

        # --- Invariant 3: Blocked-function re-scan ----------------------------
        # The injected *_public_v1 view-call Anonymous nodes are not blocked
        # functions (their names are not in the blocklist), so
        # is_blocked_function returns False for them — no special exemption is
        # needed.
        if is_blocked_function(node):
            raise SqlValidationError("Post-rewrite verification failed: blocked function detected")


# ---------------------------------------------------------------------------
# Public entry point
# ---------------------------------------------------------------------------


def scope_and_render(
    sql: str, project_id: str, retention_floor: datetime | None = None
) -> tuple[str, dict[str, str]]:
    """Validate, scope, and render *sql* for *project_id*.

    Args:
        sql: Caller-supplied ClickHouse SQL query.
        project_id: Authenticated project identifier to scope every view call to.
        retention_floor: Earliest instant the caller may read, as a naive UTC
            ``datetime`` (timezone-aware values are converted to naive UTC), or
            ``None`` when the plan has no retention limit.

    Steps
    -----
    1. Layer-1 validate (``validate(sql)``).  Any ``SqlValidationError`` raised
       by the validator propagates unchanged.
    2. Copy the returned AST so the validator's tree is not mutated.
    3. Collect CTE aliases — table references whose name is a CTE alias must
       NOT be rewritten.
    4. Build the parameter-value node:
       - Bound mode: ``Placeholder({scope_project_id:String})``.
         ``bind_map = {"scope_project_id": project_id}``.
       - Literal mode: validate *project_id* with ``PROJECT_ID_RE``
         (raises ``SqlValidationError`` on failure), then
         ``exp.Literal.string(project_id)``.  ``bind_map = {}``.
       Extract each public table's time window, and for spans the trace IDs
       it is filtered on, from its own scope and, when *retention_floor* is
       given, build the UTC floor bound node once.
    5. Layer-2 rewrite: ``tree.transform(_rewrite_table)`` — visits all
       ``exp.Table`` nodes in JOINs, CTE bodies, subqueries, and UNION arms,
       raising each view call's ``start_time`` to at least the retention floor
       when one is active.  ARRAY JOIN right-hand sides are column/alias nodes,
       not ``exp.Table``, so they are untouched.
    6. Layer-3 post-rewrite AST verification (fail closed), including verifying
       that every view call's ``start_time`` carries the retention floor when
       one is supplied.
    7. Render with ``dialect="clickhouse"``.

    Returns
    -------
    ``(rendered_sql, bind_map)``

    In bound-parameter mode, *project_id* MUST NOT appear in *rendered_sql*;
    it appears only in *bind_map* under the key ``"scope_project_id"``.

    Raises
    ------
    ``SqlValidationError``
        On any policy violation (invalid SQL, blocked table/function, unsafe
        *project_id* in literal mode, or Layer-3 verification failure).
    """
    # Step 1 — Layer-1 validate.
    tree = validate(sql)
    # Step 2 — copy so we do not mutate the validator's returned tree.
    tree = tree.copy()

    # Step 3 — collect CTE aliases.
    #
    # This is a flat, query-wide set, deliberately narrower in one respect than
    # the validator's scope-aware resolution: a public table name is removed from
    # it outright. Without that subtraction, a CTE named `spans` anywhere in the
    # query would exempt every `FROM spans` from rewriting -- and Layer 3 would
    # forgive the survivor, because it consults this same set. That query cannot
    # reach here today: validator check 6 rejects a CTE shadowing a public table.
    # But that is an invariant in another module with nothing tying the two
    # together, and the rewriter is the layer holding the tenant boundary. It
    # should not depend on being handed only well-formed input.
    cte_aliases: set[str] = {n.alias.lower() for n in tree.walk() if isinstance(n, exp.CTE)}
    cte_aliases -= set(TABLE_VIEW_MAP)

    # Step 4 — build the parameter-value expression.
    if USE_BOUND_PARAM:
        param_value: exp.Expression = _make_placeholder()
        bind_map: dict[str, str] = {"scope_project_id": project_id}
    else:
        if not PROJECT_ID_RE.fullmatch(project_id):
            raise SqlValidationError("project_id contains characters not permitted in literal mode")
        param_value = exp.Literal.string(project_id)
        bind_map = {}

    # Step 4b — read each table reference's window, and for spans its trace IDs,
    # out of its own scope.
    # Computed before the transform, and keyed on node identity, which is why the
    # transform below runs with copy=False: the tree was already copied at step 2,
    # and a second copy would hand the callback nodes these keys do not match.
    bounds = _bounds_by_table(tree)
    floor_node = _floor_bound(retention_floor) if retention_floor is not None else None

    # Step 5 — Layer-2 rewrite.
    # The lambda looks up ``_rewrite_table`` in module globals on every call,
    # so ``monkeypatch.setattr(rewriter, '_rewrite_table', noop)`` takes effect.
    rewritten = tree.transform(
        lambda node: (
            _rewrite_table(node, cte_aliases, param_value, bounds, floor=floor_node)
            if isinstance(node, exp.Table)
            else node
        ),
        copy=False,
    )

    # Step 6 — Layer-3 post-rewrite verification (AST-based, fail closed).
    _verify_rewritten_ast(rewritten, cte_aliases, param_value, floor=floor_node)

    # Step 7 — render. Comments are not part of the tree the checks above
    # verified, so none is rendered: ClickHouse runs only what was checked.
    return rewritten.sql(dialect="clickhouse", comments=False), bind_map
