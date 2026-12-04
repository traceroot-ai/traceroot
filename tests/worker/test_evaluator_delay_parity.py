"""Parity guard between the Python and TypeScript EVALUATOR_DELAY constants.

The detector quiescence delay is mirrored by hand in two languages: Python
(``worker.detector_tasks``) enqueues the delayed detector job, and TypeScript
(``frontend/worker/src/queues/detector-run-queue.ts``) decides when a trace has
been quiet long enough to evaluate. Comments in both files say the values must
match, but nothing enforced it: if the constants drift, detector timing becomes
inconsistent in a way no single-language test can see.

The Python value is imported (it is the enqueue side's actual value, not a
restatement). The TypeScript value is parsed out of its source, and the parse
asserts what it found: a regex that silently matches nothing would make the
comparison vacuous, which reads as coverage while protecting nothing.
"""

import re
from pathlib import Path

import pytest

from worker.detector_tasks import EVALUATOR_DELAY

_REPO_ROOT = Path(__file__).resolve().parents[2]

DETECTOR_RUN_QUEUE_TS = (
    _REPO_ROOT / "frontend" / "worker" / "src" / "queues" / "detector-run-queue.ts"
)

requires_frontend = pytest.mark.skipif(
    not DETECTOR_RUN_QUEUE_TS.exists(),
    reason="frontend sources not present in this checkout",
)

_TS_CONSTANT_RE = re.compile(r"export const EVALUATOR_DELAY\s*=\s*([0-9_]+)")


def _parse_ts_evaluator_delay() -> int:
    """The TypeScript EVALUATOR_DELAY, in milliseconds.

    Raises ValueError when the declaration is gone, which is the loud failure a
    renamed or moved constant deserves.
    """
    match = _TS_CONSTANT_RE.search(DETECTOR_RUN_QUEUE_TS.read_text())
    if match is None:
        raise ValueError(f"EVALUATOR_DELAY not found in {DETECTOR_RUN_QUEUE_TS}")
    return int(match.group(1).replace("_", ""))


@requires_frontend
def test_evaluator_delay_matches_typescript():
    assert _parse_ts_evaluator_delay() == EVALUATOR_DELAY
