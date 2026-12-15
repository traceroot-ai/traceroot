"""Tests for ingest-time credential redaction (shared/secret_redaction.py).

The format cases live in tests/fixtures/credential_cases.json, shared with the
read-side capture-policy tests, so a format added on one side only fails a suite.
"""

import base64
import json
import logging
import random
import time
from collections import Counter
from pathlib import Path

import pytest

from shared import secret_redaction
from shared.secret_redaction import (
    METADATA_WITHHELD_KEY,
    PATTERN_NAMES,
    REDACTED,
    redact,
    redact_records,
    redact_text,
)
from shared.span_attributes import SPAN_IDS_PATH, SPAN_PATH, TRUNCATED

_CORPUS = json.loads(
    (Path(__file__).resolve().parents[1] / "fixtures" / "credential_cases.json").read_text()
)["cases"]
_POSITIVE = [c for c in _CORPUS if c["secret"] is not None]

ANTHROPIC = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE0000"


def _try_json(text):
    try:
        return True, json.loads(text)
    except ValueError:
        return False, None


_JSON_CASES = [c for c in _CORPUS if _try_json(c["input"])[0]]


def _shape(value):
    """A value's structure: keys, list lengths and types, recursing into JSON strings."""
    if isinstance(value, dict):
        return {k: _shape(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_shape(v) for v in value]
    if isinstance(value, str):
        ok, inner = _try_json(value)
        return ("json", _shape(inner)) if ok and isinstance(inner, dict | list) else "str"
    return type(value).__name__


# --- shared corpus ---------------------------------------------------------------------


def test_corpus_marker_matches_read_side():
    capture_policy = (
        Path(__file__).resolve().parents[2] / "frontend/packages/core/src/lib/capture-policy.ts"
    ).read_text()
    assert f'export const REDACTED = "{REDACTED}";' in capture_policy


@pytest.mark.parametrize("case", _CORPUS, ids=[c["id"] for c in _CORPUS])
def test_corpus_case(case):
    out = redact(case["input"])
    assert out == case["expected_ingest"]
    assert redact(out) == out  # idempotent
    if case["secret"] is not None:
        assert case["secret"] not in out


@pytest.mark.parametrize("case", _JSON_CASES, ids=[c["id"] for c in _JSON_CASES])
def test_corpus_json_stays_valid_with_same_structure(case):
    before = json.loads(case["input"])
    after = json.loads(redact(case["input"]))
    assert _shape(after) == _shape(before)


def test_corpus_covers_every_pattern():
    seen: Counter[str] = Counter()
    for case in _POSITIVE:
        seen.update(redact_text(case["input"])[1])
    assert set(seen) == set(PATTERN_NAMES)


def test_counts_by_pattern_name():
    text = json.dumps({"a": ANTHROPIC, "b": [ANTHROPIC, "AKIAFAKEFAKEFAKE0000"]})
    out, counts = redact_text(text)
    assert counts == {"anthropic": 2, "aws_access_key_id": 1}
    assert redact_text(out) == (out, {})


def test_untouched_text_is_returned_as_is():
    text = "nothing to see " * 100
    out, counts = redact_text(text)
    assert out is text
    assert counts == {}


# --- whole token or nothing -----------------------------------------------------------


@pytest.mark.parametrize(
    "longer",
    [
        "AKIAFAKEFAKEFAKE00001",  # 17 after the prefix
        "AIza" + "F" * 36,
        "gsk_" + "F" * 53,
        "hf_" + "F" * 41,
        "r8_" + "F" * 41,
        "pplx-" + "F" * 65,
        "github_pat_" + "F" * 22 + "_" + "F" * 60,
        "tr-00000000-fa4e-fa4e-fa4e-0000000000001",
        "sk-" + "F" * 40 + "_tail",  # legacy shape is alnum only
        "sk_test_" + "F" * 24 + "-tail",
    ],
)
def test_overlong_fixed_shape_is_left_whole(longer):
    """A shape whose next character continues the token is not a match at all: never a tail."""
    assert redact(f'"{longer}"') == f'"{longer}"'


def test_url_password_holding_a_key_is_redacted_once():
    text = f"postgres://u:{ANTHROPIC}@db.example.com/app"
    assert redact(text) == f"postgres://u:{REDACTED}@db.example.com/app"


def test_bearer_carrying_a_jwt_keeps_the_scheme_word():
    jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJGQUtFIn0.FAKEsigFAKEsig00"
    assert redact(f"bearer {jwt}") == f"bearer {REDACTED}"


def test_case_folding_that_changes_length_still_finds_case_insensitive_formats():
    # "İ".lower() is two characters, so the lower-cased text's indexes drift.
    text = "İİİ Bearer FAKEfake0000FAKEfake0000 tr-00000000-FA4E-fa4e-fa4e-000000000000"
    assert redact(text) == f"İİİ Bearer {REDACTED} tr-{REDACTED}"


# --- serialized text ------------------------------------------------------------------


def test_unterminated_pem_inside_double_encoded_json_keeps_both_levels_parseable():
    inner = json.dumps(
        {"key": "-----BEGIN RSA PRIVATE KEY-----\nMIIEFAKEFAKE\nFAKEFAKE", "after": [1, "x"]}
    )
    outer = json.dumps({"raw": inner, "n": 2})
    out = redact(outer)
    parsed = json.loads(out)
    assert parsed["n"] == 2
    inner_parsed = json.loads(parsed["raw"])
    assert inner_parsed["after"] == [1, "x"]
    assert "MIIEFAKEFAKE" not in out
    assert inner_parsed["key"].startswith("-----BEGIN RSA PRIVATE KEY-----" + REDACTED)


def test_unterminated_pem_in_plain_text_runs_to_the_end():
    assert redact("x -----BEGIN PRIVATE KEY-----\nMIIEFAKE\nmore") == (
        f"x -----BEGIN PRIVATE KEY-----{REDACTED}-----END PRIVATE KEY-----"
    )


@pytest.mark.parametrize(
    "text",
    [
        '{"url":"http://host:8080","contact":"a@b.c"}',
        '{"url":"http:\\/\\/host:8080\\/x","contact":"a@b.c"}',
        "see http://example.com:443/path@v2 and mailto:a@b.c",
        "ipv6 http://[::1]:8080/ ok",
    ],
)
def test_url_without_password_is_unchanged(text):
    assert redact(text) == text


# --- base64 stays byte-identical ------------------------------------------------------


def _blob(seed: int, size: int = 1024 * 1024) -> bytes:
    return random.Random(seed).randbytes(size)


@pytest.mark.parametrize("seed", range(4))
def test_random_base64_is_byte_identical(seed):
    raw = _blob(seed)
    for encoded in (
        base64.b64encode(raw).decode(),
        base64.urlsafe_b64encode(raw).decode().rstrip("="),
    ):
        for text in (encoded, json.dumps({"data": encoded}), json.dumps(json.dumps(encoded))):
            assert redact(text) is text


@pytest.mark.parametrize("seed", range(2))
def test_data_uri_and_image_blocks_are_byte_identical(seed):
    b64 = base64.b64encode(_blob(seed)).decode()
    small = base64.b64encode(_blob(seed, 600)).decode()  # under the long-run size
    cases = [
        json.dumps({"image_url": {"url": f"data:image/png;base64,{b64}"}}),
        json.dumps({"image_url": {"url": f"data:image/png;base64,{small}"}}),
        json.dumps({"type": "base64", "media_type": "image/png", "data": b64}),
        json.dumps({"type": "base64", "data": small}),
        # A JSON encoder that escapes `/` as `\/`.
        '{"url":"data:image\\/jpeg;base64,' + b64.replace("/", "\\/") + '"}',
        json.dumps({"inner": json.dumps({"url": f"data:image/webp;base64,{b64}"})}),
    ]
    for text in cases:
        assert redact(text) == text


@pytest.mark.parametrize("seed", range(2))
def test_wrapped_base64_is_byte_identical(seed):
    b64 = base64.b64encode(_blob(seed)).decode()
    lines = [b64[i : i + 76] for i in range(0, len(b64), 76)]
    raw_wrapped = "\n".join(lines)
    crlf_wrapped = "\r\n".join(lines)
    for text in (raw_wrapped, crlf_wrapped, json.dumps({"pem_like": raw_wrapped})):
        assert redact(text) == text


def test_key_shape_inside_base64_regions_is_left_alone():
    """A prefix match that starts in a data URI body or a long base64 run is data."""
    tail = base64.b64encode(_blob(7, 3000)).decode()
    planted_uri = f'"data:image/png;base64,AKIAFAKEFAKEFAKE0000+{tail[:200]}"'
    planted_run = f'"AIza{"F" * 35}+{tail}"'
    planted_escaped = '"' + tail[:1500] + "\\/AKIAFAKEFAKEFAKE0000\\/" + tail[:1500] + '"'
    for text in (planted_uri, planted_run, planted_escaped):
        assert redact(text) == text


def test_key_next_to_an_image_is_still_redacted():
    b64 = base64.b64encode(_blob(3)).decode()
    text = json.dumps({"img": f"data:image/png;base64,{b64}", "k": ANTHROPIC})
    out = redact(text)
    assert json.loads(out) == {"img": f"data:image/png;base64,{b64}", "k": "sk-ant-" + REDACTED}


# --- redact_records -------------------------------------------------------------------


def test_redact_records_redacts_listed_string_fields_only():
    meta = {"n": 1}
    records = [
        {
            "input": f"key {ANTHROPIC}",
            "output": None,
            "metadata": meta,
            "status_message": 7,
            "name": ANTHROPIC,
        },
        {"input": ["list", ANTHROPIC], "output": "tok AKIAFAKEFAKEFAKE0000"},
    ]
    counts: Counter[str] = Counter()
    redact_records(
        records,
        ("input", "output", "metadata", "status_message"),
        project_id="p1",
        kind="spans",
        counts=counts,
    )
    assert records[0]["input"] == f"key sk-ant-{REDACTED}"
    assert records[0]["output"] is None
    assert records[0]["metadata"] is meta
    assert records[0]["status_message"] == 7
    assert records[0]["name"] == ANTHROPIC  # not a listed field
    assert records[1]["input"] == ["list", ANTHROPIC]  # not a str: untouched
    assert records[1]["output"] == f"tok AKIA{REDACTED}"
    assert counts == Counter({"anthropic": 1, "aws_access_key_id": 1})


def test_redact_records_memoizes_identical_strings(monkeypatch):
    calls = []
    real = secret_redaction.redact_text

    def counting(text):
        calls.append(text)
        return real(text)

    monkeypatch.setattr(secret_redaction, "redact_text", counting)
    shared = json.dumps({"messages": [{"content": ANTHROPIC}]})
    records = [{"input": shared, "output": shared}, {"input": shared}]
    counts: Counter[str] = Counter()
    redact_records(records, ("input", "output"), project_id="p", kind="traces", counts=counts)
    assert calls == [shared]
    assert {r["input"] for r in records} == {redact(shared)}
    assert counts == Counter({"anthropic": 3})  # every stored copy counts


class _Raising:
    """Stands in for a compiled pattern whose matching raises."""

    def match(self, text, pos=0):
        raise RuntimeError(f"boom while matching {text}")

    def finditer(self, text):
        raise RuntimeError(f"boom while matching {text}")


def test_redact_records_fails_closed_per_field(monkeypatch, caplog):
    broken = secret_redaction._Pattern(
        "broken", _Raising(), lambda m: REDACTED, ("sk-",), prefix_token=False
    )
    monkeypatch.setattr(secret_redaction, "_PATTERNS", (broken,))
    metadata = json.dumps(
        {
            SPAN_PATH: ["root", "child"],
            SPAN_IDS_PATH: ["a1"],
            TRUNCATED: True,
            "user_key": ANTHROPIC,
        }
    )
    records = [
        {
            "input": f"in {ANTHROPIC}",
            "output": "no prefix here",
            "metadata": metadata,
            "status_message": f"err {ANTHROPIC}",
        },
        {"metadata": f"not json {ANTHROPIC}"},
        {"metadata": json.dumps([ANTHROPIC])},
    ]
    with caplog.at_level(logging.WARNING, logger="shared.secret_redaction"):
        redact_records(
            records,
            ("input", "output", "metadata", "status_message"),
            project_id="proj-42",
            kind="spans",
        )

    assert records[0]["input"] == REDACTED
    assert records[0]["status_message"] == REDACTED
    assert records[0]["output"] == "no prefix here"  # nothing to match: never raised
    assert json.loads(records[0]["metadata"]) == {
        SPAN_PATH: ["root", "child"],
        SPAN_IDS_PATH: ["a1"],
        TRUNCATED: True,
        METADATA_WITHHELD_KEY: REDACTED,
    }
    assert json.loads(records[1]["metadata"]) == {METADATA_WITHHELD_KEY: REDACTED}
    assert json.loads(records[2]["metadata"]) == {METADATA_WITHHELD_KEY: REDACTED}

    logged = [r for r in caplog.records if r.name == "shared.secret_redaction"]
    assert len(logged) == 1
    message = logged[0].getMessage()
    assert "proj-42" in message and "spans" in message
    assert all(field in message for field in ("input", "metadata", "status_message"))
    assert "FAKE" not in message and "boom" not in message
    assert logged[0].exc_info is None


# --- linear time ----------------------------------------------------------------------

_N = 100_000

# Near-misses for every pattern: repeated literals, tokens that run on without
# completing a shape, unterminated structures.
_ADVERSARIAL = {
    "private_key/no_end": "-----BEGIN PRIVATE KEY-----" + "A" * _N,
    "private_key/fake_ends": "-----BEGIN PRIVATE KEY-----" + "-----END A A A A B " * (_N // 19),
    "private_key/repeated_begin": "-----BEGIN PRIVATE KEY-----" * (_N // 27),
    "private_key/escapes": "-----BEGIN PRIVATE KEY-----" + "\\\\" * (_N // 2),
    "bearer/spaces": "bearer" + " " * _N,
    "bearer/no_digit": "Bearer " + "a" * _N,
    "bearer/repeated": "Bearer x" * (_N // 8),
    "bearer/plus_chain": "bearer+" * (_N // 7),
    "bearer/dot_chain": "bearer+x." * (_N // 9),
    "bearer/header_spaces": "Authorization: Bearer" + " " * _N,
    "bearer/header_repeated": "authorization: " * (_N // 15),
    "basic_auth/repeated": "Authorization: Basic " * (_N // 21),
    "basic_auth/no_padding_end": "Authorization: Basic " + "A" * _N + "_",
    "jwt/segments": ("eyJ" + "a" * 20 + ".") * (_N // 24),
    "jwt/eyj_run": "eyJ" * (_N // 3),
    "jwt/no_dot": "eyJ" + "a" * _N,
    "url_password/separators": "://" * (_N // 3),
    "url_password/long_user": ("://" + "a" * 300 + ":") * (_N // 304),
    "url_password/long_password": ("://a:" + "b" * 300) * (_N // 305),
    "url_password/escaped": ":\\/\\/" * (_N // 5),
    "anthropic/long": "sk-ant-" + "a" * _N,
    "anthropic/repeated": ("sk-ant-" + "a" * 20 + " ") * (_N // 28),
    "openai/repeated": "sk-proj-" * (_N // 8),
    "sk_legacy/long_tail": "sk-" + "a" * _N + "_",
    "sk_legacy/dot_chain": ("sk-" + "a" * 31 + ".") * (_N // 35),
    "stripe/long_tail": "sk_test_" + "a" * _N + "-",
    "github/long_tail": "ghp_" + "a" * _N + "_",
    "github/pat_repeated": "github_pat_" * (_N // 11),
    "slack/repeated": "xoxb-1" * (_N // 6),
    "aws/escaped_slash_chain": "\\/AKIA0000000000000000" * (_N // 22),
    "aws/plus_chain": ("AKIA" + "0" * 16 + "+") * (_N // 21),
    "google/repeated": "AIza" * (_N // 4),
    "groq/repeated": "gsk_" * (_N // 4),
    "xai/repeated": "xai-" * (_N // 4),
    "huggingface/repeated": "hf_" * (_N // 3),
    "perplexity/repeated": "pplx-" * (_N // 5),
    "replicate/repeated": "r8_" * (_N // 3),
    "traceroot/repeated": "tr-" * (_N // 3),
    "traceroot/near_uuid": "tr-00000000-0000-0000-0000-00000000000 " * (_N // 40),
    "base64/data_uri_headers": ";base64," * (_N // 8),
    "base64/runs_just_short": ("a" * 1023 + " AKIA0000000000000000 ") * (_N // 1045),
    "base64/escaped_runs": ("\\/a" * 341 + " sk-ant-" + "a" * 20 + " ") * (_N // 1060),
}


def _best_ms(text: str, runs: int = 3) -> float:
    best = float("inf")
    for _ in range(runs):
        t0 = time.perf_counter()
        redact_text(text)
        best = min(best, (time.perf_counter() - t0) * 1000)
    return best


def test_adversarial_inputs_are_linear():
    timings = {name: _best_ms(text) for name, text in _ADVERSARIAL.items()}
    worst = max(timings, key=timings.__getitem__)
    print(f"\nadversarial 100 KB: worst {worst} {timings[worst]:.1f} ms")
    for name, ms in sorted(timings.items(), key=lambda kv: -kv[1])[:5]:
        print(f"  {name:32s} {ms:6.1f} ms")
    slow = {name: round(ms, 1) for name, ms in timings.items() if ms >= 100}
    assert not slow


def _realistic_payload() -> str:
    """~5 MB of LLM span input: chat turns, tool output, two images, a few secrets."""
    rnd = random.Random(11)
    words = [
        "the",
        "model",
        "returned",
        "a",
        "summary",
        "of",
        "the",
        "quarterly",
        "report",
        "with",
        "bearer",
        "bonds",
        "authorization",
        "flow",
        "https://example.com/docs?page=2",
        "tr-",
        "sk-",
        "and",
        "a",
        "list",
    ]
    image = base64.b64encode(_blob(21)).decode()
    messages = []
    for i in range(1200):
        text = " ".join(rnd.choice(words) for _ in range(400))
        if i % 100 == 0:
            text += f" export ANTHROPIC_API_KEY={ANTHROPIC}"
            text += ' headers={"Authorization": "Bearer FAKEfake0000FAKEfake0000"}'
            text += " postgres://app:FAKEpassw0rd@db.internal:5432/app"
        messages.append({"role": "user" if i % 2 else "assistant", "content": text})
    messages.append(
        {
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": "data:image/png;base64," + image}}
            ],
        }
    )
    messages.append(
        {
            "role": "user",
            "content": [{"type": "image", "source": {"type": "base64", "data": image}}],
        }
    )
    return json.dumps({"messages": messages, "tool_result": json.dumps({"rows": messages[:100]})})


def test_realistic_5mb_payload_within_budget():
    payload = _realistic_payload()
    assert len(payload) > 5_000_000
    out, counts = redact_text(payload)
    assert counts["anthropic"] >= 12 and counts["bearer"] >= 12 and counts["url_password"] >= 12
    assert ANTHROPIC not in out
    assert _shape(json.loads(out)) == _shape(json.loads(payload))
    ms = _best_ms(payload)
    print(f"\nrealistic {len(payload) / 1e6:.1f} MB payload: {ms:.1f} ms")
    assert ms < 500
