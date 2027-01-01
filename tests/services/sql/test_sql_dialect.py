"""The gateway must run every clause the caller wrote, or refuse the query.

sqlglot keeps one slot per clause, so a clause written twice overwrites the first one
without an error. ClickHouse has one legitimate repeat, ``LIMIT n BY columns`` followed
by a plain ``LIMIT``, which the gateway used to run without the ``LIMIT n BY``.
``tests/integration/test_sql_gateway_clickhouse.py`` checks the rows the same queries
return from a real ClickHouse.
"""

import pytest

from rest.services.sql.errors import SqlValidationError
from rest.services.sql.rewriter import scope_and_render
from rest.services.sql.service import _placeholder_names
from rest.services.sql.validator import validate

PID = "proj_a"


def _rendered(sql: str) -> str:
    return scope_and_render(sql, PID)[0]


class TestLimitBy:
    @pytest.mark.parametrize(
        "written, expected",
        [
            ("LIMIT 2 BY trace_id", "LIMIT 2 BY trace_id"),
            ("LIMIT 2 BY trace_id LIMIT 7", "LIMIT 2 BY trace_id LIMIT 7"),
            ("LIMIT 2 BY trace_id, name LIMIT 7", "LIMIT 2 BY trace_id, name LIMIT 7"),
            # `LIMIT n OFFSET m BY x` and `LIMIT m, n BY x` are the same clause.
            ("LIMIT 1, 2 BY trace_id LIMIT 7", "LIMIT 1, 2 BY trace_id LIMIT 7"),
            ("LIMIT 2 OFFSET 1 BY trace_id LIMIT 7", "LIMIT 1, 2 BY trace_id LIMIT 7"),
            ("LIMIT 2 OFFSET 1 BY trace_id", "LIMIT 1, 2 BY trace_id"),
            # The second LIMIT keeps an offset of its own.
            (
                "LIMIT 2 BY trace_id LIMIT 7 OFFSET 3",
                "LIMIT 2 BY trace_id LIMIT 7 OFFSET 3",
            ),
            (
                "LIMIT 1, 2 BY trace_id LIMIT 3, 7",
                "LIMIT 1, 2 BY trace_id LIMIT 7 OFFSET 3",
            ),
        ],
    )
    def test_both_limits_reach_clickhouse(self, written: str, expected: str) -> None:
        sql = _rendered(f"SELECT span_id FROM spans ORDER BY duration_ms DESC {written}")
        assert sql.endswith(f"ORDER BY duration_ms DESC {expected}")

    @pytest.mark.parametrize(
        "sql",
        [
            "SELECT span_id FROM (SELECT span_id FROM spans LIMIT 2 BY trace_id LIMIT 7) AS d",
            "WITH d AS (SELECT span_id FROM spans LIMIT 2 BY trace_id LIMIT 7) SELECT * FROM d",
            "SELECT trace_id FROM traces WHERE trace_id IN "
            "(SELECT trace_id FROM spans LIMIT 2 BY trace_id LIMIT 7)",
            "SELECT span_id FROM spans LIMIT 2 BY trace_id LIMIT 7 UNION ALL "
            "SELECT span_id FROM spans",
            "SELECT span_id FROM spans UNION ALL "
            "SELECT span_id FROM spans LIMIT 2 BY trace_id LIMIT 7",
        ],
        ids=["derived table", "CTE", "IN subquery", "first UNION arm", "last UNION arm"],
    )
    def test_both_limits_survive_in_a_nested_query(self, sql: str) -> None:
        assert "LIMIT 2 BY trace_id LIMIT 7" in _rendered(sql)

    def test_a_nested_query_does_not_use_up_the_outer_limit(self) -> None:
        sql = _rendered(
            "SELECT span_id FROM spans WHERE trace_id IN (SELECT trace_id FROM traces LIMIT 3) "
            "LIMIT 2 BY trace_id LIMIT 7"
        )
        assert "LIMIT 3)" in sql
        assert sql.endswith("LIMIT 2 BY trace_id LIMIT 7")

    @pytest.mark.parametrize("column", ["project_id", "spans.project_id"])
    def test_the_columns_are_checked_like_any_other(self, column: str) -> None:
        with pytest.raises(SqlValidationError, match="restricted column"):
            validate(f"SELECT span_id FROM spans LIMIT 2 BY {column} LIMIT 7")

    def test_the_functions_are_checked_like_any_other(self) -> None:
        with pytest.raises(SqlValidationError, match="blocked by the security policy"):
            validate("SELECT span_id FROM spans LIMIT 2 BY sleep(3) LIMIT 7")

    def test_a_table_in_it_is_scoped_like_any_other(self) -> None:
        sql = _rendered("SELECT span_id FROM spans LIMIT 1 BY (SELECT count() FROM traces) LIMIT 7")
        assert (
            "LIMIT 1 BY (SELECT count() FROM traces_public_v1(project_id = {scope_project_id: String}"
            in sql
        )

    def test_a_parameter_in_it_counts_as_the_caller_s(self) -> None:
        sql = "SELECT span_id FROM spans LIMIT {per_trace:UInt8} BY trace_id LIMIT 7"
        assert _placeholder_names(sql) == {"per_trace"}


class TestRepeatedClause:
    @pytest.mark.parametrize(
        "clauses, repeat, rest",
        [
            ("WHERE status = 'ERROR'", "WHERE", "span_kind = 'LLM'"),
            ("GROUP BY name", "GROUP BY", "model_name"),
            ("GROUP BY name HAVING count() > 1", "HAVING", "count() > 2"),
            ("ORDER BY name", "ORDER BY", "model_name"),
            ("LIMIT 5", "LIMIT", "7"),
            ("LIMIT 5 OFFSET 1", "OFFSET", "2"),
            # `LIMIT 1, 5` already gives an offset.
            ("LIMIT 1, 5", "OFFSET", "2"),
            ("LIMIT 1 BY name", "LIMIT", "2 BY model_name LIMIT 7"),
            # ClickHouse takes LIMIT BY only before the plain LIMIT.
            ("LIMIT 7", "LIMIT", "2 BY trace_id"),
            ("OFFSET 3", "LIMIT", "2 BY trace_id"),
        ],
    )
    def test_it_is_refused_with_its_position(self, clauses: str, repeat: str, rest: str) -> None:
        upto_repeat = f"SELECT name FROM spans {clauses} {repeat}"
        with pytest.raises(SqlValidationError) as exc:
            validate(f"{upto_repeat} {rest}")
        # The column is where the keyword ends, as in every parse error.
        assert str(exc.value).endswith(f"near line 1, column {len(upto_repeat)}")

    @pytest.mark.parametrize(
        "sql",
        [
            "SELECT name FROM spans WHERE status = 'ERROR' LIMIT 1 "
            "UNION ALL SELECT name FROM spans WHERE status = 'OK' LIMIT 1",
            "SELECT name FROM (SELECT name FROM spans WHERE status = 'ERROR' LIMIT 5) AS d "
            "WHERE name IN (SELECT name FROM traces WHERE name != '' LIMIT 5) LIMIT 5",
            "(SELECT name FROM spans ORDER BY name LIMIT 5) ORDER BY name LIMIT 5",
        ],
        ids=["UNION arms", "nested queries", "around a parenthesised query"],
    )
    def test_the_same_clause_in_another_query_is_not_a_repeat(self, sql: str) -> None:
        validate(sql)
