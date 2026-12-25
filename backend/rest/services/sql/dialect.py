"""The SQL dialect the gateway parses and renders with.

sqlglot keeps one slot per clause on a query, so a clause written twice overwrites the
first one without an error. ClickHouse has one legitimate repeat, ``LIMIT n BY columns``
followed by a plain ``LIMIT``: ``LIMIT 2 BY trace_id LIMIT 10`` was checked, rendered and
run as ``LIMIT 10``. ``GatewayClickHouse`` is sqlglot's ClickHouse with two differences:

* ``LIMIT n BY columns`` has a slot of its own, ``limit_by``, rendered before ``LIMIT``.
* Any other clause written twice is a parse error, as it is in ClickHouse.

Every gateway stage that parses or renders SQL must use it: sqlglot's own ``"clickhouse"``
does not know the ``limit_by`` slot and would leave the clause out of the query.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import ClassVar

import sqlglot.expressions as exp
from sqlglot.dialects.clickhouse import ClickHouse
from sqlglot.tokens import TokenType

_ClauseParser = Callable[[ClickHouse.Parser], tuple[str, exp.Expression | None]]


def _parse_limit(parser: ClickHouse.Parser) -> tuple[str, exp.Expression | None]:
    """Parse a ``LIMIT`` into the ``limit_by`` slot if it has a ``BY``, else into ``limit``."""
    limit = parser._parse_limit()
    if not limit.expressions and not limit.args.get("offset"):
        # `LIMIT n OFFSET m BY columns` means `LIMIT m, n BY columns`, so store it as that.
        index = parser._index
        offset = parser._parse_offset()
        if offset and offset.expressions:
            limit.set("offset", offset.expression)
            limit.set("expressions", offset.expressions)
        else:
            parser._retreat(index)
    return ("limit_by" if limit.expressions else "limit"), limit


def _once(parse: _ClauseParser) -> _ClauseParser:
    """Wrap a clause parser so a slot the query has already filled is a parse error."""

    def parse_clause(parser: GatewayClickHouse.Parser) -> tuple[str, exp.Expression | None]:
        start = parser._curr
        key, clause = parse(parser)
        if clause:
            slots = {key}
            if key == "limit" and clause.args.get("offset"):
                slots.add("offset")  # `LIMIT m, n`
            # ClickHouse takes LIMIT BY only before the plain LIMIT and OFFSET.
            conflicts = slots | {"limit", "offset"} if key == "limit_by" else slots
            if conflicts & parser.filled:
                parser.raise_error("Clause is repeated or out of order", start)
            parser.filled |= slots
        return key, clause

    return parse_clause


class GatewayClickHouse(ClickHouse):
    class Parser(ClickHouse.Parser):
        #: The slots already filled on the query being parsed.
        filled: frozenset[str] = frozenset()

        QUERY_MODIFIER_PARSERS: ClassVar[dict[TokenType, _ClauseParser]] = {
            token: _once(parse)
            for token, parse in {
                **ClickHouse.Parser.QUERY_MODIFIER_PARSERS,
                TokenType.LIMIT: _parse_limit,
            }.items()
        }

        def _parse_query_modifiers(self, this: exp.Expression | None) -> exp.Expression | None:
            # A clause can hold a query of its own, so the outer one's slots come back after.
            outer = self.filled
            self.filled = frozenset(k for k, v in this.args.items() if v) if this else frozenset()
            try:
                return super()._parse_query_modifiers(this)
            finally:
                self.filled = outer

    class Generator(ClickHouse.Generator):
        def offset_limit_modifiers(
            self, expression: exp.Expression, fetch: bool, limit: exp.Fetch | exp.Limit | None
        ) -> list[str]:
            return [
                self.sql(expression, "limit_by"),
                *super().offset_limit_modifiers(expression, fetch, limit),
            ]
