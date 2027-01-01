"""Offline unit tests for entity resolution, cosine similarity, grounding, and LangGraph retries."""

from __future__ import annotations

import os
from unittest.mock import patch

import pytest
from langchain_core.runnables import RunnableLambda

os.environ["TRACEROOT_ENABLED"] = "false"

from agent import (
    RECORDS,
    char_ngram_cosine_similarity,
    extract_numbers,
    resolve_entities,
    run_grounded_agent,
    verify_numbers_against_records,
)
from langchain_core.messages import AIMessage


def test_char_ngram_cosine_similarity_bounds_and_transpositions():
    assert char_ngram_cosine_similarity("nvidia", "nvidia") == pytest.approx(1.0)
    assert char_ngram_cosine_similarity("nvidia", "tesla") < 0.25
    assert char_ngram_cosine_similarity("nivdia", "nvidia") == pytest.approx(0.4)


def test_resolve_entities_exact_company_names():
    assert resolve_entities("What is the revenue of nvidia and alphabet?") == ["NVIDIA", "Alphabet"]


def test_resolve_entities_ticker_symbols_and_deduplication():
    assert resolve_entities("Compare NVDA, NVIDIA, and GOOGL margins") == ["NVIDIA", "Alphabet"]


def test_resolve_entities_handles_typos_and_transpositions():
    assert resolve_entities("Compare Microsft, Aple, and Nivdia growth") == [
        "NVIDIA",
        "Apple",
        "Microsoft",
    ]


def test_resolve_entities_unknown_company_returns_empty():
    assert resolve_entities("What was Tesla revenue last year?") == []


def test_resolve_entities_ignores_short_tokens():
    assert resolve_entities("Show me the data for all firms") == []


def test_extract_numbers_integers_and_decimals():
    assert extract_numbers("Revenue was 130.5 billion with 2 segments.") == [130.5, 2.0]


def test_extract_numbers_strips_commas_and_handles_negatives():
    assert extract_numbers("Net change was -4.5% on $1,136.70 volume.") == [-4.5, 1136.7]


def test_verify_numbers_passes_when_grounded():
    retrieved = {"NVIDIA": RECORDS["NVIDIA"]}
    ok, ungrounded = verify_numbers_against_records(
        "NVIDIA reported $130.5B in revenue with a 75.0% gross margin.",
        retrieved,
    )
    assert ok is True
    assert ungrounded == []


def test_verify_numbers_catches_hallucinated_figures():
    retrieved = {"NVIDIA": RECORDS["NVIDIA"]}
    ok, ungrounded = verify_numbers_against_records(
        "NVIDIA reported $142.0B in revenue with a 75.0% gross margin.",
        retrieved,
    )
    assert ok is False
    assert ungrounded == [142.0]


def test_verify_numbers_flags_ungrounded_calendar_years():
    retrieved = {"NVIDIA": RECORDS["NVIDIA"]}
    ok, ungrounded = verify_numbers_against_records(
        "In 2025, NVIDIA reported $130.5B in revenue.",
        retrieved,
    )
    assert ok is False
    assert ungrounded == [2025.0]


def test_verify_numbers_rejects_empty_numeric_response():
    retrieved = {"NVIDIA": RECORDS["NVIDIA"]}
    ok, ungrounded = verify_numbers_against_records(
        "NVIDIA had strong revenue and gross margin performance.",
        retrieved,
    )
    assert ok is False
    assert ungrounded == []


def test_verify_numbers_respects_tolerance():
    retrieved = {"NVIDIA": RECORDS["NVIDIA"]}
    ok, ungrounded = verify_numbers_against_records(
        "Revenue was 130.5004 billion.",
        retrieved,
        tol=1e-3,
    )
    assert ok is True
    assert ungrounded == []


def test_graph_short_circuits_when_no_entities_found():
    result = run_grounded_agent("Tell me about SpaceX revenue.")
    assert result["entities"] == []
    assert result["verified"] is True
    assert result["retries"] == 0
    assert "No matching company records" in result["answer"]


def test_graph_retries_on_ungrounded_draft_and_succeeds():
    responses = iter(
        [
            AIMessage(content="NVIDIA reported $142.0B in revenue."),
            AIMessage(content="NVIDIA reported $130.5B in revenue."),
        ]
    )

    fake_llm = RunnableLambda(lambda _: next(responses))

    with patch("agent.ChatOpenAI", return_value=fake_llm):
        result = run_grounded_agent("What is NVIDIA revenue?")

    assert result["verified"] is True
    assert result["retries"] == 1
    assert "130.5" in result["answer"]
