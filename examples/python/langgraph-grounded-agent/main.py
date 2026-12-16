"""
Run the grounded LangGraph agent and offline traceroot evaluation.

Usage:
    cp .env.example .env
    python main.py
"""

from __future__ import annotations

import os

from dotenv import find_dotenv, load_dotenv

load_dotenv(find_dotenv())

# Initialize traceroot BEFORE importing LangChain / LangGraph
import traceroot
from traceroot import Dataset, Integration, Scorer, evaluate, using_attributes

traceroot.initialize(integrations=[Integration.LANGCHAIN])

from agent import run_grounded_agent


@Scorer.code(
    key="grounding_verified",
    value_type="numeric",
    direction="higher_is_better",
    threshold=1.0,
)
def grounding_verified(ctx) -> float:
    """1.0 if every numeric claim passed deterministic verification against source records."""
    return 1.0 if ctx.output.get("verified") else 0.0


@Scorer.code(
    key="expected_facts_present",
    value_type="numeric",
    direction="higher_is_better",
    threshold=1.0,
)
def expected_facts_present(ctx) -> float:
    """Fraction of expected source numbers included in the final answer (tolerance-matched)."""
    from agent import extract_numbers

    expected_nums = ctx.expected.get("numbers", [])
    reported_nums = extract_numbers(str(ctx.output.get("answer", "")))
    if not expected_nums:
        return 1.0
    hits = sum(any(abs(rep - float(exp)) < 1e-3 for rep in reported_nums) for exp in expected_nums)
    return hits / len(expected_nums)


def build_eval_dataset() -> Dataset:
    ds = Dataset("LangGraph grounded retrieval eval", key="langgraph-grounded-eval")
    ds.add(
        {"query": "What were NVIDIA's revenue and gross margin?"},
        expected={"numbers": [130.5, 75.0]},
        id="nvda-metrics",
    )
    ds.add(
        {"query": "Compare Microsft and Apple YoY revenue growth."},
        expected={"numbers": [15.7, 2.0]},
        id="misspelled-entity-compare",
    )
    return ds


def main() -> None:
    with using_attributes(user_id="example-user", session_id="langgraph-grounded-session"):
        sample = run_grounded_agent("What were NVIDIA's revenue and gross margin?")
        print("Sample run:", sample)

    api_key = (os.getenv("TRACEROOT_API_KEY") or "").strip()
    local = api_key in ("", "your_traceroot_api_key_here")
    result = evaluate(
        name="LangGraph grounded retrieval eval",
        dataset=build_eval_dataset(),
        task=lambda inp: run_grounded_agent(inp["query"]),
        scorers=[grounding_verified, expected_facts_present],
        candidate_version="gpt-4o-mini-grounded",
        evaluation_key="langgraph-grounded-eval",
        local=local,
    )
    print(result.summary())
    traceroot.flush()


if __name__ == "__main__":
    main()
