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


# The write service bounds metadata by ``JSON.stringify(value).length``: no spaces
# after "," or ":", non-ASCII written as is, and counted in UTF-16 code units. Each
# value below is sized by hand to exactly that measure; ``{"t":""}`` is 8 of it.
_FRAME = len('{"t":""}')
_SERVICE_MESSAGE = f"metadata must serialize to at most {EVAL_METADATA_MAX} characters"


def _many_small_keys() -> dict:
    """5,000 small keys, padded to the cap.

    Each ``"k0000":"x"`` is 11 characters, so with 4,999 commas and the braces
    the keys are 60,001; ``,"pad":"…"`` adds 9 plus its padding.
    """
    metadata = {f"k{i:04d}": "x" for i in range(5000)}
    metadata["pad"] = "p" * (EVAL_METADATA_MAX - 60_001 - 9)
    return metadata


@pytest.mark.parametrize(
    "metadata",
    [
        {"t": "b" * (EVAL_METADATA_MAX - _FRAME)},
        # One UTF-16 unit each, not a six-character \u escape.
        {"t": "中" * (EVAL_METADATA_MAX - _FRAME)},
        # Two UTF-16 units each.
        {"t": "😀" * ((EVAL_METADATA_MAX - _FRAME) // 2)},
        _many_small_keys(),
    ],
    ids=["ascii", "cjk", "emoji", "small-keys"],
)
def test_metadata_at_the_services_cap_is_accepted(metadata):
    # Each is one that Python's default json.dumps measure (spaces, \u escapes) refused.
    assert len(json.dumps(metadata)) > EVAL_METADATA_MAX

    req = CreateTestCaseFromTraceRequest.model_validate({**BODY, "metadata": metadata})

    assert req.metadata == metadata


@pytest.mark.parametrize(
    "metadata",
    [
        {"t": "b" * (EVAL_METADATA_MAX - _FRAME + 1)},
        {"t": "中" * (EVAL_METADATA_MAX - _FRAME + 1)},
        {"t": "😀" * ((EVAL_METADATA_MAX - _FRAME) // 2) + "b"},
        {**_many_small_keys(), "z": ""},
    ],
    ids=["ascii", "cjk", "emoji", "small-keys"],
)
def test_metadata_past_the_services_cap_is_refused_with_its_message(metadata):
    with pytest.raises(ValidationError, match=_SERVICE_MESSAGE):
        CreateTestCaseFromTraceRequest.model_validate({**BODY, "metadata": metadata})


# A JSON body may escape half of a surrogate pair on its own ("\ud800"), and the
# parser hands it over as a lone surrogate, which no Unicode encoding can write.
@pytest.mark.parametrize(
    "metadata",
    [
        {"t": "\ud800"},
        {"t": "\udc00"},
        {"\udbff": "t"},
        {"t": ["ok", {"deep": "x\udfffy"}]},
    ],
    ids=["lone-high", "lone-low", "in-a-key", "nested"],
)
def test_metadata_that_is_not_valid_unicode_is_refused_with_a_plain_message(metadata):
    with pytest.raises(ValidationError) as excinfo:
        CreateTestCaseFromTraceRequest.model_validate({**BODY, "metadata": metadata})

    message = str(excinfo.value)
    assert "metadata must be valid Unicode text" in message
    # Not Python's codec text ("'utf-16-le' codec can't encode … surrogates not allowed").
    assert "codec" not in message
    assert "surrogates not allowed" not in message


@pytest.mark.parametrize(
    ("metadata", "message"),
    [
        ({"t": "b" * (EVAL_METADATA_MAX - _FRAME + 1)}, _SERVICE_MESSAGE),
        ({"t": float("nan")}, "must not contain NaN or Infinity"),
        ({"t": "\ud800"}, "metadata must be valid Unicode text"),
    ],
    ids=["over-the-cap", "non-finite", "not-unicode"],
)
def test_each_metadata_refusal_is_one_plain_error_at_the_field(metadata, message):
    """The 422 sentence is built from the first error's location and message, and
    counts the rest: one error at ``metadata``, with no "Value error, " prefix."""
    with pytest.raises(ValidationError) as excinfo:
        CreateTestCaseFromTraceRequest.model_validate({**BODY, "metadata": metadata})

    assert [(e["loc"], e["msg"]) for e in excinfo.value.errors()] == [(("metadata",), message)]


def test_metadata_with_a_whole_surrogate_pair_is_accepted():
    # The parser joins an escaped pair ("\ud83d\ude00") into this one character.
    req = CreateTestCaseFromTraceRequest.model_validate({**BODY, "metadata": {"t": "😀"}})

    assert req.metadata == {"t": "😀"}


def test_the_answer_vocabularies_mirror_the_core_contract():
    """The answer's review and capture reason are the eval contract's own enums."""
    root = Path(__file__).resolve().parents[2]
    contract = (root / "frontend/packages/core/src/eval-contract.ts").read_text()

    def values(name: str) -> list[str]:
        block = re.search(rf"{name} = \[(.*?)\]", contract, re.S).group(1)
        return re.findall(r'"([a-z_]+)"', block)

    assert values("REVIEW_STATUSES") == list(CaseReview.__args__)
    assert values("CAPTURE_REASONS") == list(CaseCaptureReason.__args__)
