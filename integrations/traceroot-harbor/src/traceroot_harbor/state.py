"""Resume hint stored outside the job directory.

Result and trace ids are deterministic and checked by readback. The server-assigned run id is
kept here; if the file is lost, ``import`` recovers it through the idempotent run registration
and ``verify`` asks for an import first.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import uuid
from pathlib import Path
from typing import Any


def default_state_dir() -> Path:
    base = os.environ.get("XDG_STATE_HOME") or str(Path.home() / ".local" / "state")
    return Path(base) / "traceroot-harbor"


def _component(text: str) -> str:
    """One safe file-name component: no separators, bounded, collision-resistant."""
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", text)[:60].strip(".") or "_"
    return f"{safe}-{hashlib.sha256(text.encode()).hexdigest()[:12]}"


def _valid_partitions(parts: Any) -> bool:
    """The loaded file must have the shape the importer indexes into; otherwise it is ignored."""
    return isinstance(parts, dict) and all(
        isinstance(p, dict)
        and isinstance(p.get("trials", {}), dict)
        and all(isinstance(t, dict) for t in p.get("trials", {}).values())
        for p in parts.values()
    )


class State:
    def __init__(self, root: Path, host: str, fingerprint: str, job_id: str) -> None:
        base = root.resolve()
        self.path = base / _component(host) / fingerprint / f"{_component(job_id)}.json"
        if not self.path.resolve().is_relative_to(base):  # defence in depth
            raise ValueError("state path escapes the state directory")
        self.data: dict[str, Any] = {"partitions": {}}
        if self.path.is_file():
            try:
                loaded = json.loads(self.path.read_text())
            except (OSError, ValueError, RecursionError):
                loaded = None
            if isinstance(loaded, dict) and _valid_partitions(loaded.get("partitions")):
                self.data = loaded

    def partition(self, key: str) -> dict[str, Any]:
        part: dict[str, Any] = self.data["partitions"].setdefault(key, {"trials": {}})
        return part

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(f".{os.getpid()}.{uuid.uuid4().hex}.tmp")
        tmp.write_text(json.dumps(self.data, sort_keys=True, indent=2))
        os.replace(tmp, self.path)
