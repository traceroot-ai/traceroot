from __future__ import annotations

import re

import httpx
import pytest

from traceroot_harbor.client import ApiError, Client


def _client(handler):
    return Client(
        "https://h", "secret-key-value", max_attempts=3, transport=httpx.MockTransport(handler)
    )


def test_retries_transient_then_succeeds(monkeypatch):
    monkeypatch.setattr("time.sleep", lambda _s: None)
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(503) if len(calls) < 3 else httpx.Response(200, json={"ok": 1})

    assert _client(handler).read_run("r") == {"ok": 1} and len(calls) == 3


def test_error_detail_is_surfaced_and_key_never_in_message():
    c = _client(lambda r: httpx.Response(409, json={"detail": "conflict"}))
    with pytest.raises(ApiError) as e:
        c.read_run("r")
    assert e.value.status == 409 and "secret-key-value" not in str(e.value)


def test_get_trace_404_is_none():
    assert _client(lambda r: httpx.Response(404, json={"detail": "nf"})).get_trace("x") is None


def test_visible_trace_is_not_posted_again():
    from types import SimpleNamespace

    from traceroot_harbor.upload import _already_visible

    built = SimpleNamespace(trace_id="t", span_count=2)
    spans = {"spans": [{"span_id": "a"}, {"span_id": "b"}]}
    ok = _client(lambda r: httpx.Response(200, json=spans))
    short = _client(lambda r: httpx.Response(200, json={"spans": [{"span_id": "a"}]}))
    gone = _client(lambda r: httpx.Response(404, json={"detail": "nf"}))
    assert _already_visible(ok, built) and not _already_visible(short, built)
    assert not _already_visible(gone, built)


def test_plain_http_to_remote_host_is_refused_but_loopback_allowed():
    with pytest.raises(ValueError, match="plain http"):
        Client("http://example.com", "k")
    Client("http://localhost:8000", "k").close()
    Client("https://cloud.example.com", "k").close()
    with pytest.raises(ValueError):
        Client("ftp://x", "k")


def test_api_error_carries_the_server_detail_and_auth_flag():
    c = _client(lambda r: httpx.Response(403, json={"detail": "scope missing"}))
    with pytest.raises(ApiError) as e:
        c.read_run("r")
    assert e.value.detail == "scope missing" and e.value.is_auth_failure


def test_trace_post_is_not_resent_after_an_ambiguous_failure(monkeypatch):
    monkeypatch.setattr("time.sleep", lambda _s: None)
    for outcome in (httpx.Response(503), httpx.ConnectError("lost")):
        calls = []

        def handler(req, outcome=outcome, calls=calls):
            calls.append(1)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        with pytest.raises(ApiError):
            _client(handler).post_traces(b"x")
        assert len(calls) == 1, "the server may have accepted it: never resend blindly"


def test_trace_post_is_resent_only_when_the_server_refused_it(monkeypatch):
    monkeypatch.setattr("time.sleep", lambda _s: None)
    calls = []

    def handler(req):
        calls.append(1)
        return httpx.Response(429) if len(calls) < 3 else httpx.Response(200, json={"ok": 1})

    assert _client(handler).post_traces(b"x") == {"ok": 1} and len(calls) == 3


def test_key_fingerprint_is_stable_short_and_hides_the_key():
    from traceroot_harbor.client import key_fingerprint

    fp = key_fingerprint("PLACEHOLDER-KEY")
    assert fp == key_fingerprint("PLACEHOLDER-KEY") and re.fullmatch(r"[0-9a-f]{12}", fp)
    assert fp != key_fingerprint("PLACEHOLDER-KEY2") and "PLACEHOLDER" not in fp
