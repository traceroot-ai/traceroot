"""UTF-8 byte limits for public write JSON fields."""

import json

import pytest

from rest.schemas.public_write import MAX_JSON_PAYLOAD_BYTES, _require_encodable_json


@pytest.mark.parametrize("text", ["東京", "हिन्दी", "🚀😀", "é"])
@pytest.mark.parametrize("extra", [0, 1])
def test_compact_utf8_byte_boundary(text, extra):
    value = {"text": text * 1000, "padding": ""}
    size = len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    value["padding"] = "x" * (MAX_JSON_PAYLOAD_BYTES - size + extra)
    if extra:
        with pytest.raises(ValueError, match="must serialize to at most 32768 bytes"):
            _require_encodable_json(value)
    else:
        assert _require_encodable_json(value) == value


@pytest.mark.parametrize("extra", [0, 1])
def test_ascii_byte_boundary(extra):
    value = {"text": ""}
    overhead = len(json.dumps(value, separators=(",", ":")).encode())
    value["text"] = "a" * (MAX_JSON_PAYLOAD_BYTES - overhead + extra)
    if extra:
        with pytest.raises(ValueError, match="must serialize to at most 32768 bytes"):
            _require_encodable_json(value)
    else:
        assert _require_encodable_json(value) == value


@pytest.mark.parametrize("text", ["\ud800", "\udfff", "a\ud800b"])
def test_unpaired_surrogate_rejected(text):
    with pytest.raises(ValueError, match="valid UTF-8"):
        _require_encodable_json({"text": text})


@pytest.mark.parametrize("extra", [0, 1])
def test_widget_spec_limit_includes_explicit_nulls(extra):
    from rest.schemas.dashboards import WidgetSpec
    from rest.schemas.public_write import _require_bounded_spec

    data = {
        "view": "spans",
        "filters": [{"field": "name", "op": "=", "value": "", "key": None}],
        "metric": {"measure": "cost", "agg": "sum"},
        "display": {"type": "bar"},
        "breakdown": None,
    }
    data["filters"][0]["value"] = "x"
    spec = WidgetSpec.model_validate(data)
    forwarded = spec.model_dump(mode="json", exclude_unset=True)
    assert forwarded["breakdown"] is None
    assert forwarded["filters"][0]["key"] is None
    size = len(json.dumps(forwarded, ensure_ascii=False, separators=(",", ":")).encode())
    data["filters"][0]["value"] += "x" * (MAX_JSON_PAYLOAD_BYTES - size + extra)
    spec = WidgetSpec.model_validate(data)
    if extra:
        with pytest.raises(ValueError, match="must serialize to at most 32768 bytes"):
            _require_bounded_spec(spec)
    else:
        assert _require_bounded_spec(spec) is spec
