"""The body that saves a trace as a test case, and the vocabularies its answer uses.

The server copies the case's input from the span, sets the capture reason and
leaves the case to be reviewed, so the body carries none of those: each is an
unknown key and a 422, never a field the write service would quietly ignore.
"""

import json
import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from rest.schemas.eval import EVAL_METADATA_MAX, EVAL_PAYLOAD_TEXT_MAX
from rest.schemas.public_write import (
    CaseCaptureReason,
    CaseReview,
    CreateTestCaseFromTraceRequest,
)

BODY = {"project_id": "proj-1", "trace_id": "trace-1"}


def test_only_the_project_and_the_trace_are_required():
    req = CreateTestCaseFromTraceRequest.model_validate(BODY)
    assert (req.span_id, req.expected, req.metadata) == (None, None, None)


def test_every_optional_field_is_accepted():
    req = CreateTestCaseFromTraceRequest.model_validate(
        {**BODY, "span_id": "span-7", "expected": "Refund issued", "metadata": {"ticket": "T-9"}}
    )
    assert (req.span_id, req.expected, req.metadata) == (
        "span-7",
        "Refund issued",
        {"ticket": "T-9"},
    )


@pytest.mark.parametrize(
    "field",
    # What the server decides (capture reason, review, the copied input and source
    # fields), the UI route's own spellings of them, and the path's dataset id.
    [
        "capture_reason",
        "captureReason",
        "review",
        "input",
        "source_trace_id",
        "source_span_id",
        "source_span_name",
        "dataset_id",
        "traceId",
    ],
)
def test_fields_the_server_decides_are_unknown_keys(field):
    with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
        CreateTestCaseFromTraceRequest.model_validate({**BODY, field: "manual"})


@pytest.mark.parametrize(
    "override",
    [
        {"trace_id": ""},
        {"trace_id": None},
        {"span_id": ""},
        # Text only: a number is not coerced into the expected answer.
        {"expected": 42},
        {"expected": {"answer": "Refund issued"}},
        {"expected": "a" * (EVAL_PAYLOAD_TEXT_MAX + 1)},
        {"metadata": ["ticket"]},
        {"metadata": "ticket"},
        # The proxy encodes strictly, so these would otherwise surface as a 503.
        {"metadata": {"score": float("nan")}},
        {"metadata": {"score": float("inf")}},
    ],
)
def test_bad_shapes_are_refused(override):
    with pytest.raises(ValidationError):
        CreateTestCaseFromTraceRequest.model_validate({**BODY, **override})


def test_missing_trace_is_refused():
    with pytest.raises(ValidationError):
        CreateTestCaseFromTraceRequest.model_validate({"project_id": "proj-1"})


def test_expected_at_the_cap_and_explicit_nulls_pass():
    at_cap = CreateTestCaseFromTraceRequest.model_validate(
        {**BODY, "expected": "a" * EVAL_PAYLOAD_TEXT_MAX}
    )
    assert len(at_cap.expected) == EVAL_PAYLOAD_TEXT_MAX
    nulls = CreateTestCaseFromTraceRequest.model_validate(
        {**BODY, "span_id": None, "expected": None, "metadata": None}
    )
    assert (nulls.span_id, nulls.expected, nulls.metadata) == (None, None, None)


def _metadata_of(chars: int) -> dict:
    """A metadata object whose ``json.dumps`` form is exactly ``chars`` characters."""
    return {"blob": "b" * (chars - len(json.dumps({"blob": ""})))}


def test_metadata_is_bounded_by_the_eval_contract_before_it_is_forwarded():
    """The same bound and measure as the eval routes' metadata, so REST never forwards more."""
    at_cap = CreateTestCaseFromTraceRequest.model_validate(
        {**BODY, "metadata": _metadata_of(EVAL_METADATA_MAX)}
    )
    assert len(json.dumps(at_cap.metadata)) == EVAL_METADATA_MAX
    with pytest.raises(
        ValidationError, match=f"metadata must serialize to at most {EVAL_METADATA_MAX} characters"
    ):
        CreateTestCaseFromTraceRequest.model_validate(
            {**BODY, "metadata": _metadata_of(EVAL_METADATA_MAX + 1)}
        )


def test_the_answer_vocabularies_mirror_the_core_contract():
    """The answer's review and capture reason are the eval contract's own enums."""
    root = Path(__file__).resolve().parents[2]
    contract = (root / "frontend/packages/core/src/eval-contract.ts").read_text()

    def values(name: str) -> list[str]:
        block = re.search(rf"{name} = \[(.*?)\]", contract, re.S).group(1)
        return re.findall(r'"([a-z_]+)"', block)

    assert values("REVIEW_STATUSES") == list(CaseReview.__args__)
    assert values("CAPTURE_REASONS") == list(CaseCaptureReason.__args__)
