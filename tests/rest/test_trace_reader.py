"""Unit tests for read-path cost derivation.

Pure logic — get_model_price is patched, so no DB/ClickHouse is needed.
"""

import threading
import time
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

CLAUDE_PRICES = {
    "input": 0.000003,
    "output": 0.000015,
    "cacheRead": 0.0000003,
    "cacheWrite": 0.00000375,
}


def test_span_cost_details_reconciles_to_cost():
    from rest.services.trace_reader import span_cost_details
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    expected = cost_from_buckets(
        CLAUDE_PRICES,
        TokenBuckets(input_uncached=2000, output=1500, cache_read=6000, cache_write=2000),
    )
    with patch("rest.services.trace_reader.get_model_price", return_value=CLAUDE_PRICES):
        details = span_cost_details(
            "claude-3-5-sonnet-20241022",
            input_tokens=10000,  # gross: 2000 uncached + 6000 read + 2000 write
            output_tokens=1500,
            usage_details={
                "cache_read_tokens": 6000,
                "cache_write_tokens": 2000,
                "reasoning_tokens": 800,
            },
            cost=expected,
        )

    assert sum(details.values()) == pytest.approx(expected)
    assert details["cache_read_cost"] == pytest.approx(6000 * 0.0000003)
    assert details["input_uncached_cost"] == pytest.approx(2000 * 0.000003)


def test_span_cost_details_rebuilds_1h_portion():
    from rest.services.trace_reader import span_cost_details
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    # input 1000 = 100 uncached + 0 read + 900 write; of the 900: 600 @1h, 300 remainder.
    prices = {**CLAUDE_PRICES, "cacheWrite1h": 0.000006}  # 2x the 0.000003 input rate
    expected = cost_from_buckets(
        prices,
        TokenBuckets(
            input_uncached=100,
            output=0,
            cache_read=0,
            cache_write=900,
            cache_write_1h=600,
        ),
    )
    with patch("rest.services.trace_reader.get_model_price", return_value=prices):
        details = span_cost_details(
            "claude-opus-4-7",
            input_tokens=1000,
            output_tokens=0,
            usage_details={
                "cache_read_tokens": 0,
                "cache_write_tokens": 900,
                "cache_write_1h_tokens": 600,
            },
            cost=expected,
        )

    assert sum(details.values()) == pytest.approx(expected)
    # Independent ground truth: 300 remainder @cacheWrite + 600 @cacheWrite1h.
    assert details["cache_write_cost"] == pytest.approx(300 * 0.00000375 + 600 * 0.000006)


def test_span_cost_details_without_1h_key_matches_combined_rate():
    # A stored span with no 1-hour key (every span today) prices its whole write total
    # at the combined cacheWrite rate.
    from rest.services.trace_reader import span_cost_details

    prices = {**CLAUDE_PRICES, "cacheWrite1h": 0.000006}
    with patch("rest.services.trace_reader.get_model_price", return_value=prices):
        details = span_cost_details(
            "claude-opus-4-7",
            input_tokens=1000,
            output_tokens=0,
            usage_details={"cache_read_tokens": 0, "cache_write_tokens": 900},
            cost=100 * 0.000003 + 900 * 0.00000375,
        )
    assert details["cache_write_cost"] == pytest.approx(900 * 0.00000375)


def test_span_cost_details_empty_without_model():
    from rest.services.trace_reader import span_cost_details

    assert span_cost_details(None, 100, 50, {}, 0.001) == {}


def test_span_cost_details_empty_for_unknown_model():
    from rest.services.trace_reader import span_cost_details

    with patch("rest.services.trace_reader.get_model_price", return_value=None):
        assert span_cost_details("mystery-model", 100, 50, {}, 0.001) == {}


def test_span_cost_details_uses_the_short_card_when_that_is_what_was_stored():
    from rest.services.trace_reader import span_cost_details
    from worker.tokens.buckets import TokenBuckets
    from worker.tokens.pricing import cost_from_buckets

    prices = {
        **CLAUDE_PRICES,
        "long": {"threshold": 100, "prices": {"input": 0.00003, "output": 0.00015}},
    }
    expected = cost_from_buckets(
        prices,
        TokenBuckets(input_uncached=200, output=10, cache_read=0, cache_write=0),
        long_context=False,
    )
    with patch("rest.services.trace_reader.get_model_price", return_value=prices):
        details = span_cost_details("claude-haiku-5-5", 200, 10, {}, expected)

    assert details["input_uncached_cost"] == pytest.approx(200 * CLAUDE_PRICES["input"])
    assert sum(details.values()) == pytest.approx(expected)


def test_span_cost_details_only_when_it_sums_to_cost():
    from rest.services.trace_reader import span_cost_details

    with patch("rest.services.trace_reader.get_model_price", return_value=CLAUDE_PRICES):
        listed = 100 * 0.000003 + 50 * 0.000015
        assert sum(span_cost_details("claude", 100, 50, {}, listed).values()) == pytest.approx(
            listed
        )
        # A caller-reported cost the list price cannot explain.
        assert span_cost_details("claude", 100, 50, {}, 0.0123) == {}


# A row with OpenAI-style service-tier rates (Fast is "priority" in responses).
TIERED_ROW = {
    "model_name": "tiered-model",
    "match_pattern": "(?i)^tiered-model$",
    "regional_premium": None,
    "prices": {
        "input": 0.000002,
        "output": 0.00001,
        "cacheRead": 0.0000002,
        "inputPriority": 0.000004,
        "outputPriority": 0.00002,
        "cacheReadPriority": 0.0000004,
        "inputFlex": 0.000001,
        "outputFlex": 0.000005,
    },
}


@pytest.mark.parametrize(
    "tier, rates",
    [
        ("priority", (0.000004, 0.00002, 0.0000004)),
        # Flex lists no cache-read rate here, so cache reads stay on Standard.
        ("flex", (0.000001, 0.000005, 0.0000002)),
    ],
)
def test_span_cost_details_prices_at_the_stored_service_tier(tier, rates):
    from rest.services.trace_reader import TIER_NOT_RECORDABLE, span_cost_details

    input_rate, output_rate, read_rate = rates
    # Gross input 1000 = 700 uncached + 300 cache read; output 200.
    cost = 700 * input_rate + 300 * read_rate + 200 * output_rate
    usage = {"cache_read_tokens": 300, "cache_write_tokens": 0}
    with patch("worker.tokens.pricing._load_cache", lambda: [TIERED_ROW]):
        details = span_cost_details("tiered-model", 1000, 200, usage, cost, tier)
        # Metadata that could not hold a tier: the one card that adds up is used.
        unknown = span_cost_details("tiered-model", 1000, 200, usage, cost, TIER_NOT_RECORDABLE)
        assert unknown == details
        # Metadata that could hold a tier and has none means Standard, which does not
        # add up here.
        assert span_cost_details("tiered-model", 1000, 200, usage, cost) == {}
        # A recorded tier is used as is, even when another tier would add up.
        other = "flex" if tier == "priority" else "priority"
        assert span_cost_details("tiered-model", 1000, 200, usage, cost, other) == {}

    assert sum(details.values()) == pytest.approx(cost)
    assert details["input_uncached_cost"] == pytest.approx(700 * input_rate)
    assert details["cache_read_cost"] == pytest.approx(300 * read_rate)
    assert details["output_cost"] == pytest.approx(200 * output_rate)


# Fast moves cost from output to input, so 100 + 100 tokens cost the same on both.
EVEN_ROW = {
    "model_name": "even-model",
    "match_pattern": "(?i)^even-model$",
    "regional_premium": None,
    "prices": {
        "input": 0.000001,
        "output": 0.000004,
        "inputPriority": 0.000003,
        "outputPriority": 0.000002,
    },
}
EVEN_COST = 100 * 0.000001 + 100 * 0.000004


def test_span_cost_details_reads_a_span_with_no_recorded_tier_as_standard():
    """Metadata that could hold a tier and has none: Standard, even when a tier adds
    up to the same total with a different split."""
    from rest.services.trace_reader import span_cost_details

    with patch("worker.tokens.pricing._load_cache", lambda: [EVEN_ROW]):
        standard = span_cost_details("even-model", 100, 100, {}, EVEN_COST)
        fast = span_cost_details("even-model", 100, 100, {}, EVEN_COST, "priority")

    assert standard["input_uncached_cost"] == pytest.approx(100 * 0.000001)
    assert standard["output_cost"] == pytest.approx(100 * 0.000004)
    assert sum(fast.values()) == pytest.approx(EVEN_COST)
    assert fast["input_uncached_cost"] == pytest.approx(100 * 0.000003)


def test_span_cost_details_shows_no_split_when_the_tier_is_unknown_and_cards_disagree():
    """Metadata that could not hold a tier: Standard and Fast both add up to the cost
    but split it differently, so the real split is unknown and none is shown."""
    from rest.services.trace_reader import TIER_NOT_RECORDABLE, span_cost_details

    with patch("worker.tokens.pricing._load_cache", lambda: [EVEN_ROW]):
        details = span_cost_details("even-model", 100, 100, {}, EVEN_COST, TIER_NOT_RECORDABLE)
    assert details == {}


def test_span_cost_details_shows_the_split_when_the_tier_is_unknown_and_cards_agree():
    """Metadata that could not hold a tier: every card that adds up splits the cost
    the same way (here only input is used, and Fast lists no input rate)."""
    from rest.services.trace_reader import TIER_NOT_RECORDABLE, span_cost_details

    row = {**EVEN_ROW, "prices": {"input": 0.000001, "output": 0.000004, "outputPriority": 0.0}}
    with patch("worker.tokens.pricing._load_cache", lambda: [row]):
        details = span_cost_details("even-model", 100, 0, {}, 100 * 0.000001, TIER_NOT_RECORDABLE)
    assert details["input_uncached_cost"] == pytest.approx(100 * 0.000001)
    assert sum(details.values()) == pytest.approx(100 * 0.000001)


def test_span_path_attribute_names_are_the_sdk_wire_strings():
    """Pin the attribute names: they are a wire contract with both SDKs.

    The SDKs emit these keys and the client reads them back out of span metadata
    to rebuild the tree of an in-flight trace. Nothing else fails if one is
    renamed on one side — live-tree repair just silently stops working — so the
    exact strings are asserted here.
    """
    from shared.span_attributes import (
        SPAN_IDS_PATH,
        SPAN_PATH,
        SPAN_STARTS_PATH,
        SPAN_TREE_ATTRIBUTES,
    )

    assert SPAN_PATH == "traceroot.span.path"
    assert SPAN_IDS_PATH == "traceroot.span.ids_path"
    assert SPAN_STARTS_PATH == "traceroot.span.starts_path"
    assert set(SPAN_TREE_ATTRIBUTES) == {SPAN_PATH, SPAN_IDS_PATH, SPAN_STARTS_PATH}


# ---------------------------------------------------------------------------
# Two-phase loading: get_trace skeleton + get_span_io.
# The ClickHouse client is mocked; we assert on the SQL issued and the dicts
# produced, never touching a real database.
# ---------------------------------------------------------------------------


def _make_service(query_side_effect):
    """Build a TraceReaderService backed by a mock ClickHouse client.

    ``query_side_effect`` is a callable invoked with each query string; it
    returns an object exposing ``result_rows`` (mirroring clickhouse_connect).
    """
    from rest.services.trace_reader import TraceReaderService

    client = MagicMock()
    client.query.side_effect = query_side_effect
    with patch(
        "rest.services.trace_reader.get_clickhouse_client",
        return_value=client,
    ):
        service = TraceReaderService()
    return service, client


def _rows(rows):
    return SimpleNamespace(result_rows=rows)


class TestGetTraceSkeleton:
    def test_spans_query_omits_io_blobs_and_extracts_only_span_path_attrs(self):
        """The spans SELECT must not ship the input/output/metadata blobs.

        `metadata` is read only inside ClickHouse, to extract the SDK span-path
        attributes the client needs to rebuild an in-flight trace's tree; the
        full attribute bag never crosses the wire.
        """
        captured = {}

        def side_effect(query, parameters=None):
            if "FROM traces" in query and "FROM spans" not in query:
                return _rows(
                    [
                        (
                            "abc123",  # trace_id
                            "proj",  # project_id
                            "trace-name",  # name
                            datetime(2024, 1, 1),  # trace_start_time
                            None,  # user_id
                            None,  # session_id
                            None,  # git_ref
                            None,  # git_repo
                            "trace-in",  # input (trace-level, kept)
                            "trace-out",  # output (trace-level, kept)
                            "trace-meta",  # metadata (trace-level, kept)
                        )
                    ]
                )
            # spans query
            captured["spans_query"] = query
            captured["spans_parameters"] = parameters
            return _rows(
                [
                    (
                        "span-1",  # span_id
                        "abc123",  # trace_id
                        None,  # parent_span_id
                        "root",  # name
                        "SPAN",  # span_kind
                        datetime(2024, 1, 1),  # span_start_time
                        datetime(2024, 1, 1),  # span_end_time
                        "OK",  # status
                        None,  # status_message
                        None,  # model_name
                        None,  # cost
                        None,  # input_tokens
                        None,  # output_tokens
                        None,  # total_tokens
                        {},  # usage_details
                        # ClickHouse has already extracted the path attrs; this
                        # is the small object the query re-packs, not the blob.
                        '{"traceroot.span.ids_path":["root-id"],'
                        '"traceroot.span.path":["root","child"]}',  # metadata
                        "file.py",  # git_source_file
                        12,  # git_source_line
                        "fn",  # git_source_function
                        "",  # error_type
                        "",  # priced_service_tier
                    )
                ]
            )

        service, _ = _make_service(side_effect)
        result = service.get_trace("proj", "abc123")

        spans_sql = captured["spans_query"]
        # The inner subquery reads the raw columns; it must not project the
        # input/output blobs. Tokenize on commas so `input_tokens` /
        # `output_tokens` (which legitimately remain) don't trip a substring
        # check, and drop the JSONExtract expressions (they mention `metadata`
        # by design — that is the point of extracting server-side).
        inner_select = spans_sql.split("FROM (")[1].split("FROM spans")[0]
        plain_cols = {
            c.strip()
            for c in inner_select.replace("SELECT", "").split(",")
            if "JSONExtract" not in c and "(" not in c and ")" not in c
        }
        assert "input" not in plain_cols
        assert "output" not in plain_cols
        assert "metadata" not in plain_cols
        # The token columns (which share a prefix with the blobs) are still there.
        assert "input_tokens" in plain_cols
        assert "output_tokens" in plain_cols

        # The attributes the client consumes are extracted, by wire name.
        # starts_path is deliberately NOT here: ingest preserves it and the live
        # stream carries it, but nothing reads it yet, so the read path does not
        # pay to extract and ship it. It lands with the code that uses it.
        from shared.span_attributes import SPAN_IDS_PATH, SPAN_PATH, SPAN_STARTS_PATH

        assert f"'{SPAN_IDS_PATH}'" in spans_sql
        assert f"'{SPAN_PATH}'" in spans_sql
        assert f"'{SPAN_STARTS_PATH}'" not in spans_sql

        # Guards the nested-query trap: the outer SELECT re-packs the extracted
        # columns by alias, so every alias it reads must be projected by the
        # subquery. Adding a column to one SELECT list and not the other is a
        # ClickHouse UNKNOWN_IDENTIFIER at runtime — i.e. every trace open 500s.
        outer_select = spans_sql.split("FROM (")[0]
        for alias in ("tree_ids_path", "tree_name_path", "priced_service_tier"):
            assert f"AS {alias}" in inner_select, f"{alias} not projected by the subquery"
            assert alias in outer_select, f"{alias} not read by the outer SELECT"
        # Uses dedup subquery instead of FINAL for better read performance.
        assert "LIMIT 1 BY span_id" in spans_sql
        assert "ch_update_time DESC" in spans_sql
        assert "FROM spans FINAL" not in spans_sql
        # Bound by the already-read trace_start_time so ClickHouse can prune
        # monthly span partitions before the trace.
        from rest.services.trace_reader import TRACE_SPAN_LOOKBACK_HOURS

        lower_bound_sql = (
            "span_start_time >= {trace_start_time:DateTime64(3)} "
            f"- INTERVAL {TRACE_SPAN_LOOKBACK_HOURS} HOUR"
        )
        assert lower_bound_sql in spans_sql
        assert captured["spans_parameters"] == {
            "project_id": "proj",
            "trace_id": "abc123",
            "trace_start_time": datetime(2024, 1, 1),
        }

        # Resulting span dict carries NO input/output keys, and passes the
        # server-extracted span-path object through as `metadata`.
        span = result["spans"][0]
        assert "input" not in span
        assert "output" not in span
        assert span["metadata"] == (
            '{"traceroot.span.ids_path":["root-id"],"traceroot.span.path":["root","child"]}'
        )
        assert span["span_id"] == "span-1"
        assert span["git_source_file"] == "file.py"
        assert span["git_source_line"] == 12
        assert span["git_source_function"] == "fn"
        assert span["error_type"] == ""

        # Trace-level I/O is preserved.
        assert result["input"] == "trace-in"
        assert result["output"] == "trace-out"
        assert result["metadata"] == "trace-meta"

    def test_error_span_carries_error_type_through_to_the_response(self):
        """error_type is the last column, so nothing before it moves; it round-trips."""
        from rest.schemas.traces import SpanResponse

        def side_effect(query, parameters=None):
            if "FROM traces" in query and "FROM spans" not in query:
                trace_row = ("abc123", "proj", "t", datetime(2024, 1, 1)) + (None,) * 7
                return _rows([trace_row])
            return _rows(
                [
                    (
                        "span-1",
                        "abc123",
                        None,
                        "tool.call",
                        "TOOL",
                        datetime(2024, 1, 1),
                        datetime(2024, 1, 1),
                        "ERROR",
                        "connection timed out",
                        None,
                        None,
                        None,
                        None,
                        None,
                        {},
                        None,
                        None,
                        None,
                        None,
                        "TimeoutError",  # error_type
                        "",  # priced_service_tier
                    )
                ]
            )

        service, _ = _make_service(side_effect)
        span = service.get_trace("proj", "abc123")["spans"][0]
        assert span["status"] == "ERROR"
        assert span["error_type"] == "TimeoutError"
        assert SpanResponse.model_validate(span).error_type == "TimeoutError"

    @pytest.mark.parametrize(
        "stored_tier, has_breakdown",
        # A recorded tier is used as is; none recorded means Standard; metadata that
        # could not hold a tier finds the one card that adds up.
        [("priority", True), ("flex", False), ("", False), ("unknown", True)],
    )
    def test_cost_details_use_the_service_tier_stored_in_metadata(self, stored_tier, has_breakdown):
        """The tier ingest priced the span at is read from metadata, by its key."""
        from worker.tokens.pricing import SERVICE_TIER_METADATA_KEY

        fast_cost = 1000 * 0.000004 + 200 * 0.00002
        captured = {}

        def side_effect(query, parameters=None):
            if "FROM traces" in query and "FROM spans" not in query:
                trace_row = ("abc123", "proj", "t", datetime(2024, 1, 1)) + (None,) * 7
                return _rows([trace_row])
            captured["spans_query"] = query
            return _rows(
                [
                    (
                        "span-1",
                        "abc123",
                        None,
                        "chat",
                        "LLM",
                        datetime(2024, 1, 1),
                        datetime(2024, 1, 1),
                        "OK",
                        None,
                        "tiered-model",  # model_name
                        fast_cost,  # cost
                        1000,  # input_tokens
                        200,  # output_tokens
                        1200,  # total_tokens
                        {"cache_read_tokens": 0, "cache_write_tokens": 0},
                        None,
                        None,
                        None,
                        None,
                        "",  # error_type
                        stored_tier,  # priced_service_tier
                    )
                ]
            )

        service, _ = _make_service(side_effect)
        with patch("worker.tokens.pricing._load_cache", lambda: [TIERED_ROW]):
            span = service.get_trace("proj", "abc123")["spans"][0]

        assert SERVICE_TIER_METADATA_KEY == "traceroot.service_tier"
        from rest.services.trace_reader import TIER_NOT_RECORDABLE
        from shared.secret_redaction import METADATA_WITHHELD_KEY

        query = captured["spans_query"]
        assert f"JSONExtractString(ifNull(metadata, ''), '{SERVICE_TIER_METADATA_KEY}')" in query
        # Metadata that is not a JSON object, or was withheld, cannot show the tier.
        assert "JSONType(ifNull(metadata, '')) = 'Object'" in query
        assert f"NOT JSONHas(ifNull(metadata, ''), '{METADATA_WITHHELD_KEY}')" in query
        assert f"'{TIER_NOT_RECORDABLE}'" in query
        assert bool(span["cost_details"]) is has_breakdown
        if has_breakdown:
            assert sum(span["cost_details"].values()) == pytest.approx(fast_cost)
        # The tier is only used to price the breakdown; the response shape is unchanged.
        assert "priced_service_tier" not in span

    def test_returns_none_when_trace_missing(self):
        def side_effect(query, parameters=None):
            return _rows([])

        service, _ = _make_service(side_effect)
        assert service.get_trace("proj", "missing") is None

    def test_spans_query_is_unbounded_when_trace_start_time_is_null(self):
        captured = {}

        def side_effect(query, parameters=None):
            if "FROM traces" in query and "FROM spans" not in query:
                return _rows(
                    [
                        (
                            "abc123",  # trace_id
                            "proj",  # project_id
                            "trace-name",  # name
                            None,  # trace_start_time
                            None,  # user_id
                            None,  # session_id
                            None,  # git_ref
                            None,  # git_repo
                            None,  # input
                            None,  # output
                            None,  # metadata
                        )
                    ]
                )

            captured["spans_query"] = query
            captured["spans_parameters"] = parameters
            return _rows([])

        service, _ = _make_service(side_effect)
        result = service.get_trace("proj", "abc123")

        assert result["spans"] == []
        assert "span_start_time >=" not in captured["spans_query"]
        assert captured["spans_parameters"] == {
            "project_id": "proj",
            "trace_id": "abc123",
        }

    def test_spans_query_normalizes_aware_trace_start_time_to_utc(self):
        captured = {}
        trace_start_time = datetime(
            2024,
            1,
            1,
            12,
            0,
            tzinfo=timezone(timedelta(hours=-8)),
        )

        def side_effect(query, parameters=None):
            if "FROM traces" in query and "FROM spans" not in query:
                return _rows(
                    [
                        (
                            "abc123",  # trace_id
                            "proj",  # project_id
                            "trace-name",  # name
                            trace_start_time,  # trace_start_time
                            None,  # user_id
                            None,  # session_id
                            None,  # git_ref
                            None,  # git_repo
                            None,  # input
                            None,  # output
                            None,  # metadata
                        )
                    ]
                )

            captured["spans_query"] = query
            captured["spans_parameters"] = parameters
            return _rows([])

        service, _ = _make_service(side_effect)
        result = service.get_trace("proj", "abc123")

        assert result["spans"] == []
        from rest.services.trace_reader import TRACE_SPAN_LOOKBACK_HOURS

        lower_bound_sql = (
            "span_start_time >= {trace_start_time:DateTime64(3)} "
            f"- INTERVAL {TRACE_SPAN_LOOKBACK_HOURS} HOUR"
        )
        assert lower_bound_sql in captured["spans_query"]
        assert captured["spans_parameters"] == {
            "project_id": "proj",
            "trace_id": "abc123",
            "trace_start_time": datetime(2024, 1, 1, 20, 0),
        }

    @pytest.mark.parametrize(
        "ch_update_time",
        [
            datetime(1970, 1, 1),
            datetime(1970, 1, 1, tzinfo=UTC),
        ],
    )
    def test_spans_query_is_unbounded_for_placeholder_trace(self, ch_update_time):
        """Placeholder traces (ch_update_time = 1970-01-01) must not prune spans.

        A rootless first batch sets trace_start_time from the earliest span in
        that batch; later batches can still deliver outer/sibling spans starting
        more than TRACE_SPAN_LOOKBACK_HOURS earlier before the root arrives.
        """
        captured = {}

        def side_effect(query, parameters=None):
            if "FROM traces" in query and "FROM spans" not in query:
                return _rows(
                    [
                        (
                            "abc123",  # trace_id
                            "proj",  # project_id
                            "trace-name",  # name
                            datetime(2024, 1, 1, 13, 30),  # trace_start_time
                            None,  # user_id
                            None,  # session_id
                            None,  # git_ref
                            None,  # git_repo
                            None,  # input
                            None,  # output
                            None,  # metadata
                            ch_update_time,  # ch_update_time (placeholder)
                        )
                    ]
                )

            captured["spans_query"] = query
            captured["spans_parameters"] = parameters
            return _rows([])

        service, _ = _make_service(side_effect)
        result = service.get_trace("proj", "abc123")

        assert result["spans"] == []
        assert "span_start_time >=" not in captured["spans_query"]
        assert captured["spans_parameters"] == {
            "project_id": "proj",
            "trace_id": "abc123",
        }

    def test_spans_query_is_bounded_once_real_trace_row_arrives(self):
        captured = {}

        def side_effect(query, parameters=None):
            if "FROM traces" in query and "FROM spans" not in query:
                return _rows(
                    [
                        (
                            "abc123",  # trace_id
                            "proj",  # project_id
                            "trace-name",  # name
                            datetime(2024, 1, 1, 12, 0),  # trace_start_time
                            None,  # user_id
                            None,  # session_id
                            None,  # git_ref
                            None,  # git_repo
                            None,  # input
                            None,  # output
                            None,  # metadata
                            datetime(2024, 1, 1, 13, 31, tzinfo=UTC),
                        )
                    ]
                )

            captured["spans_query"] = query
            captured["spans_parameters"] = parameters
            return _rows([])

        service, _ = _make_service(side_effect)
        result = service.get_trace("proj", "abc123")

        assert result["spans"] == []
        from rest.services.trace_reader import TRACE_SPAN_LOOKBACK_HOURS

        lower_bound_sql = (
            "span_start_time >= {trace_start_time:DateTime64(3)} "
            f"- INTERVAL {TRACE_SPAN_LOOKBACK_HOURS} HOUR"
        )
        assert lower_bound_sql in captured["spans_query"]
        assert captured["spans_parameters"] == {
            "project_id": "proj",
            "trace_id": "abc123",
            "trace_start_time": datetime(2024, 1, 1, 12, 0),
        }


class TestGetTraceSpansIO:
    """Bulk per-span I/O reader: one trace-scoped query, span-id-keyed map,
    column pruning driven by the requested projection."""

    def test_single_query_returns_span_id_keyed_map(self):
        calls = []

        def side_effect(query, parameters=None):
            calls.append((query, parameters))
            return _rows(
                [
                    ("span-1", "in-1", "out-1", "meta-1"),
                    ("span-2", "in-2", "out-2", "meta-2"),
                ]
            )

        service, _ = _make_service(side_effect)
        result = service.get_trace_spans_io(
            "proj", "abc123", frozenset({"input", "output", "metadata"})
        )

        # Exactly one trace-scoped query (no N+1 single-span fan-out).
        assert len(calls) == 1
        query, params = calls[0]
        assert "LIMIT 1 BY span_id" in query
        assert "ch_update_time DESC" in query
        assert "FROM spans FINAL" not in query
        assert params == {"project_id": "proj", "trace_id": "abc123"}
        # No span_id filter — it is trace-wide.
        assert "span_id =" not in query
        # Keyed by span_id, each value carries all requested columns.
        assert result == {
            "span-1": {"input": "in-1", "output": "out-1", "metadata": "meta-1"},
            "span-2": {"input": "in-2", "output": "out-2", "metadata": "meta-2"},
        }

    def test_prunes_to_requested_columns_only(self):
        """A metadata-only projection must SELECT only span_id + metadata."""
        captured = {}

        def side_effect(query, parameters=None):
            captured["query"] = query
            return _rows([("span-1", "meta-1")])

        service, _ = _make_service(side_effect)
        result = service.get_trace_spans_io("proj", "abc123", frozenset({"metadata"}))

        # Extract inner SELECT (after the last "FROM (") to get the actual projected cols.
        inner_select = captured["query"].split("FROM spans")[0].split("FROM (")[-1]
        cols = {c.strip() for c in inner_select.replace("SELECT", "").split(",")}
        assert "span_id" in cols
        assert "metadata" in cols
        assert "input" not in cols
        assert "output" not in cols
        assert result == {"span-1": {"metadata": "meta-1"}}

    def test_empty_columns_skips_query(self):
        """No requested blob columns -> no query issued, empty map."""
        calls = []

        def side_effect(query, parameters=None):
            calls.append(query)
            return _rows([])

        service, _ = _make_service(side_effect)
        result = service.get_trace_spans_io("proj", "abc123", frozenset())
        assert result == {}
        assert calls == []

    def test_null_blobs_pass_through(self):
        def side_effect(query, parameters=None):
            return _rows([("span-1", None, None, None)])

        service, _ = _make_service(side_effect)
        result = service.get_trace_spans_io(
            "proj", "abc123", frozenset({"input", "output", "metadata"})
        )
        assert result == {"span-1": {"input": None, "output": None, "metadata": None}}


class TestGetSpanIO:
    def test_returns_blobs_for_existing_span(self):
        def side_effect(query, parameters=None):
            assert "ch_update_time DESC" in query
            assert "FROM spans FINAL" not in query
            # All three blob columns must be in the SELECT.
            assert "input" in query
            assert "output" in query
            assert "metadata" in query
            assert parameters == {
                "project_id": "proj",
                "trace_id": "abc123",
                "span_id": "span-1",
            }
            return _rows([("span-1", "abc123", "the-input", "the-output", "the-meta")])

        service, _ = _make_service(side_effect)
        result = service.get_span_io("proj", "abc123", "span-1")
        assert result == {
            "span_id": "span-1",
            "trace_id": "abc123",
            "input": "the-input",
            "output": "the-output",
            "metadata": "the-meta",
        }

    def test_returns_none_for_unknown_span(self):
        def side_effect(query, parameters=None):
            return _rows([])

        service, _ = _make_service(side_effect)
        assert service.get_span_io("proj", "abc123", "missing") is None

    def test_null_blobs_pass_through(self):
        def side_effect(query, parameters=None):
            return _rows([("span-1", "abc123", None, None, None)])

        service, _ = _make_service(side_effect)
        result = service.get_span_io("proj", "abc123", "span-1")
        assert result == {
            "span_id": "span-1",
            "trace_id": "abc123",
            "input": None,
            "output": None,
            "metadata": None,
        }

    def test_latest_row_wins_when_span_reingested(self):
        """Asserts the dedup query shape and single-row pass-through.

        Newest-wins ordering is enforced by ClickHouse (ORDER BY ch_update_time
        DESC + LIMIT 1). The mock returns the single post-dedup row; the service
        must surface it without further modification.
        """
        call_count = {"n": 0}

        def side_effect(query, parameters=None):
            call_count["n"] += 1
            assert "ORDER BY ch_update_time DESC" in query
            assert "LIMIT 1" in query
            assert "FROM spans FINAL" not in query
            return _rows([("span-1", "abc123", "new-input", "new-output", "new-meta")])

        service, _ = _make_service(side_effect)
        result = service.get_span_io("proj", "abc123", "span-1")

        assert call_count["n"] == 1
        assert result["input"] == "new-input"
        assert result["output"] == "new-output"
        assert result["metadata"] == "new-meta"

    def test_reads_every_source_by_default(self):
        """The span I/O endpoint serves a span whatever its source."""
        service, client = _make_service(lambda *a, **kw: _rows([]))

        service.get_span_io("proj", "abc123", "span-1")

        assert "source" not in client.query.call_args.args[0]


class TestHasTraces:
    def test_returns_true_when_spans_exist(self):
        service, _ = _make_service(lambda *a, **kw: _rows([(1,)]))
        assert service.has_traces("proj-1") is True

    def test_returns_false_when_no_spans(self):
        service, _ = _make_service(lambda *a, **kw: _rows([]))
        assert service.has_traces("proj-1") is False

    def test_counts_customer_spans_only(self):
        """A project whose only rows are internal self-traces has no traces to show."""
        service, client = _make_service(lambda *a, **kw: _rows([]))
        service.has_traces("proj-1")
        assert "source = 'user'" in client.query.call_args.args[0]

    def test_caches_true_result(self):
        call_count = {"n": 0}

        def side_effect(*a, **kw):
            call_count["n"] += 1
            return _rows([(1,)])

        service, _ = _make_service(side_effect)
        assert service.has_traces("proj-1") is True
        assert service.has_traces("proj-1") is True
        assert call_count["n"] == 1

    def test_evicts_oldest_when_cache_full(self):
        service, _ = _make_service(lambda *a, **kw: _rows([(1,)]))
        service._HAS_TRACES_CACHE_MAX = 2
        service.has_traces("a")
        service.has_traces("b")
        service.has_traces("c")
        assert "a" not in service._has_traces_cache
        assert "c" in service._has_traces_cache


class TestFirstTraceReceiveTime:
    RECEIVED = datetime(2026, 10, 1, 8, 30)

    def test_returns_the_earliest_receive_time(self):
        service, client = _make_service(lambda *a, **kw: _rows([(self.RECEIVED,)]))

        assert service.first_trace_receive_time("proj-1") == self.RECEIVED
        query = client.query.call_args.args[0]
        # The time the worker wrote the span, not the SDK's span start time.
        assert "minOrNull(ch_create_time)" in query
        assert client.query.call_args.kwargs["parameters"] == {"project_id": "proj-1"}

    def test_returns_none_for_a_project_without_spans(self):
        service, _ = _make_service(lambda *a, **kw: _rows([(None,)]))
        assert service.first_trace_receive_time("proj-1") is None

    def test_counts_customer_spans_only(self):
        """A project whose only rows are internal self-traces has not received a trace."""
        service, client = _make_service(lambda *a, **kw: _rows([(None,)]))
        service.first_trace_receive_time("proj-1")
        assert "source = 'user'" in client.query.call_args.args[0]


class TestTraceStartTime:
    OLD = datetime(2020, 1, 1)

    def test_a_missing_root_is_not_cached(self):
        """A trace read before its root arrives still sees the root once it does."""
        answers = iter([_rows([(None,)]), _rows([(self.OLD,)])])
        service, client = _make_service(lambda *a, **kw: next(answers))

        assert service.get_trace_start_time("proj-1", "trace-1") is None
        assert service.get_trace_start_time("proj-1", "trace-1") == self.OLD
        assert client.query.call_count == 2

    def test_a_found_root_is_cached(self):
        service, client = _make_service(lambda *a, **kw: _rows([(self.OLD,)]))

        assert service.get_trace_start_time("proj-1", "trace-1") == self.OLD
        assert service.get_trace_start_time("proj-1", "trace-1") == self.OLD
        assert client.query.call_count == 1

    def test_reads_root_spans_only(self):
        service, client = _make_service(lambda *a, **kw: _rows([]))

        assert service.get_trace_start_time("proj-1", "trace-1") is None
        assert "isNull(parent_span_id)" in client.query.call_args.args[0]

    def test_reads_every_source_by_default(self):
        """Span I/O and the live view judge a trace by its root whatever its source."""
        service, client = _make_service(lambda *a, **kw: _rows([]))

        service.get_trace_start_time("proj-1", "trace-1")

        assert "source" not in client.query.call_args.args[0]


class TestCustomerTraceStartTime:
    OLD = datetime(2020, 1, 1)

    def test_reads_customer_root_spans_only(self):
        service, client = _make_service(lambda *a, **kw: _rows([(self.OLD,)]))

        assert service.get_trace_start_time("proj-1", "trace-1", customer_only=True) == self.OLD
        query = client.query.call_args.args[0]
        assert "isNull(parent_span_id)" in query
        assert "source = 'user'" in query
        assert client.query.call_args.kwargs["parameters"] == {
            "project_id": "proj-1",
            "trace_id": "trace-1",
        }

    def test_a_missing_root_is_not_cached(self):
        answers = iter([_rows([(None,)]), _rows([(self.OLD,)])])
        service, client = _make_service(lambda *a, **kw: next(answers))

        assert service.get_trace_start_time("proj-1", "trace-1", customer_only=True) is None
        assert service.get_trace_start_time("proj-1", "trace-1", customer_only=True) == self.OLD
        assert client.query.call_count == 2

    def test_a_found_root_is_cached_apart_from_the_unscoped_one(self):
        later = self.OLD + timedelta(days=1)
        answers = iter([_rows([(self.OLD,)]), _rows([(later,)])])
        service, client = _make_service(lambda *a, **kw: next(answers))

        assert service.get_trace_start_time("proj-1", "trace-1", customer_only=True) == self.OLD
        assert service.get_trace_start_time("proj-1", "trace-1", customer_only=True) == self.OLD
        # The unscoped read keeps its own entry: one scope never answers for the other.
        assert service.get_trace_start_time("proj-1", "trace-1") == later
        assert client.query.call_count == 2

    def test_the_cache_stays_bounded(self):
        service, _ = _make_service(lambda *a, **kw: _rows([(self.OLD,)]))
        service._TRACE_START_CACHE_MAX = 2

        for trace_id in ("a", "b", "c"):
            service.get_trace_start_time("proj-1", trace_id, customer_only=True)

        assert list(service._trace_start_cache) == [("proj-1", "b", True), ("proj-1", "c", True)]

    def test_two_reads_evicting_at_once_both_succeed(self):
        # The image route and the live view run this reader on worker threads. A
        # second read that evicts between the first one choosing the oldest entry and
        # removing it must not make either read fail.
        service, _ = _make_service(lambda *a, **kw: _rows([(self.OLD,)]))
        service._TRACE_START_CACHE_MAX = 2
        results: dict[str, object] = {}

        def read(trace_id: str) -> None:
            try:
                results[trace_id] = service.get_trace_start_time(
                    "proj-1", trace_id, customer_only=True
                )
            except Exception as error:
                results[trace_id] = error

        other = threading.Thread(target=read, args=("d",))

        class SwitchingCache(dict):
            def pop(self, *args):
                if not other.is_alive() and "d" not in results:
                    # A thread switch here lets the other read evict first. It may
                    # wait for this one instead, so the wait is bounded.
                    other.start()
                    other.join(timeout=0.25)
                return super().pop(*args)

        expiry = time.monotonic() + 3600
        service._trace_start_cache = SwitchingCache(
            {("proj-1", "a", True): (expiry, self.OLD), ("proj-1", "b", True): (expiry, self.OLD)}
        )
        read("c")
        other.join(timeout=5)

        assert results == {"c": self.OLD, "d": self.OLD}
        assert len(service._trace_start_cache) == 2


class TestCustomerTraceEarliestSpanTime:
    OLD = datetime(2020, 1, 1)

    def test_the_earliest_start_of_any_customer_span(self):
        service, client = _make_service(lambda *a, **kw: _rows([(self.OLD,)]))

        assert (
            service.get_trace_earliest_span_time("proj-1", "trace-1", customer_only=True)
            == self.OLD
        )
        query = " ".join(client.query.call_args.args[0].split())
        assert "minOrNull(span_start_time)" in query
        assert "parent_span_id" not in query
        assert "source = 'user'" in query
        # Each span's latest version only, like the other span readers.
        assert "ORDER BY ch_update_time DESC LIMIT 1 BY span_id" in query
        assert client.query.call_args.kwargs["parameters"] == {
            "project_id": "proj-1",
            "trace_id": "trace-1",
        }

    @pytest.mark.parametrize("rows", [[], [(None,)]])
    def test_none_when_the_trace_has_no_span(self, rows):
        service, _ = _make_service(lambda *a, **kw: _rows(rows))

        assert service.get_trace_earliest_span_time("proj-1", "trace-1", customer_only=True) is None

    def test_never_cached(self):
        """An earlier span can still arrive, so every call reads again."""
        later = self.OLD + timedelta(days=1)
        answers = iter([_rows([(later,)]), _rows([(self.OLD,)])])
        service, client = _make_service(lambda *a, **kw: next(answers))

        assert (
            service.get_trace_earliest_span_time("proj-1", "trace-1", customer_only=True) == later
        )
        assert (
            service.get_trace_earliest_span_time("proj-1", "trace-1", customer_only=True)
            == self.OLD
        )
        assert client.query.call_count == 2


class TestTraceEarliestSpanTime:
    OLD = datetime(2020, 1, 1)

    def test_reads_every_source_by_default(self):
        """Span I/O and live read a trace without a source filter, so their retention
        fallback must not skip internal spans either."""
        service, client = _make_service(lambda *a, **kw: _rows([(self.OLD,)]))

        assert service.get_trace_earliest_span_time("proj-1", "trace-1") == self.OLD
        query = " ".join(client.query.call_args.args[0].split())
        assert "minOrNull(span_start_time)" in query
        assert "source" not in query
        assert "ORDER BY ch_update_time DESC LIMIT 1 BY span_id" in query


class TestCustomerSpanIo:
    def test_reads_a_customer_span_only(self):
        service, client = _make_service(
            lambda *a, **kw: _rows([("span-1", "abc123", "the-input", "the-output", "the-meta")])
        )

        assert service.get_span_io("proj", "abc123", "span-1", customer_only=True) == {
            "span_id": "span-1",
            "trace_id": "abc123",
            "input": "the-input",
            "output": "the-output",
            "metadata": "the-meta",
        }
        query = " ".join(client.query.call_args.args[0].split())
        assert "source = 'user'" in query
        assert "ORDER BY ch_update_time DESC LIMIT 1" in query
        assert client.query.call_args.kwargs["parameters"] == {
            "project_id": "proj",
            "trace_id": "abc123",
            "span_id": "span-1",
        }

    def test_none_for_a_span_outside_customer_traffic(self):
        service, _ = _make_service(lambda *a, **kw: _rows([]))

        assert service.get_span_io("proj", "abc123", "span-1", customer_only=True) is None


class TestListTracesRows:
    def test_trace_rows_carry_the_trace_level_metadata_map(self):
        """The list projects the TRACE row's metadata as a map so the UI can render one
        column per key. A trace with no metadata yields an empty map, not null."""
        base = [
            "t1",
            "p1",
            "trace",
            datetime(2026, 6, 1),
            "u1",
            None,
            3,
            1500,
            0,
            "in",
            "out",
            10,
            20,
            0.5,
        ]
        results = iter(
            [
                _rows([base + [{"tenant_id": "acme-corp"}], base + [None]]),
                _rows([[2]]),
            ]
        )
        service, _ = _make_service(lambda *a, **kw: next(results))

        result = service.list_traces(project_id="p1")

        assert result["data"][0]["metadata_map"] == {"tenant_id": "acme-corp"}
        assert result["data"][1]["metadata_map"] == {}

    def test_page_order_breaks_start_time_ties_by_trace_id(self):
        """Traces sharing a start time must page in a fixed order, so OFFSET pages are
        disjoint: without a trace_id tie-breaker a tied trace can be skipped or
        repeated across pages (#1747). Both the paged CTE and the final select carry it.
        """
        results = iter([_rows([]), _rows([[0]])])
        service, client = _make_service(lambda *a, **kw: next(results))

        service.list_traces(project_id="p1", page=1, limit=5)

        page_query = " ".join(client.query.call_args_list[0].args[0].split())
        assert "ORDER BY trace_start_time DESC, trace_id DESC LIMIT" in page_query
        assert page_query.endswith("ORDER BY p.trace_start_time DESC, p.trace_id DESC")


@pytest.mark.parametrize(
    ("method_name", "page_order", "result_order"),
    [
        (
            "list_sessions",
            "ORDER BY max(t.trace_start_time) DESC, t.session_id DESC LIMIT",
            "ORDER BY last_trace_time DESC, td.session_id DESC",
        ),
        (
            "list_users",
            "ORDER BY last_trace_time DESC, user_id DESC LIMIT",
            "ORDER BY up.last_trace_time DESC, up.user_id DESC",
        ),
    ],
)
def test_aggregate_page_order_breaks_time_ties_by_id(method_name, page_order, result_order):
    """Both page membership and displayed order need the same tie-breaker (#2618)."""
    results = iter([_rows([]), _rows([[0]])])
    service, client = _make_service(lambda *a, **kw: next(results))

    getattr(service, method_name)(project_id="p1", page=1, limit=3)

    page_query = " ".join(client.query.call_args_list[0].args[0].split())
    assert page_order in page_query
    assert page_query.endswith(result_order)


@pytest.mark.parametrize("method_name", ["list_traces", "list_sessions", "list_users"])
def test_list_window_bounds_use_half_open_interval(method_name):
    """Every list surface treats [start_after, end_before) identically as half-open
    (inclusive lower bound, exclusive upper bound) across both data and count queries,
    and normalizes aware timestamps to naive UTC.
    """
    results = iter([_rows([]), _rows([[0]])])
    service, client = _make_service(lambda *a, **kw: next(results))

    start = datetime(2026, 6, 1, 5, 30, tzinfo=timezone(timedelta(hours=5, minutes=30)))
    end = datetime(2026, 6, 2, 5, 30, tzinfo=timezone(timedelta(hours=5, minutes=30)))
    getattr(service, method_name)(project_id="p1", start_after=start, end_before=end)

    for call in client.query.call_args_list:
        sql = call.args[0]
        params = call.kwargs["parameters"]
        assert "t.trace_start_time >= {start_after:DateTime64(3)}" in sql
        assert "t.trace_start_time < {end_before:DateTime64(3)}" in sql
        assert "t.trace_start_time <= {end_before:DateTime64(3)}" not in sql
        assert params["start_after"] == datetime(2026, 6, 1, 0, 0)
        assert params["end_before"] == datetime(2026, 6, 2, 0, 0)
