"""How billing counts detector runs, shared by the usage read and the trace deletion job.

A detector run counts toward usage when its latest version completed OR recorded
inference usage (``used_inference``). A ``failed`` status alone does not prove the
model was never called. The worker's sandbox eval can burn up to two billed calls
and still fail: the model never calls ``submit_result``, or a provider bills a 200
whose answers are rejected. The worker stamps ``used_inference`` from the token
counts the provider reported, so those runs still consume quota and stay in the
paid overage denominator. Only failures before any
model call (missing provider key, unknown model, span download failure) are written
without inference usage, and they are excluded.

``used_inference`` is a real column (migration 016). Rows written before it exist
read as false, so a legacy failed run is not counted, while a legacy completed run
still counts by its status.

Runs are collapsed before they are filtered. ``detector_runs`` is a
``ReplacingMergeTree`` keyed on ``(project_id, detector_id, run_id)`` with
``timestamp`` as the version column, and a retry reuses its run's ``run_id``. A
stale ``completed`` row can therefore sit next to a newer ``failed`` one until
background merges run, and filtering raw rows would count the stale one. The
inner query resolves each run to its latest version. A same-millisecond tie
resolves the status to ``failed``, so an ambiguous run never consumes quota by its
status, and ``used_inference`` is collapsed over ``(timestamp, used_inference,
status)``, so the same tie resolves it to true whenever any tied row recorded a
billed call. A later merge keeps one tied row, as ``ReplacingMergeTree`` does for
any version tie. The outer query windows on the collapsed timestamp and counts each
qualifying run once.

Loop findings are stored as runs of a hidden detector with source ``loop``.
Only detector rows are counted here; loops are metered by their own loop runs.
"""

from rest.services.detector_reader import DETECTOR_ROWS

# A run counts when its latest version completed or recorded inference usage.
QUALIFYING_RUN = "(latest_status = 'completed' OR latest_used_inference)"


def detector_run_versions(where: str) -> str:
    """The detectors' runs matching ``where``, each collapsed to its latest version.

    Args:
        where: A ClickHouse condition on ``detector_runs``, with server-side bindings.

    Returns:
        str: A ``SELECT`` with one row per run and the columns ``latest_status``,
        ``latest_used_inference`` and ``ts`` (the run's latest timestamp).
    """
    return (
        "SELECT argMax(status, (timestamp, status)) AS latest_status, "
        "argMax(used_inference, (timestamp, used_inference, status)) AS latest_used_inference, "
        "max(timestamp) AS ts "
        f"FROM detector_runs WHERE {where} AND {DETECTOR_ROWS} "
        "GROUP BY project_id, detector_id, run_id"
    )
