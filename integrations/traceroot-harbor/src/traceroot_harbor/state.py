"""Resume hint stored outside the job directory. Truth is the deterministic ids plus readback."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any


def default_state_dir() -> Path:
    base = os.environ.get("XDG_STATE_HOME") or str(Path.home() / ".local" / "state")
    return Path(base) / "traceroot-harbor"


class State:
    def __init__(self, root: Path, host: str, fingerprint: str, job_id: str) -> None:
        safe = "".join(c if c.isalnum() else "_" for c in host)[:60]
        self.path = root / f"{safe}-{fingerprint}" / f"{job_id}.json"
        self.data: dict[str, Any] = {"partitions": {}}
        if self.path.is_file():
            try:
                self.data = json.loads(self.path.read_text())
            except (OSError, ValueError):
                self.data = {"partitions": {}}

    def partition(self, key: str) -> dict[str, Any]:
        part: dict[str, Any] = self.data["partitions"].setdefault(key, {"trials": {}})
        return part

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.data, sort_keys=True, indent=2))
        os.replace(tmp, self.path)
