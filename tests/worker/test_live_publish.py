"""What the ingest worker publishes to the live trace view."""

import json
from unittest.mock import MagicMock

import pytest

from worker import ingest_tasks
from worker.ingest_tasks import _publish_live_spans

TRACE = "aa" * 16


def _span(span_id: str, **fields) -> dict:
    return {"trace_id": TRACE, "span_id": span_id, "parent_span_id": "root", "name": "s", **fields}


@pytest.fixture()
def publish(monkeypatch):
    """Publish spans with Redis mocked, and return the spans in the one message sent."""
    redis = MagicMock()
    monkeypatch.setattr("redis.from_url", lambda *args, **kwargs: redis)
    # Room for a few small spans, whose ids and names are 40 characters each.
    monkeypatch.setattr(ingest_tasks, "_MAX_LIVE_MESSAGE_CHARS", 200, raising=False)

    def run(*spans: dict) -> list[dict]:
        _publish_live_spans(list(spans), "proj-1")
        redis.publish.assert_called_once()
        return json.loads(redis.publish.call_args.args[1])["spans"]

    return run


def test_spans_that_fit_are_published_whole(publish):
    spans = [_span("1", input="a", output="b", metadata="{}"), _span("2", input="c")]

    assert publish(*spans) == spans


def test_long_input_and_output_are_left_out_but_metadata_is_kept(publish):
    """The trace page places a live span by the paths in its metadata."""
    span = _span("1", input="a" * 150, output="b" * 150, metadata='{"path": "root"}')

    assert publish(span) == [{**span, "input": None, "output": None}]


def test_long_metadata_is_left_out_too(publish):
    span = _span("1", input="a", output="b", metadata="m" * 300)

    assert publish(span) == [{**span, "input": None, "output": None, "metadata": None}]


def test_a_span_too_long_without_its_text_is_left_out_and_the_rest_are_sent(publish):
    small = _span("2", input="a")

    assert publish(_span("1", name="n" * 300), small) == [small]


def test_the_limit_covers_the_whole_message(publish):
    spans = [_span(str(i), input="a" * 50) for i in range(4)]

    sent = publish(*spans)

    assert [s["input"] for s in sent][:2] == ["a" * 50, "a" * 50]
    assert sum(len(v) for s in sent for v in s.values() if isinstance(v, str)) <= 200


def test_the_spans_that_were_stored_are_not_changed(publish):
    span = _span("1", input="a" * 300)

    publish(span)

    assert span["input"] == "a" * 300
