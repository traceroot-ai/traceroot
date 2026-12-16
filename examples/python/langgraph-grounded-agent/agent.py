"""
Grounded retrieval and verification agent using LangGraph, instrumented with traceroot.

Pipeline:
  Retrieve -> Draft -> Verify (retry Draft if numeric claims are ungrounded, up to 2 retries)
"""

from __future__ import annotations

import difflib
import math
import re
from collections import Counter
from typing import Any, TypedDict

from langchain_core.prompts import ChatPromptTemplate
from langchain_openai import ChatOpenAI
from langgraph.graph import END, StateGraph

from traceroot import observe

# Static FY2024/FY2025 headline figures for deterministic retrieval and offline evaluation.
RECORDS: dict[str, dict[str, Any]] = {
    "NVIDIA": {
        "ticker": "NVDA",
        "revenue_billions": 130.5,
        "gross_margin_pct": 75.0,
        "yoy_growth_pct": 114.2,
    },
    "Apple": {
        "ticker": "AAPL",
        "revenue_billions": 391.0,
        "gross_margin_pct": 46.2,
        "yoy_growth_pct": 2.0,
    },
    "Microsoft": {
        "ticker": "MSFT",
        "revenue_billions": 245.1,
        "gross_margin_pct": 69.8,
        "yoy_growth_pct": 15.7,
    },
    "Alphabet": {
        "ticker": "GOOGL",
        "revenue_billions": 350.0,
        "gross_margin_pct": 58.2,
        "yoy_growth_pct": 13.9,
    },
}
CLAUSE_SPLIT_RE = re.compile(
    r"(?<!\d)\.(?!\d)|(?<=\d)\.(?!\d)|[!?\n;]+|"
    r"\b(?:while|whereas|vs\.?|versus|compared to)\b"
)


def char_ngram_cosine_similarity(a: str, b: str, n: int = 2) -> float:
    """Compute cosine similarity between character n-gram frequency vectors."""
    a_clean, b_clean = a.lower().strip(), b.lower().strip()
    if len(a_clean) < n or len(b_clean) < n:
        return 1.0 if a_clean == b_clean else 0.0

    vec_a = Counter(a_clean[i : i + n] for i in range(len(a_clean) - n + 1))
    vec_b = Counter(b_clean[i : i + n] for i in range(len(b_clean) - n + 1))

    dot = sum(vec_a[g] * vec_b[g] for g in vec_a.keys() & vec_b.keys())
    norm_a = math.sqrt(sum(v * v for v in vec_a.values()))
    norm_b = math.sqrt(sum(v * v for v in vec_b.values()))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)


def resolve_entities(query: str) -> list[str]:
    """Match company names or tickers in `query` via exact, sequence, and cosine similarity."""
    matched: list[str] = []
    q_lower = query.lower()
    tokens = re.findall(r"[a-zA-Z]+", q_lower)

    for company, data in RECORDS.items():
        if (
            re.search(rf"\b{re.escape(company.lower())}\b", q_lower)
            or data["ticker"].lower() in tokens
        ):
            matched.append(company)
            continue
        for tok in tokens:
            if len(tok) < 4:
                continue
            seq_sim = difflib.SequenceMatcher(None, tok, company.lower()).ratio()
            cos_sim = char_ngram_cosine_similarity(tok, company.lower(), n=2)
            if max(seq_sim, cos_sim) >= 0.78:
                matched.append(company)
                break
    return matched


def extract_numbers(text: str) -> list[float]:
    """Extract numeric values from text (ignoring commas and percent signs)."""
    cleaned = text.replace(",", "")
    return [float(m) for m in re.findall(r"-?\d+(?:\.\d+)?", cleaned)]


def segment_entities(segment: str, retrieved: dict[str, dict[str, Any]]) -> list[str]:
    """Identify which retrieved companies or tickers appear in a text segment."""
    seg_lower = segment.lower()
    matched: list[str] = []
    for company, record in retrieved.items():
        ticker = str(record.get("ticker", "")).lower()
        company_hit = bool(re.search(rf"\b{re.escape(company.lower())}\b", seg_lower))
        ticker_hit = bool(ticker and re.search(rf"\b{re.escape(ticker)}\b", seg_lower))
        if company_hit or ticker_hit:
            matched.append(company)
    return matched


def verify_numbers_against_records(
    draft: str,
    retrieved: dict[str, dict[str, Any]],
    tol: float = 1e-3,
) -> tuple[bool, list[float]]:
    """Verify every number in `draft` matches its attributed company's record."""
    reported = extract_numbers(draft)
    if not reported or not retrieved:
        return False, reported

    allowed_by_company: dict[str, list[float]] = {
        company: [
            float(val)
            for val in record.values()
            if isinstance(val, (int, float)) and not isinstance(val, bool)
        ]
        for company, record in retrieved.items()
    }

    segments = [s.strip() for s in CLAUSE_SPLIT_RE.split(draft) if s.strip()]
    ungrounded: list[float] = []

    for segment in segments:
        seg_nums = extract_numbers(segment)
        if not seg_nums:
            continue

        entities = segment_entities(segment, retrieved)
        if not entities and len(retrieved) == 1:
            entities = list(retrieved.keys())

        if len(entities) != 1:
            ungrounded.extend(seg_nums)
            continue

        allowed = allowed_by_company.get(entities[0], [])
        for num in seg_nums:
            if not any(abs(num - src) <= tol for src in allowed):
                ungrounded.append(num)

    return len(ungrounded) == 0, ungrounded



class GroundedState(TypedDict):
    query: str
    entities: list[str]
    retrieved: dict[str, dict[str, Any]]
    draft: str
    verified: bool
    ungrounded_numbers: list[float]
    retry_count: int
    max_retries: int


@observe(name="retrieve_records", type="tool")
def retrieve_node(state: GroundedState) -> dict[str, Any]:
    entities = resolve_entities(state["query"])
    retrieved = {name: RECORDS[name] for name in entities}
    return {"entities": entities, "retrieved": retrieved}


@observe(name="draft_answer", type="agent")
def draft_node(state: GroundedState) -> dict[str, Any]:
    if not state["retrieved"]:
        return {
            "draft": "No matching company records found for your query.",
            "verified": True,
            "ungrounded_numbers": [],
        }

    llm = ChatOpenAI(model="gpt-4o-mini", temperature=0)
    feedback = ""
    if state["retry_count"] > 0 and state["ungrounded_numbers"]:
        feedback = (
            f"\n\nYour previous draft included ungrounded numbers {state['ungrounded_numbers']} "
            "that do not exist in the retrieved records. Use ONLY exact numbers from the records."
        )

    prompt = ChatPromptTemplate.from_messages(
        [
            (
                "system",
                "You are a financial analyst assistant. Answer the question concisely using ONLY "
                "the exact numbers present in the retrieved records. Do not perform extra arithmetic "
                "or introduce outside figures.{feedback}",
            ),
            ("human", "Question: {query}\n\nRetrieved Records:\n{retrieved}"),
        ]
    )
    chain = prompt | llm
    msg = chain.invoke(
        {
            "query": state["query"],
            "retrieved": str(state["retrieved"]),
            "feedback": feedback,
        }
    )
    return {"draft": str(msg.content).strip()}


@observe(name="verify_grounding", type="tool")
def verify_node(state: GroundedState) -> dict[str, Any]:
    if not state["retrieved"]:
        return {"verified": True, "ungrounded_numbers": []}

    ok, ungrounded = verify_numbers_against_records(state["draft"], state["retrieved"])
    return {
        "verified": ok,
        "ungrounded_numbers": ungrounded,
        "retry_count": state["retry_count"] + (0 if ok else 1),
    }


def _should_retry(state: GroundedState) -> str:
    if not state["verified"] and state["retry_count"] <= state["max_retries"]:
        return "retry"
    return "end"


def build_graph():
    wf = StateGraph(GroundedState)
    wf.add_node("retrieve", retrieve_node)
    wf.add_node("draft", draft_node)
    wf.add_node("verify", verify_node)

    wf.set_entry_point("retrieve")
    wf.add_edge("retrieve", "draft")
    wf.add_edge("draft", "verify")
    wf.add_conditional_edges("verify", _should_retry, {"retry": "draft", "end": END})
    return wf.compile()


@observe(name="grounded_agent.run", type="agent")
def run_grounded_agent(query: str) -> dict[str, Any]:
    """Run the Retrieve -> Draft -> Verify LangGraph workflow."""
    graph = build_graph()
    result = graph.invoke(
        {
            "query": query,
            "entities": [],
            "retrieved": {},
            "draft": "",
            "verified": False,
            "ungrounded_numbers": [],
            "retry_count": 0,
            "max_retries": 2,
        }
    )
    return {
        "answer": result["draft"],
        "verified": result["verified"],
        "retries": result["retry_count"],
        "entities": result["entities"],
    }


