"""Deterministic identifiers. Every id is a pure function of Harbor-recorded content."""

from __future__ import annotations

import hashlib
import json
from typing import Any


def canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(*parts: Any) -> str:
    """sha256 hex over the canonical JSON of ``parts``."""
    return hashlib.sha256(canonical(list(parts)).encode("utf-8")).hexdigest()


def trace_id_hex(trial_uuid: str) -> str:
    """16-byte OTLP trace id for a trial; matches the converter's seed rule."""
    return hashlib.sha256(trial_uuid.encode()).digest()[:16].hex()


def short(trial_uuid: str, n: int = 8) -> str:
    return digest("trial", trial_uuid)[:n]
