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
  secret access keys and name-only headers are known recall gaps. Raw
  slashes, whitespace, double quotes and backslashes delimit connection URLs in
  serialized text. Percent-encode these and ambiguous userinfo delimiters in a
  password so a part of it cannot be read as a host, query or fragment.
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
  must start at a left boundary (see ``_left_boundary_ok``) and outside every
  base64 region (see ``_base64_regions``).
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
from collections.abc import Callable, Iterator
from dataclasses import dataclass

from shared.span_attributes import (
    CAPTURE_MARKER_ATTRIBUTES,
    SPAN_IDS_PATH,
    SPAN_PATH,
    SPAN_STARTS_PATH,
)

logger = logging.getLogger(__name__)

REDACTED = "[REDACTED]"
"""The marker every redaction writes. Must match ``REDACTED`` in capture-policy.ts."""

_MAX_FALLBACK_ANCESTORS = 256

METADATA_WITHHELD_KEY = "traceroot.ingest_redaction_failed"
"""The key a fail-closed ``metadata`` value holds ``[REDACTED]`` under.

Set only when redaction itself raised on metadata. The fallback retains validated
span IDs, timestamps and boolean capture markers, and withholds names. It is not
``traceroot.redacted``, which records SDK-side redaction and drives a UI badge.
"""

# Characters that continue a base64 / base64url run. A prefix match may not start
# right after one of these, or a run of image bytes could begin a "key". `=` is
# left out: padding only ends a run, and `KEY=<key>` is a common shape.
_RUN_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_-")
_HEX = frozenset("0123456789abcdefABCDEF")

_LONG_RUN_MIN = 1024
_B64 = r"[A-Za-z0-9+/_-]"
_NOT_AFTER_B64 = r"(?<![A-Za-z0-9+/_-])"
_LINE_BREAK = r"(?:\\r\\n|\\n|\r\n|\n)"
# A data URI body is protected only when it is genuine base64: the standard alphabet
# RFC 2397 uses, at most two `=`, then a character no token continues with, and a
# decodable length (see `_decodable_length`). So a key pasted after `;base64,`
# (`sk-…`, a JWT) is scanned, while a long base64url image is still a long run.
_B64_STD = r"[A-Za-z0-9+/]"
_DATA_URI_BODY = re.compile(
    rf";base64,({_B64_STD}*+(?:\\/{_B64_STD}*+)*+={{0,2}})(?![A-Za-z0-9+/=_.~-])"
)
_BASE64_RUN = re.compile(rf"{_NOT_AFTER_B64}(?:{_B64}|\\/)++=*+")
# A block's first line may also follow a JSON-escaped break (a PEM body in a JSON
# string), whose `n` / `r` would otherwise read as part of the run.
_WRAPPED_BLOCK = re.compile(
    rf"(?:{_NOT_AFTER_B64}|(?<=\\[nr]))(?:(?:{_B64}{{76}}|{_B64}{{64}}){_LINE_BREAK})++{_B64}*+"
)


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
    prefixes (``AKIA``, ``AIza``) keep the plain boundary. ``eyJ`` is the
    exception: a JWT needs two ``.``, which no base64 alphabet has.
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


def _decodable_length(text: str, start: int, end: int) -> bool:
    """Whether the base64 body ``text[start:end]`` has a length base64 can decode.

    ``\\/`` escapes count as one character. A padded body is a whole number of
    4-character groups; an unpadded one cannot leave a single character over.
    """
    n = end - start - text.count("\\/", start, end)
    return n % 4 == 0 or (text[end - 1 : end] != "=" and n % 4 != 1)


def _base64_regions(text: str) -> tuple[list[int], list[int]]:
    """The base64 regions of ``text``, as sorted, disjoint ``(starts, ends)``.

    A prefix pattern can start anywhere inside a base64 run, so a match that starts
    in one of these is image bytes, not a credential:

    - a data URI's body that is genuine base64 (each starts at a literal ``;base64,``);
    - a run of ``_LONG_RUN_MIN``+ base64 characters, since no prefix format is
      longer than ~200. JSON's ``\\/`` escape continues a run; ``=`` is padding and
      only ends one, so ``data=<run>=<key>`` does not make the key part of the run;
    - a block of line-wrapped base64 (MIME: 76 columns, PEM: 64) with raw or
      JSON-escaped line breaks, holding ``_LONG_RUN_MIN``+ base64 characters. Each
      wrapped line starts at a left boundary, so without this a base64url line that
      happens to begin with ``sk-`` and 32 alnum characters reads as a key (about 1
      in 50 wrapped 1 MiB images). Only lines of exactly 64 or 76 characters, then
      one last line of any length, form a block, so a list of keys, one per line,
      never does. Known gap: a key on the line right after such a block reads as
      that block's last line and is kept.

    Found once per text, on the first match that needs them. Each regex is tried
    only where a run (or a line) starts and its repeats are possessive, so one
    pass over a 1 MiB image costs one scan of it.
    """
    uris = _DATA_URI_BODY.finditer(text) if ";base64," in text else ()
    spans = [m.span(1) for m in uris if _decodable_length(text, *m.span(1))]
    spans += [m.span() for m in _BASE64_RUN.finditer(text) if m.end() - m.start() >= _LONG_RUN_MIN]
    for m in _WRAPPED_BLOCK.finditer(text):
        block = m.group()
        breaks = block.count("\n") + block.count("\r") + 2 * block.count("\\")
        if len(block) - breaks >= _LONG_RUN_MIN:
            spans.append(m.span())
    spans.sort()
    starts: list[int] = []
    ends: list[int] = []
    for start, end in spans:
        if ends and start < ends[-1]:
            ends[-1] = max(ends[-1], end)
        else:
            starts.append(start)
            ends.append(end)
    return starts, ends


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
    """Skip a match that starts inside a base64 region (see ``_base64_regions``)."""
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
# A bearer token's characters (RFC 6750 b64token), with JSON's `\/` escape and the
# percent escapes of the b64token characters a URL or form encodes (`+`, `/`, `=`,
# `~`). Other escapes end the token: `%20`, `%26` or `%22` is the text around it.
_TOKEN = r"(?:[A-Za-z0-9._~+=-]|\\?/|%(?:2[BbFf]|3[Dd]|7[Ee]))"
_PERCENT_ESCAPE = re.compile(r"%[0-9A-Fa-f]{2}")
# `Authorization` header up to its value, in plain, JSON, escaped-JSON or dict form,
# also as the first item of an OpenTelemetry header array (`"…authorization": ["…`).
# The whitespace after `[` is matched only with the `[`, so a whitespace run has
# one way to match (two adjacent repeats would try every split of it).
_AUTH_HEADER = r"authorization[\\\"']*\s*[:=]\s*(?:\[\s*)?[\\\"']*"
# The same, also percent-encoded (`Authorization%3A%20Bearer%20…` in a URL or form).
_AUTH_HEADER_OR_ENCODED = (
    r"authorization[\\\"']*(?:\s|%20)*(?:[:=]|%3[AaDd])(?:\s|%20)*(?:\[\s*)?[\\\"']*"
)
# A colon inside a Compose username expression is part of the username.
# One flat run up to the last @ bounds the scan to this URL (including JSON \/).
# A bracketed IPv6 host cannot match the username.
_URL_USERINFO = re.compile(
    r""":(?:\\?/){2}((?!\[[0-9A-Fa-f]*:)(?:\$\{[^\s{}/"'\\]*+\}|[^\s/?#:"'\\])*+):"""
    r"""([^\s/"\\]+@)"""
)
_URL_PORT = re.compile(r"[0-9]{1,5}(?:[?#][A-Za-z0-9_%~.-]+=|'[,:]')")
_NETWORK_PORT = re.compile(r"[0-9]{1,5}(?:[?#]|'[,:]')")
_FIELD_END = re.compile(r"'[,:]'")
_WEB_FIELD_END = re.compile(r"'[,:]'|[?#]")
_QUOTE_END = re.compile(r"'[,:;)\]}>]")
# Interpret a closing delimiter after a port in the context that opened the URL.
_WRAPPED_PORTS = {
    "'": re.compile(rf"[0-9]{{1,5}}{_QUOTE_END.pattern}"),
    "(": re.compile(r"[0-9]{1,5}\)\["),
    "[": re.compile(r"[0-9]{1,5}\]@"),
    "<": re.compile(r"[0-9]{1,5}\|"),
}
_SCHEME_CHARS = frozenset("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+.-")
_REFERENCE_NAME = r"[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*"
_URL_PASSWORD_REFERENCE = re.compile(
    rf"\$?\{{{_REFERENCE_NAME}\}}|\{{\{{{_REFERENCE_NAME}\}}\}}|<{_REFERENCE_NAME}>|\[[A-Z][A-Z0-9_-]*\]",
    re.ASCII,
)
_NETWORK_SCHEME = re.compile(r"(?:https?|wss?|ftps?|grpcs?|smtps?)\Z", re.ASCII | re.IGNORECASE)


def _network_scheme(text: str, colon: int) -> str:
    # These schemes are at most five characters. Match the read-side word or
    # serialized-escape boundary, including transports such as git+https.
    match = _NETWORK_SCHEME.search(text, max(0, colon - 5), colon)
    if match and (_left_boundary_ok(text, match.start()) or text[match.start() - 1] in "+/-"):
        return match[0].lower()
    return ""


def _url_password_spans(text: str) -> Iterator[tuple[int, int]]:
    for match in _URL_USERINFO.finditer(text):
        start, end = match.span(2)
        scheme = _network_scheme(text, match.start())
        port = _NETWORK_PORT if scheme else _URL_PORT
        scheme_start = match.start()
        while scheme_start and text[scheme_start - 1] in _SCHEME_CHARS:
            scheme_start -= 1
        opener = text[scheme_start - 1] if scheme_start else ""
        wrapped_port = _WRAPPED_PORTS.get(opener)
        if opener == "<" and scheme not in ("http", "https"):
            wrapped_port = None
        if match[1] and (
            port.match(text, start) or (wrapped_port and wrapped_port.match(text, start))
        ):
            # The @ can belong to an email in a query, fragment or adjacent field.
            continue
        first_at = text.index("@", start, end)
        # In a DSN, raw @, ? and # can all be password characters. Take the last
        # @, stopping at the next quoted field. HTTP URLs with a complete
        # authority can also be followed by a query or fragment containing email.
        if opener == "'" and (closing_quote := _QUOTE_END.search(text, first_at + 1, end)):
            end = closing_quote.start()
        field_end = (
            _WEB_FIELD_END
            if scheme in ("http", "https", "ws", "wss", "ftp", "ftps")
            else _FIELD_END
        )
        boundary = field_end.search(text, first_at + 1, end)
        last_at = text.rindex("@", start, boundary.start() if boundary else end)
        # A reference can be useful in stored configuration. An expression with a
        # default or literal suffix can carry a password and must still be masked.
        if _URL_PASSWORD_REFERENCE.fullmatch(text, start, last_at):
            continue
        if last_at > start and not (
            last_at - start == len(REDACTED) and text.startswith(REDACTED, start)
        ):
            # Include the colon to take priority over a token inside the password.
            yield start - 1, last_at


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
        re.compile(rf"(?i:({_AUTH_HEADER_OR_ENCODED}bearer(?:\s+|%20|\+))){_TOKEN}{{8,}}+"),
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
    # the token needs 16+ characters and a digit (not one inside a `%2F`-style
    # escape), on the same line.
    _Pattern(
        "bearer",
        re.compile(rf"(?i:(bearer(?:[ \t]+|%20|\+))){_TOKEN}{{16,}}+"),
        _keep_prefix,
        ("bearer",),
        ci=True,
        boundary=_bearer_boundary_ok,
        accept=lambda m: any(
            c.isdigit() for c in _PERCENT_ESCAPE.sub("", m.group(0)[len(m.group(1)) :])
        ),
    ),
    # A JWT: base64url `eyJ…` header, `.eyJ…` payload, `.signature`. Also right
    # after a raw `/` (a token in a URL path): its two dots keep it out of base64.
    _Pattern(
        "jwt",
        re.compile(r"eyJ[A-Za-z0-9_-]{8,}+\.eyJ[A-Za-z0-9_-]{8,}+\.[A-Za-z0-9_-]{8,}+" + _RB),
        _whole,
        ("eyJ",),
        boundary=_left_boundary_or_slash_ok,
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


MIN_CUSTOM_PREFIX_LENGTH = 3
MAX_CUSTOM_PREFIX_LENGTH = 64
MAX_CUSTOM_PREFIX_RULES = 32
MIN_CUSTOM_SECRET_LENGTH = 8
MAX_CUSTOM_SECRET_LENGTH = 256
_DISALLOWED_PREFIX_CHARS = re.compile(r"[\s\"'\\]")


@dataclass(frozen=True)
class CustomPrefixRule:
    """A project-configured literal credential prefix and minimum total token length."""

    prefix: str
    min_length: int


def validate_custom_prefix_rules(raw: object) -> tuple[CustomPrefixRule, ...]:
    """Validate project-configured literal prefix rules. Rejects unsafe or malformed entries."""
    if raw is None:
        return ()
    if not isinstance(raw, (list, tuple)):
        raise ValueError("custom_prefixes must be a list of rules")
    if len(raw) > MAX_CUSTOM_PREFIX_RULES:
        raise ValueError(f"At most {MAX_CUSTOM_PREFIX_RULES} custom prefix rules are allowed")
    rules: list[CustomPrefixRule] = []
    seen: set[str] = set()
    for item in raw:
        if isinstance(item, CustomPrefixRule):
            prefix, min_length = item.prefix, item.min_length
        elif isinstance(item, dict):
            prefix = item.get("prefix")
            min_length = item.get("min_length", item.get("minLength"))
        else:
            raise ValueError("Each custom prefix rule must be a mapping or CustomPrefixRule")
        if not isinstance(prefix, str) or not (
            MIN_CUSTOM_PREFIX_LENGTH <= len(prefix) <= MAX_CUSTOM_PREFIX_LENGTH
        ):
            raise ValueError(
                f"Prefix length must be between {MIN_CUSTOM_PREFIX_LENGTH}"
                f" and {MAX_CUSTOM_PREFIX_LENGTH}"
            )
        if not prefix.isascii() or _DISALLOWED_PREFIX_CHARS.search(prefix):
            raise ValueError("Prefix must be ASCII with no whitespace, quotes, or backslashes")
        if isinstance(min_length, bool) or not isinstance(min_length, int):
            raise ValueError("min_length must be an integer")
        if not (MIN_CUSTOM_SECRET_LENGTH <= min_length <= MAX_CUSTOM_SECRET_LENGTH):
            raise ValueError(
                f"min_length must be between {MIN_CUSTOM_SECRET_LENGTH}"
                f" and {MAX_CUSTOM_SECRET_LENGTH}"
            )
        if prefix in seen:
            continue
        seen.add(prefix)
        rules.append(CustomPrefixRule(prefix=prefix, min_length=min_length))
    return tuple(rules)


def _compile_custom_patterns(rules: tuple[CustomPrefixRule, ...]) -> tuple[_Pattern, ...]:
    """Compile validated literal prefix rules into linear-time ``_Pattern`` entries."""
    patterns: list[_Pattern] = []
    for rule in rules:
        body_min = max(rule.min_length - len(rule.prefix), 1)
        # Possessive quantifier prevents backtracking; literal prefix is found via str.find.
        regex = re.compile(rf"({re.escape(rule.prefix)})[A-Za-z0-9._~+=-]{{{body_min},}}+{_RB}")
        # Prefixes containing `-` or `_` cannot appear inside a standard base64 run
        # (and base64url has no `/`), so allow a raw `/` URL path boundary for them.
        boundary = (
            _left_boundary_or_slash_ok
            if ("-" in rule.prefix or "_" in rule.prefix)
            else _left_boundary_ok
        )
        patterns.append(
            _Pattern(
                name=f"custom_prefix:{rule.prefix}",
                starts=(rule.prefix,),
                regex=regex,
                replace=_keep_prefix,
                ci=False,
                boundary=boundary,
                skip_base64=True,
            )
        )
    return tuple(patterns)


def redact_text(
    text: str,
    *,
    custom_prefixes: tuple[CustomPrefixRule, ...] = (),
) -> tuple[str, dict[str, int]]:
    """Redact known credential formats and optional project literal prefixes in ``text``.

    Args:
        text (str): Any text; usually a JSON document or a JSON string.
        custom_prefixes (tuple[CustomPrefixRule, ...]): Validated project literal
            prefix rules to apply alongside built-in formats.

    Returns:
        tuple[str, dict[str, int]]: The redacted text (``text`` itself when nothing
        matched) and how many secrets each pattern replaced, by pattern name.
    """
    lower: str | None = None
    protected: tuple[list[int], list[int]] | None = None
    # (start, end, priority, replacement, name) for every accepted match.
    found: list[tuple[int, int, int, str, str]] = [
        (start, end, -1, ":" + REDACTED, "url_password") for start, end in _url_password_spans(text)
    ]
    patterns = (
        _PATTERNS + _compile_custom_patterns(custom_prefixes) if custom_prefixes else _PATTERNS
    )
    for priority, pattern in enumerate(patterns):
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
                    protected = _base64_regions(text)
                if _inside(*protected, start):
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


def _withhold(field: str, value: str) -> str:
    """The fail-closed value of a field whose redaction raised.

    Rebuild metadata from the structural values needed for the live tree and
    capture badges. Free text cannot be copied once its scan has failed.
    """
    if field != "metadata":
        return REDACTED
    kept: dict[str, object] = {METADATA_WITHHELD_KEY: REDACTED}
    try:
        parsed = json.loads(value)
    except (ValueError, RecursionError):
        parsed = None
    if isinstance(parsed, dict):
        kept.update(
            {k: parsed[k] for k in CAPTURE_MARKER_ATTRIBUTES if isinstance(parsed.get(k), bool)}
        )
        ids = parsed.get(SPAN_IDS_PATH)
        if (
            isinstance(ids, list)
            and len(ids) <= _MAX_FALLBACK_ANCESTORS
            and all(isinstance(i, str) and re.fullmatch(r"[0-9a-fA-F]{16}", i) for i in ids)
        ):
            kept[SPAN_IDS_PATH] = ids
            # The SDK includes the current span in the names and only ancestors in the IDs.
            names = parsed.get(SPAN_PATH)
            if isinstance(names, list) and len(names) == len(ids) + 1:
                kept[SPAN_PATH] = [REDACTED] * len(names)
            starts = parsed.get(SPAN_STARTS_PATH)
            if (
                isinstance(starts, list)
                and len(starts) == len(ids)
                and all(isinstance(t, str) and re.fullmatch(r"[0-9]{1,20}", t) for t in starts)
            ):
                kept[SPAN_STARTS_PATH] = starts
    return json.dumps(kept)


def redact_records(
    records: list[dict],
    fields: tuple[str, ...],
    *,
    project_id: str,
    kind: str,
    custom_prefixes: tuple[CustomPrefixRule, ...] = (),
) -> None:
    """Redact ``fields`` of every record in place.

    Only ``str`` values are touched. Identical strings are redacted once per call
    (a trace's input is usually its root span's input). One log line per call
    counts the redactions by pattern name (repeated strings count each time). Fails
    closed per field: if redaction raises, the field is withheld (see ``_withhold``)
    and one log line per call names the project, record kind and fields. Neither
    line ever holds a value.

    Args:
        records (list[dict]): Rows about to be stored.
        fields (tuple[str, ...]): Field names to redact where present.
        project_id (str): For the log lines.
        kind (str): Record kind for the log lines, e.g. ``"spans"``.
        custom_prefixes (tuple[CustomPrefixRule, ...]): Optional validated project
            literal prefix rules to apply alongside built-in formats.
    """
    validated_custom = validate_custom_prefix_rules(custom_prefixes) if custom_prefixes else ()
    memo: dict[str, tuple[str, dict[str, int]]] = {}
    counts: Counter[str] = Counter()
    failed: dict[str, str] = {}  # field -> exception type name
    for record in records:
        for field in fields:
            value = record.get(field)
            if not isinstance(value, str) or not value:
                continue
            hit = memo.get(value)
            if hit is None:
                try:
                    hit = (
                        redact_text(value, custom_prefixes=validated_custom)
                        if validated_custom
                        else redact_text(value)
                    )
                except Exception as exc:
                    record[field] = _withhold(field, value)
                    failed.setdefault(field, type(exc).__name__)
                    continue
                memo[value] = hit
            redacted, found = hit
            if redacted is not value:
                record[field] = redacted
            counts.update(found)
    if counts:
        logger.info(
            "Redacted credentials: project_id=%s kind=%s counts=%s",
            project_id,
            kind,
            dict(sorted(counts.items())),
        )
    if failed:
        # The exception's message is not logged: it could quote the value.
        logger.error(
            "Secret redaction failed; fields withheld: project_id=%s kind=%s fields=%s errors=%s",
            project_id,
            kind,
            sorted(failed),
            sorted(set(failed.values())),
        )
