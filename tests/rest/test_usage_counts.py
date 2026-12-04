from rest.services.detector_reader import DETECTOR_ROWS
from rest.services.usage_counts import QUALIFYING_RUN, detector_run_versions


def test_the_collapse_keeps_detectors_rows_and_groups_by_run():
    sql = detector_run_versions("project_id = {p:String}")
    assert "argMax(status, (timestamp, status)) AS latest_status" in sql
    assert (
        "argMax(used_inference, (timestamp, status, used_inference)) AS latest_used_inference"
        in sql
    )
    assert "max(timestamp) AS ts" in sql
    assert f"WHERE project_id = {{p:String}} AND {DETECTOR_ROWS}" in sql
    assert "GROUP BY project_id, detector_id, run_id" in sql


def test_a_run_qualifies_when_completed_or_when_inference_was_used():
    assert QUALIFYING_RUN == "(latest_status = 'completed' OR latest_used_inference)"
