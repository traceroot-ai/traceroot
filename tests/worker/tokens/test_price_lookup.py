"""Model lookup work should scale with distinct IDs, even for unpriced models."""

import re
from unittest.mock import patch

from worker.tokens import pricing


def _catalog(rate=1.0):
    return [
        {"model_name": "first", "match_pattern": "^vendor/", "prices": {"input": rate}},
        {"model_name": "vendor/exact", "match_pattern": "exact", "prices": {"input": 2.0}},
    ]


def test_repeated_alias_and_miss_do_not_rescan_patterns():
    with (
        patch.object(pricing, "_load_cache", return_value=_catalog()),
        patch.object(re, "search", wraps=re.search) as search,
    ):
        assert pricing.get_model_price("VENDOR/alias") == {"input": 1.0}
        assert pricing.get_model_price("unknown") is None
        scans = search.call_count
        assert scans > 0
        assert pricing.get_model_price("VENDOR/alias") == {"input": 1.0}
        assert pricing.get_model_price("unknown") is None
        assert search.call_count == scans


def test_catalog_replacement_invalidates_hits_and_misses():
    replacement = _catalog(rate=3.0)
    replacement.append({"model_name": "new", "match_pattern": "^new", "prices": {"input": 4.0}})
    with patch.object(pricing, "_load_cache", return_value=_catalog()):
        assert pricing.get_model_price("vendor/alias") == {"input": 1.0}
        assert pricing.get_model_price("new-alias") is None
    with patch.object(pricing, "_load_cache", return_value=replacement):
        assert pricing.get_model_price("vendor/alias") == {"input": 3.0}
        assert pricing.get_model_price("new-alias") == {"input": 4.0}


def test_empty_catalog_retries_after_sync_without_querying_per_span(monkeypatch):
    monkeypatch.setattr(pricing, "_cache", None)
    monkeypatch.setattr(pricing, "_index", None)
    monkeypatch.setattr(pricing, "_empty_retry_at", None)
    with (
        patch.object(pricing, "monotonic", return_value=100.0) as clock,
        patch.object(pricing.psycopg2, "connect") as connect,
    ):
        cursor = connect.return_value.cursor.return_value.__enter__.return_value
        cursor.fetchall.side_effect = [[], [], [("first", "^vendor/", "input", 1.0)]]

        for attempt in (1, 2):
            assert pricing.get_model_price("vendor/alias") is None
            clock.return_value += pricing._EMPTY_CATALOG_RETRY_SECONDS - 1
            for _ in range(100):
                assert pricing.get_model_price("vendor/alias") is None
            assert connect.call_count == attempt
            clock.return_value += 1

        assert pricing.get_model_price("vendor/alias") == {"input": 1.0}
        clock.return_value += pricing._EMPTY_CATALOG_RETRY_SECONDS
        assert pricing.get_model_price("first") == {"input": 1.0}
        assert connect.call_count == 3


def test_failed_load_does_not_cache_a_miss(monkeypatch):
    monkeypatch.setattr(pricing, "_cache", None)
    monkeypatch.setattr(pricing, "_index", None)
    monkeypatch.setattr(pricing, "_empty_retry_at", None)
    with patch.object(pricing.psycopg2, "connect") as connect:
        cursor = connect.return_value.cursor.return_value.__enter__.return_value
        cursor.fetchall.side_effect = [ConnectionError(), [("first", "^vendor/", "input", 1.0)]]
        assert pricing.get_model_price("vendor/alias") is None
        assert pricing.get_model_price("vendor/alias") == {"input": 1.0}
        assert connect.call_count == 2


def test_exact_match_precedes_patterns_and_first_matching_pattern_wins():
    catalog = _catalog()
    catalog.insert(0, {"model_name": "invalid", "match_pattern": "[", "prices": {}})
    with patch.object(pricing, "_load_cache", return_value=catalog):
        assert pricing.get_model_price("vendor/exact") == {"input": 2.0}
        assert pricing.get_model_price("vendor/exact-alias") == {"input": 1.0}


def test_oversized_alias_is_resolved_without_retaining_it():
    model = "vendor/" + "x" * pricing._MAX_CACHED_MODEL_LENGTH
    index = pricing._PriceIndex(_catalog())
    assert index.lookup(model) == {"input": 1.0}
    assert index.cached_match.cache_info().currsize == 0


def test_unknown_ids_cannot_grow_the_cache_without_bound():
    index = pricing._PriceIndex(_catalog())
    for i in range(pricing._MAX_CACHED_ALIASES + 1):
        assert index.lookup(f"unknown-{i}") is None
    assert index.cached_match.cache_info().currsize == pricing._MAX_CACHED_ALIASES
