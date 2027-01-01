"""Deploy-artifact guard: the repair evidence sweep's switch reaches the detector service.

The detector service runs the daily repair evidence sweep unless
``REPAIR_EVIDENCE_SCHEDULER_ENABLED`` is set to a false value
(``frontend/worker/src/repair-evidence/repair-evidence.ts``). The prod compose file
passes a container only the variables it lists, so the switch is listed there with
the worker's own default, on, and documented in ``.env.example``.
"""

import os

_ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
_VAR = "REPAIR_EVIDENCE_SCHEDULER_ENABLED"


def test_prod_detector_receives_the_sweep_switch_defaulting_on(compose_environment):
    assert compose_environment("detector").get(_VAR) == f"${{{_VAR}:-true}}"


def test_env_example_documents_the_sweep_switch_as_on():
    with open(os.path.join(_ROOT, ".env.example")) as f:
        lines = f.read().splitlines()
    assert f"# {_VAR}=true" in lines


def test_the_worker_reads_the_same_variable():
    # Its default (on unless set false) is covered by the worker's own tests.
    path = os.path.join(_ROOT, "frontend/worker/src/repair-evidence/repair-evidence.ts")
    with open(path) as f:
        assert f"process.env.{_VAR}" in f.read()
