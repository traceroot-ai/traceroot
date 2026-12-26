"""Deploy-artifact guard: the detector worker must receive FIRST_LOOK_SCHEDULER_ENABLED.

First look runs wherever Loops do unless this switch turns it off, and only the
detector worker reads it. docker-compose.prod.yml passes a container only the
variables it lists, so without the entry a ``false`` set in ``.env`` would never
arrive and First look would keep running with no sign of why.
"""


def test_detector_receives_the_first_look_switch_on_by_default(compose_environment):
    env = compose_environment("detector")
    assert env["FIRST_LOOK_SCHEDULER_ENABLED"] == "${FIRST_LOOK_SCHEDULER_ENABLED:-true}"
