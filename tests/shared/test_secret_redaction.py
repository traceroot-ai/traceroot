"""Tests for ingest-time credential redaction (shared/secret_redaction.py).

The format cases live in tests/fixtures/credential_cases.json, shared with the
read-side capture-policy tests, so a format added on one side only fails a suite.
"""

import base64
import json
import logging
import random
import sys
import time
from collections import Counter
from pathlib import Path

import pytest

from shared import secret_redaction
from shared.secret_redaction import (
    METADATA_WITHHELD_KEY,
    REDACTED,
    redact_records,
    redact_text,
)
from shared.span_attributes import (
    CAPTURE_BUDGET_EXCEEDED,
    SPAN_IDS_PATH,
    SPAN_PATH,
    SPAN_STARTS_PATH,
    TRUNCATED,
)

PATTERN_NAMES = {"url_password", *(p.name for p in secret_redaction._PATTERNS)}
"""Every name ``redact_text`` may count a redaction under."""


def redact(text: str) -> str:
    """``redact_text`` without the counts."""
    return redact_text(text)[0]


_CORPUS = json.loads(
    (Path(__file__).resolve().parents[1] / "fixtures" / "credential_cases.json").read_text()
)["cases"]
_POSITIVE = [c for c in _CORPUS if c["secret"] is not None]

ANTHROPIC = "sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE0000"

# PEM armor lines are built at runtime, as in capture-policy.test.ts: a literal header
# in this file reads as a real private key to secret scanners.
PEM_BEGIN = "-----" + "BEGIN PRIVATE KEY-----"
PEM_END = "-----" + "END PRIVATE KEY-----"
RSA_BEGIN = "-----" + "BEGIN RSA PRIVATE KEY-----"
RSA_END = "-----" + "END RSA PRIVATE KEY-----"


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


def test_every_kept_match_starts_with_a_listed_literal():
    """`starts` must cover every way a regex can begin, or that shape is never tried.

    A regex match the prefilter would never offer (its first characters are not one
    of the pattern's `starts`) is a silent recall gap, so each match the boundary and
    the extra condition would keep has to begin with a listed literal.
    """
    missed = []
    for case in _POSITIVE:
        text = case["input"]
        for pattern in secret_redaction._PATTERNS:
            for m in pattern.regex.finditer(text):
                if pattern.boundary is not None and not pattern.boundary(text, m.start()):
                    continue
                if pattern.accept is not None and not pattern.accept(m):
                    continue
                head = m.group(0).lower() if pattern.ci else m.group(0)
                if not head.startswith(pattern.starts):
                    missed.append((case["id"], pattern.name, m.group(0)[:12]))
    assert not missed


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
        "github_pat_" + "F" * 22 + "_" + "F" * 60 + "-tail",
        "tr-00000000-fa4e-fa4e-fa4e-0000000000001",
        "sk_test_" + "F" * 24 + "-tail",
    ],
)
def test_overlong_fixed_shape_is_left_whole(longer):
    """A shape whose next character continues the token is not a match at all: never a tail."""
    assert redact(f'"{longer}"') == f'"{longer}"'


def test_url_password_holding_a_key_is_redacted_once():
    text = f"postgres://u:{ANTHROPIC}@db.example.com/app"
    assert redact(text) == f"postgres://u:{REDACTED}@db.example.com/app"


@pytest.mark.parametrize(
    "reference",
    ["${DB_PASSWORD}", "{token}", "{{db.password}}", "<db_password>", "[YOUR-PASSWORD]"],
)
def test_ingest_preserves_a_password_template_reference(reference):
    url = f"postgres://app:{reference}@db.example/app"
    assert redact_text(url) == (url, {})


def test_url_password_over_one_kibibyte():
    text = "postgres://app:" + "example" * 250 + "@db.local/app"
    assert redact(text) == f"postgres://app:{REDACTED}@db.local/app"


def test_bearer_carrying_a_jwt_keeps_the_scheme_word():
    # Joined at runtime so secret scanners do not read the fixture as a real JWT.
    jwt = ".".join(("eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJGQUtFIn0", "FAKEsigFAKEsig00"))
    assert redact(f"bearer {jwt}") == f"bearer {REDACTED}"


def test_case_folding_that_changes_length_still_finds_case_insensitive_formats():
    # "İ".lower() is two characters, so the lower-cased text's indexes drift.
    text = "İİİ Bearer FAKEfake0000FAKEfake0000 tr-00000000-FA4E-fa4e-fa4e-000000000000"
    assert redact(text) == f"İİİ Bearer {REDACTED} tr-{REDACTED}"


# --- serialized text ------------------------------------------------------------------


def test_unterminated_pem_inside_double_encoded_json_keeps_both_levels_parseable():
    inner = json.dumps({"key": RSA_BEGIN + "\nMIIEFAKEFAKE\nFAKEFAKE", "after": [1, "x"]})
    outer = json.dumps({"raw": inner, "n": 2})
    out = redact(outer)
    parsed = json.loads(out)
    assert parsed["n"] == 2
    inner_parsed = json.loads(parsed["raw"])
    assert inner_parsed["after"] == [1, "x"]
    assert "MIIEFAKEFAKE" not in out
    assert inner_parsed["key"].startswith(RSA_BEGIN + REDACTED)


def test_pem_before_an_escaped_quote_keeps_both_json_levels_parseable():
    value = RSA_BEGIN + '\nMIIabc\\"def'  # ends: backslash, quote, def
    outer = json.dumps({"k": json.dumps({"p": value})})
    inner = json.loads(json.loads(redact(outer))["k"])
    assert inner["p"] == f'{RSA_BEGIN}{REDACTED}{RSA_END}\\"def'


def test_long_run_ends_at_padding():
    """`=` only ends a base64 run, so a key after `<run>=` is not inside the run."""
    run = "A" * 1100
    assert redact(f"data={run}={ANTHROPIC}") == f"data={run}=sk-ant-{REDACTED}"
    assert redact(f'"{run}==sk-ant-x"') == f'"{run}==sk-ant-x"'  # too short to be a key


def test_unterminated_pem_in_plain_text_runs_to_the_end():
    assert redact(f"x {PEM_BEGIN}\nMIIEFAKE\nmore") == f"x {PEM_BEGIN}{REDACTED}{PEM_END}"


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


@pytest.mark.parametrize("line", [0, 40, -1])
@pytest.mark.parametrize("width", [64, 76])
def test_wrapped_base64url_line_shaped_like_a_key_is_left_alone(line, width):
    """A wrapped line that begins `sk-` + 32 alnum is image data, wherever it sits."""
    url = base64.urlsafe_b64encode(_blob(5, 60_000)).decode()
    lines = [url[i : i + width] for i in range(0, len(url), width)]
    key_shaped = ("sk-" + "FAKEfake0000" * 8)[: len(lines[line])]
    lines[line] = key_shaped
    for sep in ("\n", "\r\n"):
        text = sep.join(lines)
        assert redact(text) == text
        assert redact(json.dumps(text)) == json.dumps(text)


@pytest.mark.parametrize("sep", ["\n", "\r\n"])
def test_wrapped_block_after_a_header_line_is_left_alone(sep):
    """In a JSON string the block's first line follows an escaped break (`\\n`), not a quote."""
    url = base64.urlsafe_b64encode(_blob(5, 60_000)).decode()
    lines = [url[i : i + 76] for i in range(0, len(url), 76)]
    lines[40] = ("sk-" + "FAKEfake0000" * 8)[:76]
    text = "-----BEGIN CERTIFICATE-----" + sep + sep.join(lines)
    assert redact(text) == text
    assert redact(json.dumps({"pem": text})) == json.dumps({"pem": text})


def test_wrapped_regression_seed():
    """A 1 MiB image that a looser legacy `sk-` shape once matched inside."""
    url = base64.urlsafe_b64encode(random.Random(1008).randbytes(1024 * 1024)).decode()
    wrapped = "\n".join(url[i : i + 76] for i in range(0, len(url), 76))
    assert redact(wrapped) == wrapped
    assert redact(json.dumps(wrapped)) == json.dumps(wrapped)


def test_keys_one_per_line_are_not_a_wrapped_block():
    keys = "\n".join([f"ghp_{'FAKEfake0000' * 3}"] * 40)
    assert redact(keys) == "\n".join(["ghp_" + REDACTED] * 40)


def test_key_shape_inside_base64_regions_is_left_alone():
    """A prefix match that starts in a data URI body or a long base64 run is data."""
    tail = base64.b64encode(_blob(7, 3000)).decode()
    planted_uri = f'"data:image/png;base64,AKIAFAKEFAKEFAKE0000+{tail[:199]}"'  # 220: decodable
    planted_run = f'"AIza{"F" * 35}+{tail}"'
    planted_escaped = '"' + tail[:1500] + "\\/AKIAFAKEFAKEFAKE0000\\/" + tail[:1500] + '"'
    for text in (planted_uri, planted_run, planted_escaped):
        assert redact(text) == text


@pytest.mark.parametrize(
    "body",
    [
        ANTHROPIC,  # base64url characters, not the standard alphabet
        "eyJGQUtFIn0.eyJGQUtFIn0.FAKEfake0000",  # `.` is not base64
        "AKIAFAKEFAKEFAKE0000+",  # 21 characters: no base64 decodes to that
    ],
)
@pytest.mark.parametrize("media", ["image/png", "text/plain"])
def test_a_data_uri_body_that_is_not_base64_is_scanned(body, media):
    text = json.dumps({"url": f"data:{media};base64,{body}"})
    out, counts = redact_text(text)
    assert body not in out
    assert counts
    json.loads(out)


def test_key_next_to_an_image_is_still_redacted():
    b64 = base64.b64encode(_blob(3)).decode()
    text = json.dumps({"img": f"data:image/png;base64,{b64}", "k": ANTHROPIC})
    out = redact(text)
    assert json.loads(out) == {"img": f"data:image/png;base64,{b64}", "k": "sk-ant-" + REDACTED}


# --- redact_records -------------------------------------------------------------------


def _logged_counts(caplog) -> list[dict[str, int]]:
    """The counts of every "Redacted credentials" line, in order."""
    return [
        r.args[2]
        for r in caplog.records
        if r.name == "shared.secret_redaction" and r.msg.startswith("Redacted credentials")
    ]


def test_redact_records_redacts_listed_string_fields_only(caplog):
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
    with caplog.at_level(logging.INFO, logger="shared.secret_redaction"):
        redact_records(
            records,
            ("input", "output", "metadata", "status_message"),
            project_id="p1",
            kind="spans",
        )
    assert records[0]["input"] == f"key sk-ant-{REDACTED}"
    assert records[0]["output"] is None
    assert records[0]["metadata"] is meta
    assert records[0]["status_message"] == 7
    assert records[0]["name"] == ANTHROPIC  # not a listed field
    assert records[1]["input"] == ["list", ANTHROPIC]  # not a str: untouched
    assert records[1]["output"] == f"tok AKIA{REDACTED}"
    assert _logged_counts(caplog) == [{"anthropic": 1, "aws_access_key_id": 1}]
    (line,) = [r.getMessage() for r in caplog.records if "Redacted credentials" in r.getMessage()]
    assert "p1" in line and "spans" in line
    assert "FAKE" not in line


def test_redact_records_memoizes_identical_strings(monkeypatch, caplog):
    calls = []
    real = secret_redaction.redact_text

    def counting(text):
        calls.append(text)
        return real(text)

    monkeypatch.setattr(secret_redaction, "redact_text", counting)
    shared = json.dumps({"messages": [{"content": ANTHROPIC}]})
    records = [{"input": shared, "output": shared}, {"input": shared}]
    with caplog.at_level(logging.INFO, logger="shared.secret_redaction"):
        redact_records(records, ("input", "output"), project_id="p", kind="traces")
    assert calls == [shared]
    assert {r["input"] for r in records} == {redact(shared)}
    assert _logged_counts(caplog) == [{"anthropic": 3}]  # every stored copy counts


class _Raising:
    """Stands in for a compiled pattern whose matching raises."""

    def match(self, text, pos=0):
        raise RuntimeError(f"boom while matching {text}")

    def finditer(self, text):
        raise RuntimeError(f"boom while matching {text}")


def test_redact_records_fails_closed_per_field(monkeypatch, caplog):
    broken = secret_redaction._Pattern(
        "broken", _Raising(), lambda m: REDACTED, ("sk-",), boundary=None, skip_base64=False
    )
    monkeypatch.setattr(secret_redaction, "_PATTERNS", (broken,))
    metadata = json.dumps(
        {
            SPAN_PATH: [ANTHROPIC, "child"],
            SPAN_IDS_PATH: ["0123456789abcdef"],
            SPAN_STARTS_PATH: ["1705320000000000000"],
            TRUNCATED: True,
            CAPTURE_BUDGET_EXCEEDED: {"unexpected": ANTHROPIC},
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
        {"metadata": json.dumps({SPAN_IDS_PATH: [ANTHROPIC], SPAN_PATH: ["unverified"]})},
        {
            "metadata": json.dumps(
                {SPAN_IDS_PATH: ["0123456789abcdef"], SPAN_STARTS_PATH: [ANTHROPIC]}
            )
        },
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
        SPAN_PATH: [REDACTED, REDACTED],
        SPAN_IDS_PATH: ["0123456789abcdef"],
        SPAN_STARTS_PATH: ["1705320000000000000"],
        TRUNCATED: True,
        METADATA_WITHHELD_KEY: REDACTED,
    }
    assert json.loads(records[1]["metadata"]) == {METADATA_WITHHELD_KEY: REDACTED}
    assert json.loads(records[2]["metadata"]) == {METADATA_WITHHELD_KEY: REDACTED}
    assert json.loads(records[3]["metadata"]) == {METADATA_WITHHELD_KEY: REDACTED}
    assert json.loads(records[4]["metadata"]) == {
        METADATA_WITHHELD_KEY: REDACTED,
        SPAN_IDS_PATH: ["0123456789abcdef"],
    }

    logged = [r for r in caplog.records if r.name == "shared.secret_redaction"]
    assert len(logged) == 1
    message = logged[0].getMessage()
    assert "proj-42" in message and "spans" in message
    assert all(field in message for field in ("input", "metadata", "status_message"))
    assert "FAKE" not in message and "boom" not in message
    assert logged[0].exc_info is None


@pytest.mark.parametrize(("depth", "keep_paths"), [(256, True), (257, False)])
def test_withheld_metadata_bounds_ancestor_paths(depth, keep_paths):
    ids = [f"{i:016x}" for i in range(depth)]
    starts = ["1705320000000000000"] * depth
    metadata = {
        SPAN_IDS_PATH: ids,
        SPAN_PATH: ["span"] * (depth + 1),
        SPAN_STARTS_PATH: starts,
        TRUNCATED: True,
        CAPTURE_BUDGET_EXCEEDED: False,
    }
    expected = {METADATA_WITHHELD_KEY: REDACTED, TRUNCATED: True, CAPTURE_BUDGET_EXCEEDED: False}
    if keep_paths:
        expected.update(
            {SPAN_IDS_PATH: ids, SPAN_PATH: [REDACTED] * (depth + 1), SPAN_STARTS_PATH: starts}
        )

    assert json.loads(secret_redaction._withhold("metadata", json.dumps(metadata))) == expected


# --- linear time ----------------------------------------------------------------------


# Near-misses for every pattern: repeated literals, tokens that run on without
# completing a shape, unterminated structures.
_ADVERSARIAL = {  # name -> size -> text
    "private_key/escaped_quotes": lambda n: PEM_BEGIN + '\\\\\\"x' * (n // 5),
    "bearer/digitless_then_glued": lambda n: ("Bearer " + "a" * 20 + "bearer ") * (n // 34),
    "bearer/digitless_plus_dot_chain": lambda n: "bearer+abcdefghijklmnopq." * (n // 25),
    "bearer/header_glued": lambda n: "X-Authorization" * (n // 15),
    "bearer/percent_escaped_digitless": lambda n: ("Bearer%20" + "%2Fabcdefgh" * 3) * (n // 42),
    "bearer/header_percent_encoded": lambda n: "authorization%3A%20" * (n // 19),
    "slash/prefix_chain": lambda n: ("/ghp_" + "a" * 29) * (n // 34),
    "slash/sk_chain": lambda n: "/sk-" * (n // 4),
    "base64/wrapped_key_shaped_lines": lambda n: ("\n" + "sk-" + "a" * 73) * (n // 77),
    "base64/wrapped_escaped_key_lines": lambda n: ("\\n" + "ghp_" + "a" * 72) * (n // 78),
    "base64/padded_runs": lambda n: ("A" * 1100 + "=sk-ant-" + "a" * 20 + " ") * (n // 1130),
    "private_key/no_end": lambda n: PEM_BEGIN + "A" * n,
    "private_key/fake_ends": lambda n: PEM_BEGIN + "-----END A A A A B " * (n // 19),
    "private_key/repeated_begin": lambda n: PEM_BEGIN * (n // 27),
    "private_key/escapes": lambda n: PEM_BEGIN + "\\\\" * (n // 2),
    "bearer/spaces": lambda n: "bearer" + " " * n,
    "bearer/no_digit": lambda n: "Bearer " + "a" * n,
    "bearer/repeated": lambda n: "Bearer x" * (n // 8),
    "bearer/plus_chain": lambda n: "bearer+" * (n // 7),
    "bearer/dot_chain": lambda n: "bearer+x." * (n // 9),
    "bearer/header_spaces": lambda n: "Authorization: Bearer" + " " * n,
    "bearer/header_repeated": lambda n: "authorization: " * (n // 15),
    "basic_auth/repeated": lambda n: "Authorization: Basic " * (n // 21),
    "basic_auth/no_padding_end": lambda n: "Authorization: Basic " + "A" * n + "_",
    "jwt/segments": lambda n: ("eyJ" + "a" * 20 + ".") * (n // 24),
    "jwt/eyj_run": lambda n: "eyJ" * (n // 3),
    "jwt/no_dot": lambda n: "eyJ" + "a" * n,
    "url_password/separators": lambda n: "://" * (n // 3),
    "url_password/long_user": lambda n: ("://" + "a" * 300 + ":") * (n // 304),
    "url_password/long_password": lambda n: ("://a:" + "b" * 300) * (n // 305),
    "url_password/escaped": lambda n: ":\\/\\/" * (n // 5),
    "anthropic/long": lambda n: "sk-ant-" + "a" * n,
    "anthropic/repeated": lambda n: ("sk-ant-" + "a" * 20 + " ") * (n // 28),
    "openai/repeated": lambda n: "sk-proj-" * (n // 8),
    "sk_legacy/long_tail": lambda n: "sk-" + "a" * n + "_",
    "sk_legacy/dot_chain": lambda n: ("sk-" + "a" * 31 + ".") * (n // 35),
    "stripe/long_tail": lambda n: "sk_test_" + "a" * n + "-",
    "github/long_tail": lambda n: "ghp_" + "a" * n + "_",
    "github/pat_repeated": lambda n: "github_pat_" * (n // 11),
    "slack/repeated": lambda n: "xoxb-1" * (n // 6),
    "aws/escaped_slash_chain": lambda n: "\\/AKIA0000000000000000" * (n // 22),
    "aws/plus_chain": lambda n: ("AKIA" + "0" * 16 + "+") * (n // 21),
    "google/repeated": lambda n: "AIza" * (n // 4),
    "groq/repeated": lambda n: "gsk_" * (n // 4),
    "xai/repeated": lambda n: "xai-" * (n // 4),
    "huggingface/repeated": lambda n: "hf_" * (n // 3),
    "perplexity/repeated": lambda n: "pplx-" * (n // 5),
    "replicate/repeated": lambda n: "r8_" * (n // 3),
    "traceroot/repeated": lambda n: "tr-" * (n // 3),
    "traceroot/near_uuid": lambda n: "tr-00000000-0000-0000-0000-00000000000 " * (n // 40),
    "base64/data_uri_headers": lambda n: ";base64," * (n // 8),
    "base64/runs_just_short": lambda n: ("a" * 1023 + " AKIA0000000000000000 ") * (n // 1045),
    "base64/escaped_runs": lambda n: ("\\/a" * 341 + " sk-ant-" + "a" * 20 + " ") * (n // 1060),
}


def _best_ms(text: str, runs: int = 3) -> float:
    best = float("inf")
    for _ in range(runs):
        t0 = time.perf_counter()
        redact_text(text)
        best = min(best, (time.perf_counter() - t0) * 1000)
    return best


# Timing asserts. CI runs the suite under coverage, which slows the regex-adjacent
# Python several-fold and makes a tight wall-clock budget flaky. So the real check
# is the SHAPE of the cost: doubling the input may at most ~double the time (a
# quadratic pattern quadruples it). Absolute ceilings are 5x the design budgets
# (100 ms per 100 KB adversarial input, 500 ms per 5 MB realistic payload), only to
# catch something grossly wrong. Measured timings are printed (run with -s).
_ADVERSARIAL_N = 100_000
_RATIO_LIMIT = 3.0
_FLOOR_MS = 2.0  # below this, timer noise dominates the ratio


def _scaling(build) -> tuple[float, float]:
    small = _best_ms(build(_ADVERSARIAL_N))
    large = _best_ms(build(2 * _ADVERSARIAL_N))
    return small, large / max(small, _FLOOR_MS)


def test_adversarial_inputs_are_linear():
    results = {name: _scaling(build) for name, build in _ADVERSARIAL.items()}
    print(f"\nadversarial 100 KB, slowest 5 (ms, time(2N)/time(N)); tracing={_tracing()}")
    for name, (ms, ratio) in sorted(results.items(), key=lambda kv: -kv[1][0])[:5]:
        print(f"  {name:36s} {ms:6.1f} ms  x{ratio:.2f}")
    superlinear = {k: round(r, 2) for k, (_, r) in results.items() if r >= _RATIO_LIMIT}
    assert not superlinear
    slow = {k: round(ms, 1) for k, (ms, _) in results.items() if ms >= 5 * 100}
    assert not slow


# A long whitespace run after the `Authorization` separator, with no scheme word
# after it. The header patterns must read it in one pass, not once per point the
# run could be split at (seconds at this size).
_AUTH_SEPARATOR_WHITESPACE = {
    "plain": lambda n: "Authorization:" + " " * n + "x",
    "before_array": lambda n: '{"authorization":' + " " * n + '["x"]}',
    "percent_encoded": lambda n: "Authorization%3A%20" + " " * n + "x",
    "escaped_json": lambda n: '{\\"Authorization\\":' + "\t" * n + "x",
}


@pytest.mark.parametrize("name", list(_AUTH_SEPARATOR_WHITESPACE))
def test_whitespace_after_the_authorization_separator_within_budget(name):
    text = _AUTH_SEPARATOR_WHITESPACE[name](20_000)
    assert _best_ms(text, runs=1) < 5 * 100


def _tracing() -> bool:
    return sys.gettrace() is not None or "coverage" in sys.modules


def _realistic_payload(turns: int = 1200) -> str:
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
    for i in range(turns):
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
    half_ms = _best_ms(_realistic_payload(600))
    ratio = ms / max(half_ms, _FLOOR_MS)
    print(
        f"\nrealistic {len(payload) / 1e6:.1f} MB payload: {ms:.1f} ms "
        f"(half the turns: {half_ms:.1f} ms, x{ratio:.2f}); tracing={_tracing()}"
    )
    assert ratio < _RATIO_LIMIT
    assert ms < 5 * 500


def test_custom_prefix_redacts_matching_token_and_preserves_prefix():
    from shared.secret_redaction import CustomPrefixRule

    rules = (CustomPrefixRule(prefix="acme_", min_length=16),)
    secret = "acme_1234567890abcdef"
    out, counts = redact_text(f"token={secret} end", custom_prefixes=rules)
    assert out == "token=acme_[REDACTED] end"
    assert counts == {"custom_prefix:acme_": 1}
    # Idempotent: redacting redacted output changes nothing.
    out2, counts2 = redact_text(out, custom_prefixes=rules)
    assert out2 == out
    assert counts2 == {}


def test_custom_prefix_respects_min_length_and_boundaries():
    from shared.secret_redaction import CustomPrefixRule

    rules = (CustomPrefixRule(prefix="acme_", min_length=16),)
    # Too short (15 chars total < 16).
    short = "acme_1234567890"
    assert redact_text(short, custom_prefixes=rules) == (short, {})
    # Inside an identifier / base64 run — must not match.
    embedded = "xxacme_1234567890abcdef"
    assert redact_text(embedded, custom_prefixes=rules) == (embedded, {})
    # Prefix containing `_` or `-` matches after a raw `/` in a URL path.
    url_secret = "https://host/acme_1234567890abcdef"
    assert redact_text(url_secret, custom_prefixes=rules) == (
        "https://host/acme_[REDACTED]",
        {"custom_prefix:acme_": 1},
    )
    # Alnum-only prefixes keep the plain boundary after a raw `/`.
    alnum_rules = (CustomPrefixRule(prefix="ACME", min_length=16),)
    alnum_url = "https://host/ACME1234567890abcdef"
    assert redact_text(alnum_url, custom_prefixes=alnum_rules) == (alnum_url, {})


def test_custom_prefix_escapes_regex_metacharacters():
    from shared.secret_redaction import CustomPrefixRule

    rules = (CustomPrefixRule(prefix="my.tok$", min_length=14),)
    secret = "my.tok$ABCDEF12345"
    out, counts = redact_text(f"val={secret}", custom_prefixes=rules)
    assert out == "val=my.tok$[REDACTED]"
    assert counts == {"custom_prefix:my.tok$": 1}
    # Must not treat `.` as a wildcard.
    non_match = "myXtok$ABCDEF12345"
    assert redact_text(non_match, custom_prefixes=rules) == (non_match, {})


def test_validate_custom_prefix_rules_rejects_unsafe_inputs():
    from shared.secret_redaction import CustomPrefixRule, validate_custom_prefix_rules

    assert validate_custom_prefix_rules(None) == ()
    assert validate_custom_prefix_rules([{"prefix": "acme_", "minLength": 16}]) == (
        CustomPrefixRule(prefix="acme_", min_length=16),
    )
    # Deduplicates identical prefixes.
    assert (
        len(
            validate_custom_prefix_rules(
                [{"prefix": "acme_", "min_length": 16}, {"prefix": "acme_", "min_length": 20}]
            )
        )
        == 1
    )
    for bad in [
        "not-a-list",
        [{"prefix": "ab", "min_length": 16}],
        [{"prefix": "bad prefix", "min_length": 16}],
        [{"prefix": 'bad"pre', "min_length": 16}],
        [{"prefix": "acme_", "min_length": True}],
        [{"prefix": "acme_", "min_length": 4}],
        [{"prefix": f"p{i}_", "min_length": 12} for i in range(40)],
    ]:
        with pytest.raises(ValueError):
            validate_custom_prefix_rules(bad)


def test_redact_records_applies_custom_prefixes_without_logging_secret(caplog):
    from shared.secret_redaction import CustomPrefixRule

    secret = "acme_SUPERSECRETVALUE99"
    records = [{"input": f"use {secret}"}]
    with caplog.at_level(logging.INFO, logger="shared.secret_redaction"):
        redact_records(
            records,
            ("input",),
            project_id="proj-1",
            kind="spans",
            custom_prefixes=(CustomPrefixRule(prefix="acme_", min_length=16),),
        )
    assert records[0]["input"] == "use acme_[REDACTED]"
    assert "custom_prefix:acme_" in caplog.text
    assert secret not in caplog.text
