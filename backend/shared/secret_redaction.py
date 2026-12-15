"""Ingest-time credential redaction for stored trace text.

Span and trace ``input``/``output``/``metadata`` reach ClickHouse as the sender
wrote them, and an agent's traces routinely carry the provider keys it ran with.
A stored key outlives every rotation that misses it, so the ingest worker rewrites
known credential FORMATS to ``[REDACTED]`` before the rows are written.

What this module redacts, and what it deliberately does not:

- Known formats only (provider key prefixes, JWTs, PEM private keys, ``Bearer``
  tokens, ``Authorization: Basic``, a URL's ``user:password@``). No name-based
  rules (``password=…``, ``?key=…``, ``x-api-key:``): ingest redaction is
  destructive and irreversible, and a name rule would permanently blank ordinary
  customer fields called ``key`` or ``token``. Unprefixed provider keys, AWS
  secret access keys and name-only headers are known recall gaps.
- The marker is the same ``[REDACTED]`` the read side uses
  (``frontend/packages/core/src/lib/capture-policy.ts``), and a recognizable
  prefix is kept where the read side keeps one (``sk-ant-[REDACTED]``,
  ``ghp_[REDACTED]``, ``Bearer [REDACTED]``).
- Whole token or nothing: every body charset covers the format's full charset and
  every variable-length body is followed by a right boundary, so a match never
  leaves a tail of the secret behind.
- Base64 stays byte-identical. Images arrive here as data URIs (attachment
  extraction runs after the transform), and a prefix pattern that can start
  anywhere inside a base64 run rewrites random image bytes. So a prefix match
  must start at a left boundary (see ``_left_boundary_ok``), and matches that
  start inside a data URI's base64 body, a long base64 run, or a block of
  line-wrapped base64 (64/76 columns) are skipped. Known gap: a key on the line
  right after such a block reads as that block's last line and is kept.
- Serialized text stays valid: the fields are usually JSON (often JSON inside a
  JSON string), and no replacement contains a quote or a backslash. The PEM
  pattern stops before a closing quote when the END line is missing.
- Idempotent: redacting redacted text changes nothing.
- Linear time: a pattern is only tried where its leading literal occurs (found
  with ``str.find``), the left boundary is checked before the regex runs, bodies
  use possessive repeats with no ambiguous nesting, a run of repeated literals is
  skipped past once one has been tried, and identical strings are redacted once
  per ``redact_records`` call.
"""

from __future__ import annotations

import bisect
import json
import logging
import re
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass

from shared.span_attributes import CAPTURE_MARKER_ATTRIBUTES, SPAN_TREE_ATTRIBUTES

logger = logging.getLogger(__name__)

REDACTED = "[REDACTED]"
"""The marker every redaction writes. Must match ``REDACTED`` in capture-policy.ts."""

METADATA_WITHHELD_KEY = "traceroot.ingest_redaction_failed"
"""The key a fail-closed ``metadata`` value holds ``[REDACTED]`` under.

Set only when redaction itself raised on a span's metadata: everything but the
span-tree paths and capture markers is dropped, and this key says why. It is not
``traceroot.redacted``, which records SDK-side redaction and drives a UI badge.
"""

# Characters that continue a base64 / base64url run. A prefix match may not start
# right after one of these, or a run of image bytes could begin a "key". `=` is
# left out: padding only ends a run, and `KEY=<key>` is a common shape.
_RUN_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_-")
_HEX = frozenset("0123456789abcdefABCDEF")

# A prefix match that starts inside one of these is base64 data, not a credential:
# a data URI's body, or a run of 1024+ base64 characters (no prefix format is longer
# than ~200). JSON's `\/` escape continues a run. Unrolled loops of single-class
# repeats, so a 1 MiB image is scanned at class-repeat speed.
_LONG_RUN_MIN = 1024
_B64 = r"[A-Za-z0-9+/_-]"
_B64_PAD = r"[A-Za-z0-9+/=_-]"
_DATA_URI_BODY = re.compile(rf";base64,({_B64}*+(?:\\/{_B64}*+)*+={{0,2}})")
# `=` is padding: it may end a run but never continues one, so `data=<run>=<key>`
# does not make the key part of the run before it.
_RUN_FORWARD = re.compile(rf"{_B64}*+(?:\\/{_B64}*+)*+=*+")
# Matched against the reversed text before a position, so `\/` reads `/\`, and an
# `=` counts only when the character after it (before it here) is `=` too.
_RUN_BACKWARD = re.compile(rf"(?:/\\|{_B64}|(?<==)=){{0,{_LONG_RUN_MIN}}}")


def _left_boundary_ok(text: str, start: int) -> bool:
    """Whether a prefix match may start at ``start``.

    It may at the start of the text, after any character that cannot continue a
    base64 run, or right after an escape that ends one in serialized text: a JSON
    escape (``\\n``, ``\\t``, ``\\/``, ``\\u003e``) or a percent escape (``%20``).
    """
    if start == 0:
        return True
    prev = text[start - 1]
    if prev not in _RUN_CHARS:
        return True
    if start >= 2 and text[start - 2] == "\\" and prev in "nrtbf/":
        return True
    if start >= 6 and text[start - 6 : start - 4] == "\\u" and _all_hex(text, start - 4, start):
        return True
    return start >= 3 and text[start - 3] == "%" and _all_hex(text, start - 2, start)


def _left_boundary_or_slash_ok(text: str, start: int) -> bool:
    """``_left_boundary_ok``, or right after a raw ``/`` (a URL path segment).

    Only for prefixes containing ``-`` or ``_``: a standard-base64 run can hold
    ``/`` but never ``-`` or ``_``, and base64url has no ``/``, so ``/`` followed
    by such a prefix cannot come from inside one base64 alphabet. Alnum-only
    prefixes (``AKIA``, ``AIza``, ``eyJ``) keep the plain boundary.
    """
    return (start > 0 and text[start - 1] == "/") or _left_boundary_ok(text, start)


def _bearer_boundary_ok(text: str, start: int) -> bool:
    """``bearer`` needs a boundary only in its ``bearer+`` form, the one base64 can spell.

    A space or ``%20`` after it cannot occur in a base64 run, so those forms are
    found wherever they are (``HTTP_AUTHORIZATIONbearer 1…``-style glue included).
    """
    return text[start + 6 : start + 7] != "+" or _left_boundary_ok(text, start)


def _all_hex(text: str, begin: int, end: int) -> bool:
    return all(c in _HEX for c in text[begin:end])


class _Protected:
    """The base64 regions of one text, worked out only around the matches that need it.

    Data URI bodies are found in one pass on first use (each starts at a literal
    ``;base64,``). Long runs are measured per match, from its start outwards, and
    remembered, so the matches inside one image cost one scan of it. A run that is
    one line of line-wrapped base64 counts as long when the wrapped block around it
    is (see ``_wrapped_block_length``).
    """

    def __init__(self, text: str) -> None:
        self._text = text
        self._uri_starts: list[int] | None = None
        self._uri_ends: list[int] = []
        self._run_starts: list[int] = []
        self._run_ends: list[int] = []
        self._run_long: list[bool] = []

    def contains(self, pos: int) -> bool:
        if self._uri_starts is None:
            self._uri_starts, self._uri_ends = [], []
            if ";base64," in self._text:
                for m in _DATA_URI_BODY.finditer(self._text):
                    self._uri_starts.append(m.start(1))
                    self._uri_ends.append(m.end(1))
        if _inside(self._uri_starts, self._uri_ends, pos):
            return True
        i = bisect.bisect_right(self._run_starts, pos) - 1
        if i >= 0 and pos < self._run_ends[i]:
            return self._run_long[i]
        # Both patterns match the empty string, so neither returns None.
        window = self._text[max(0, pos - _LONG_RUN_MIN) : pos][::-1]
        back = _RUN_BACKWARD.match(window)
        forward = _RUN_FORWARD.match(self._text, pos)
        assert back is not None and forward is not None
        start, end = pos - back.end(), forward.end()
        long = end - start >= _LONG_RUN_MIN or (
            _wrapped_block_length(self._text, start, end) >= _LONG_RUN_MIN
        )
        i = bisect.bisect_left(self._run_starts, start)
        self._run_starts.insert(i, start)
        self._run_ends.insert(i, end)
        self._run_long.insert(i, long)
        return long


# Line-wrapped base64 (MIME: 76 columns, PEM: 64) puts a line break, raw or
# JSON-escaped, every few dozen characters, and each line start is a left
# boundary. Without this, a base64url line that happens to begin with `sk-` and
# 32 alnum characters reads as a key (about 1 in 50 wrapped 1 MiB images). A line
# counts as part of a block only at exactly one of these widths, so a list of keys,
# one per line, never forms a block.
_WRAP_WIDTHS = (64, 76)
_LINE_BREAKS = ("\\r\\n", "\\n", "\r\n", "\n")
_LINE_FORWARD = re.compile(rf"{_B64}{{0,{max(_WRAP_WIDTHS) + 1}}}")
_LINE_BACKWARD = re.compile(rf"{_B64}{{0,{max(_WRAP_WIDTHS) + 1}}}")  # on reversed text


def _match_len(regex: re.Pattern[str], text: str, pos: int) -> int:
    """Length of ``regex`` matched at ``pos``; for patterns that also match empty."""
    m = regex.match(text, pos)
    assert m is not None
    return m.end() - pos


def _wrapped_block_length(text: str, start: int, end: int) -> int:
    """How long the block of full-width wrapped lines around the run ``[start, end)`` is.

    0 unless the run is one line of such a block: it follows a full-width line, or
    is a full-width line itself followed by another line. Bounded at
    ``_LONG_RUN_MIN`` in each direction.
    """
    # A JSON-escaped break leaves its `n` / `r` at the head of the measured run.
    if start > 0 and text[start - 1] == "\\" and text[start : start + 1] in ("n", "r"):
        start += 1
    total = end - start
    # Backwards: full-width lines ending right before this one.
    line_start = start
    while total < _LONG_RUN_MIN:
        brk = next((b for b in _LINE_BREAKS if text.startswith(b, line_start - len(b))), None)
        if brk is None:
            break
        line_end = line_start - len(brk)
        window = text[max(0, line_end - max(_WRAP_WIDTHS) - 1) : line_end][::-1]
        width = _match_len(_LINE_BACKWARD, window, 0)
        if width and text[line_end - width - 1 : line_end - width + 1] in ("\\n", "\\r"):
            width -= 1  # the `n` / `r` of the escaped break before this line
        if width not in _WRAP_WIDTHS:
            break
        total += width
        line_start = line_end - width
    # Forwards: only from a full-width line, through the following ones.
    line_end, width = end, end - start
    while total < _LONG_RUN_MIN and width in _WRAP_WIDTHS:
        brk = next((b for b in _LINE_BREAKS if text.startswith(b, line_end)), None)
        if brk is None:
            break
        line_start = line_end + len(brk)
        width = _match_len(_LINE_FORWARD, text, line_start)
        total += width
        line_end = line_start + width
    return total


def _inside(starts: list[int], ends: list[int], pos: int) -> bool:
    i = bisect.bisect_right(starts, pos) - 1
    return i >= 0 and pos < ends[i]


@dataclass(frozen=True)
class _Pattern:
    name: str
    regex: re.Pattern[str]
    replace: Callable[[re.Match[str]], str]
    starts: tuple[str, ...]
    """Every literal a match can start with; only their occurrences are tried."""
    ci: bool = False
    """Case-insensitive: ``starts`` are lower case and found in the lower-cased text."""
    boundary: Callable[[str, int], bool] | None = _left_boundary_ok
    """Checked at a candidate before the regex runs; ``None`` for formats whose own
    context (``-----BEGIN``, ``://``, ``authorization:``) cannot occur in base64."""
    skip_base64: bool = True
    """Skip a match that starts inside a data URI body or a long base64 run."""
    accept: Callable[[re.Match[str]], bool] | None = None
    """A further condition on a match; a rejected match is not redacted."""


def _keep_prefix(m: re.Match[str]) -> str:
    return m.group(1) + REDACTED


def _whole(_m: re.Match[str]) -> str:
    return REDACTED


def _pem(m: re.Match[str]) -> str:
    label = m.group("label")
    return f"-----BEGIN {label}-----{REDACTED}-----END {label}-----"


# Right boundary for alnum / base64url-charset tokens: the next character does not
# continue the token, so a fixed-length shape never matches the head of a longer run.
_RB = r"(?![A-Za-z0-9_-])"
# A bearer token's characters (RFC 6750 b64token), with JSON's `\/` escape.
_TOKEN = r"(?:[A-Za-z0-9._~+=-]|\\?/)"
# `Authorization` header up to its value, in plain, JSON, escaped-JSON or dict form.
_AUTH_HEADER = r"authorization[\\\"']*\s*[:=]\s*[\\\"']*"
# A URL userinfo part: no separator, quote, escape, brace, bracket or angle bracket.
# `"` is what keeps a match inside one JSON string; `'` is excluded for Python
# reprs, so a password containing `'` is not found (a known gap). `,` is allowed.
_USERINFO = r"[^\s/:@\"'\\{}\[\]<>]"

# Order is the tie-break for matches starting at the same index: the more specific
# shape first.
_PATTERNS: tuple[_Pattern, ...] = (
    # `-----BEGIN [<TYPE> ]PRIVATE KEY[ BLOCK]-----` to the matching END line. With
    # no END line it stops before a `"` and any backslashes escaping it (the end of
    # the JSON string holding it, at any encoding depth) or at the end of the text,
    # so every level of the surrounding JSON still parses.
    _Pattern(
        "private_key",
        re.compile(
            r"-----BEGIN (?P<label>(?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?)-----"
            r'(?:[^"\\]|\\++(?!"))*?'
            r'(?:-----END (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----|(?=\\*")|\Z)'
        ),
        _pem,
        ("-----BEGIN ",),
        boundary=None,
        skip_base64=False,
    ),
    # `Authorization: Bearer <token>`: the header name is context enough for a
    # token of 8+ characters. No left boundary, so `Proxy-Authorization`,
    # `X-Authorization` and `HTTP_AUTHORIZATION` are covered.
    _Pattern(
        "bearer",
        re.compile(rf"(?i:({_AUTH_HEADER}bearer(?:\s+|%20|\+))){_TOKEN}{{8,}}+"),
        _keep_prefix,
        ("authorization",),
        ci=True,
        boundary=None,
    ),
    # `Authorization: Basic <base64 user:pass>`, only after the header name:
    # "Basic" alone is an ordinary word.
    _Pattern(
        "basic_auth",
        re.compile(
            rf"(?i:({_AUTH_HEADER}basic(?:\s+|%20|\+)))(?:[A-Za-z0-9+]|\\?/){{8,}}+={{0,2}}"
            r"(?![A-Za-z0-9+/=])"
        ),
        _keep_prefix,
        ("authorization",),
        ci=True,
        boundary=None,
    ),
    # `Bearer <token>` anywhere (also `bearer%20` / `bearer+` in URLs and forms).
    # Without the header name, prose must survive ("Use Bearer authentication"):
    # the token needs 16+ characters and a digit, on the same line.
    _Pattern(
        "bearer",
        re.compile(rf"(?i:(bearer(?:[ \t]+|%20|\+))){_TOKEN}{{16,}}+"),
        _keep_prefix,
        ("bearer",),
        ci=True,
        boundary=_bearer_boundary_ok,
        accept=lambda m: any(c.isdigit() for c in m.group(0)[len(m.group(1)) :]),
    ),
    # A JWT: base64url `eyJ…` header, `.eyJ…` payload, `.signature`.
    _Pattern(
        "jwt",
        re.compile(r"eyJ[A-Za-z0-9_-]{8,}+\.eyJ[A-Za-z0-9_-]{8,}+\.[A-Za-z0-9_-]{8,}+" + _RB),
        _whole,
        ("eyJ",),
    ),
    # The password of `scheme://[user]:password@host` (also with JSON `\/` escapes).
    # Empty user allowed (`redis://:pw@host`); the scheme is not checked.
    _Pattern(
        "url_password",
        re.compile(rf"(:(?:\\?/){{2}}{_USERINFO}{{0,256}}:){_USERINFO}{{1,256}}@"),
        lambda m: f"{m.group(1)}{REDACTED}@",
        ("://", ":\\/\\/"),
        boundary=None,
        skip_base64=False,
    ),
    # Anthropic: `sk-ant-api03-…` / `sk-ant-admin01-…` / `sk-ant-oat01-…`, ~108 chars
    # of base64url after the prefix.
    _Pattern(
        "anthropic",
        re.compile(r"(sk-ant-)[A-Za-z0-9_-]{20,}+"),
        _keep_prefix,
        ("sk-ant-",),
        boundary=_left_boundary_or_slash_ok,
    ),
    # OpenAI project / admin / service-account / user (`sk-None-`) keys: base64url
    # body (~150 chars).
    _Pattern(
        "openai",
        re.compile(r"(sk-(?:proj|admin|svcacct|None)-)[A-Za-z0-9_-]{20,}+"),
        _keep_prefix,
        ("sk-proj-", "sk-admin-", "sk-svcacct-", "sk-None-"),
        boundary=_left_boundary_or_slash_ok,
    ),
    # OpenRouter: `sk-or-v1-` + 64 hex (any base64url char accepted so no tail is left).
    _Pattern(
        "openrouter",
        re.compile(r"(sk-or-v1-)[A-Za-z0-9_-]{20,}+"),
        _keep_prefix,
        ("sk-or-v1-",),
        boundary=_left_boundary_or_slash_ok,
    ),
    # Legacy `sk-` + 32+ alnum (OpenAI user keys: 48; several other providers: 32
    # hex), then any `-`/`_` suffix so a suffixed key leaves no tail. The 32-alnum
    # run keeps `sk-learn-<words>` identifiers out.
    _Pattern(
        "sk_legacy",
        re.compile(r"(sk-)[A-Za-z0-9]{32,}+[A-Za-z0-9_-]*+"),
        _keep_prefix,
        ("sk-",),
        boundary=_left_boundary_or_slash_ok,
    ),
    # Stripe secret / restricted keys: `sk_live_` / `sk_test_` / `rk_live_` / `rk_test_` + 24-99 alnum.
    _Pattern(
        "stripe",
        re.compile(r"([sr]k_(?:live|test)_)[A-Za-z0-9]{20,}+" + _RB),
        _keep_prefix,
        ("sk_live_", "sk_test_", "rk_live_", "rk_test_"),
        boundary=_left_boundary_or_slash_ok,
    ),
    # GitHub classic tokens: `ghp_` / `gho_` / `ghu_` / `ghs_` / `ghr_` + 36 alnum.
    _Pattern(
        "github",
        re.compile(r"(gh[pousr]_)[A-Za-z0-9]{30,}+" + _RB),
        _keep_prefix,
        ("ghp_", "gho_", "ghu_", "ghs_", "ghr_"),
        boundary=_left_boundary_or_slash_ok,
    ),
    # GitHub fine-grained PAT: `github_pat_` + 22 alnum + `_` + 59 alnum (looser
    # lengths accepted).
    _Pattern(
        "github",
        re.compile(r"(github_pat_)[A-Za-z0-9]{20,}+_[A-Za-z0-9]{50,}+" + _RB),
        _keep_prefix,
        ("github_pat_",),
        boundary=_left_boundary_or_slash_ok,
    ),
    # Slack: `xoxb-` / `xoxp-` / `xoxa-` / `xoxe-` / … followed by the digits every
    # Slack token starts with (keeps `xoxo-<word>` prose out).
    _Pattern(
        "slack",
        re.compile(r"(xox[abeoprs]-)[0-9][A-Za-z0-9_-]{9,}+"),
        _keep_prefix,
        ("xoxa-", "xoxb-", "xoxe-", "xoxo-", "xoxp-", "xoxr-", "xoxs-"),
        boundary=_left_boundary_or_slash_ok,
    ),
    # AWS access key id: `AKIA` (long-term) / `ASIA` (temporary) + 16 upper alnum.
    _Pattern(
        "aws_access_key_id",
        re.compile(r"(AKIA|ASIA)[A-Z0-9]{16}" + _RB),
        _keep_prefix,
        ("AKIA", "ASIA"),
    ),
    # Google API key: `AIza` + 35 base64url.
    _Pattern(
        "google_api_key",
        re.compile(r"(AIza)[A-Za-z0-9_-]{35}" + _RB),
        _keep_prefix,
        ("AIza",),
    ),
    # Groq: `gsk_` + 52 alnum.
    _Pattern(
        "groq",
        re.compile(r"(gsk_)[A-Za-z0-9]{52}" + _RB),
        _keep_prefix,
        ("gsk_",),
        boundary=_left_boundary_or_slash_ok,
    ),
    # xAI: `xai-` + 80 alnum (`_` tolerated so no tail is left).
    _Pattern(
        "xai",
        re.compile(r"(xai-)[A-Za-z0-9_]{70,90}+" + _RB),
        _keep_prefix,
        ("xai-",),
        boundary=_left_boundary_or_slash_ok,
    ),
    # Hugging Face access token: `hf_` + 34 letters (digits tolerated).
    _Pattern(
        "huggingface",
        re.compile(r"(hf_)[A-Za-z0-9]{30,40}+" + _RB),
        _keep_prefix,
        ("hf_",),
        boundary=_left_boundary_or_slash_ok,
    ),
    # Perplexity: `pplx-` + 48 alnum.
    _Pattern(
        "perplexity",
        re.compile(r"(pplx-)[A-Za-z0-9]{32,64}+" + _RB),
        _keep_prefix,
        ("pplx-",),
        boundary=_left_boundary_or_slash_ok,
    ),
    # Replicate: `r8_` + 37 alnum.
    _Pattern(
        "replicate",
        re.compile(r"(r8_)[A-Za-z0-9]{32,40}+" + _RB),
        _keep_prefix,
        ("r8_",),
        boundary=_left_boundary_or_slash_ok,
    ),
    # TraceRoot API key: `tr-<uuid>`, any case (the key check is case-insensitive).
    _Pattern(
        "traceroot",
        re.compile(r"(?i:(tr-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})" + _RB),
        _keep_prefix,
        ("tr-",),
        ci=True,
        boundary=_left_boundary_or_slash_ok,
    ),
)

PATTERN_NAMES: tuple[str, ...] = tuple(dict.fromkeys(p.name for p in _PATTERNS))
"""Every name ``redact_text`` may count a redaction under."""


def _starts_at(haystack: str, literals: tuple[str, ...]) -> list[int]:
    """Every index where one of ``literals`` occurs in ``haystack``, ascending."""
    found: list[int] = []
    for literal in literals:
        i = haystack.find(literal)
        while i != -1:
            found.append(i)
            i = haystack.find(literal, i + 1)
    if len(literals) > 1:
        found.sort()
    return found


def redact_text(text: str) -> tuple[str, dict[str, int]]:
    """Redact known credential formats in ``text``.

    Args:
        text (str): Any text; usually a JSON document or a JSON string.

    Returns:
        tuple[str, dict[str, int]]: The redacted text (``text`` itself when nothing
        matched) and how many secrets each pattern replaced, by pattern name.
    """
    lower: str | None = None
    protected: _Protected | None = None
    # (start, end, priority, replacement, name) for every accepted match.
    found: list[tuple[int, int, int, str, str]] = []
    for priority, pattern in enumerate(_PATTERNS):
        if pattern.ci:
            if lower is None:
                lower = text.lower()
            haystack = lower
        else:
            haystack = text
        if len(haystack) != len(text):
            # Lower-casing changed the length (a few non-ASCII letters do), so
            # its indexes are not the text's: scan the text with the regex instead.
            matches = list(pattern.regex.finditer(text))
            candidates = [m.start() for m in matches]
        else:
            matches = None
            candidates = _starts_at(haystack, pattern.starts)
        resume = 0
        for n, start in enumerate(candidates):
            if start < resume:
                continue
            if pattern.boundary is not None and not pattern.boundary(text, start):
                continue
            m = matches[n] if matches is not None else pattern.regex.match(text, start)
            if m is None:
                continue
            if pattern.accept is not None and not pattern.accept(m):
                # Only `bearer` has a condition (a digit in the token). A later
                # candidate inside this token whose separator is `+` has a suffix
                # of it as token, so no digit either; one with a space or `%20`
                # must end where this token ends. So resume at the last literal
                # that can still end there: linear, and nothing valid is skipped.
                resume = m.end() - min(map(len, pattern.starts))
                continue
            # No candidate inside an accepted match can start a non-overlapping one.
            resume = m.end()
            if pattern.skip_base64:
                if protected is None:
                    protected = _Protected(text)
                if protected.contains(start):
                    continue
            replacement = pattern.replace(m)
            if replacement != m.group(0):
                found.append((start, m.end(), priority, replacement, pattern.name))
    if not found:
        return text, {}

    # Earliest start wins, then pattern order. A later match that overlaps a kept
    # one is dropped; if it reaches past it, the kept one is widened to cover it,
    # so no part of either secret survives.
    found.sort(key=lambda f: (f[0], f[2]))
    kept: list[tuple[int, int, str, str]] = []
    for start, end, _, replacement, name in found:
        if kept and start < kept[-1][1]:
            if end > kept[-1][1]:
                k_start, _, k_replacement, k_name = kept[-1]
                kept[-1] = (k_start, end, k_replacement, k_name)
            continue
        kept.append((start, end, replacement, name))

    parts: list[str] = []
    counts: dict[str, int] = {}
    pos = 0
    for start, end, replacement, name in kept:
        parts.append(text[pos:start])
        parts.append(replacement)
        counts[name] = counts.get(name, 0) + 1
        pos = end
    parts.append(text[pos:])
    return "".join(parts), counts


def redact(text: str) -> str:
    """``redact_text`` without the counts."""
    return redact_text(text)[0]


def _withhold(field: str, value: str) -> str:
    """The fail-closed value of a field whose redaction raised.

    ``metadata`` keeps the span-tree paths and capture markers (the live tree and
    the "content was cut" badges depend on them) when it is a JSON object, and
    holds ``[REDACTED]`` under ``METADATA_WITHHELD_KEY``; it stays a JSON object
    either way. Every other field becomes ``[REDACTED]``.
    """
    if field != "metadata":
        return REDACTED
    try:
        parsed = json.loads(value)
        kept_keys = SPAN_TREE_ATTRIBUTES + CAPTURE_MARKER_ATTRIBUTES
        kept = {k: parsed[k] for k in kept_keys if k in parsed} if isinstance(parsed, dict) else {}
    except Exception:
        kept = {}
    kept[METADATA_WITHHELD_KEY] = REDACTED
    return json.dumps(kept)


def redact_records(
    records: list[dict],
    fields: tuple[str, ...],
    *,
    project_id: str,
    kind: str,
    counts: Counter[str] | None = None,
) -> None:
    """Redact ``fields`` of every record in place.

    Only ``str`` values are touched. Identical strings are redacted once per call
    (a trace's input is usually its root span's input). Fails closed per field: if
    redaction raises, the field is withheld (see ``_withhold``) and one log line
    per call names the project, record kind and fields — never a value.

    Args:
        records (list[dict]): Rows about to be stored.
        fields (tuple[str, ...]): Field names to redact where present.
        project_id (str): For the failure log.
        kind (str): Record kind for the failure log, e.g. ``"spans"``.
        counts (Counter[str] | None): When given, incremented by pattern name with
            every redaction made (repeated strings count each time).
    """
    memo: dict[str, tuple[str, dict[str, int]]] = {}
    failed: dict[str, str] = {}  # field -> exception type name
    for record in records:
        for field in fields:
            value = record.get(field)
            if not isinstance(value, str):
                continue
            hit = memo.get(value)
            if hit is None:
                try:
                    hit = redact_text(value)
                except Exception as exc:
                    record[field] = _withhold(field, value)
                    failed.setdefault(field, type(exc).__name__)
                    continue
                memo[value] = hit
            redacted, found = hit
            if redacted is not value:
                record[field] = redacted
            if counts is not None and found:
                counts.update(found)
    if failed:
        # The exception's message is not logged: it could quote the value.
        logger.error(
            "Secret redaction failed; fields withheld: project_id=%s kind=%s fields=%s errors=%s",
            project_id,
            kind,
            sorted(failed),
            sorted(set(failed.values())),
        )
