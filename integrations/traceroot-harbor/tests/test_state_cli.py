"""State-file containment, CLI contract and verify classification (synthetic placeholders only)."""

from __future__ import annotations

import json
from unittest.mock import Mock

import pytest

from traceroot_harbor import cli
from traceroot_harbor.client import ApiError
from traceroot_harbor.jobdir import read_job
from traceroot_harbor.plan import build_plan
from traceroot_harbor.state import State
from traceroot_harbor.upload import MAX_VERSION_CHANGES, ImportLimitError, import_job
from traceroot_harbor.verify import DATA, SYNC, VerifyReport, verify_job, verify_partition

from .conftest import write_job


@pytest.mark.parametrize(
    "job_id",
    ["../outside", "../../outside", "/abs/placeholder", "a/b/c", "..", ".", "", "x\\y", "a\x00b"],
)
def test_state_path_stays_inside_the_configured_directory(tmp_path, job_id):
    root = tmp_path / "state"
    st = State(root, "http://localhost:8000", "abc123abc123", job_id)
    st.partition("p")
    st.save()
    assert st.path.resolve().is_relative_to(root.resolve())
    written = [p for p in tmp_path.rglob("*") if p.is_file()]
    assert written and all(p.resolve().is_relative_to(root.resolve()) for p in written)


def test_different_job_ids_never_share_a_state_file(tmp_path):
    a = State(tmp_path, "h", "f", "job/1").path
    b = State(tmp_path, "h", "f", "job_1").path
    assert a != b


def test_state_ignores_files_with_the_wrong_shape(tmp_path):
    st = State(tmp_path, "h", "f", "job")
    st.path.parent.mkdir(parents=True)
    for bad in ("[]", '"x"', '{"partitions": []}', "{not json"):
        st.path.write_text(bad)
        assert State(tmp_path, "h", "f", "job").data == {"partitions": {}}


def test_concurrent_saves_use_distinct_temp_files(tmp_path, monkeypatch):
    st = State(tmp_path, "h", "f", "job")
    seen = []
    orig = __import__("os").replace
    monkeypatch.setattr("os.replace", lambda a, b: (seen.append(str(a)), orig(a, b)))
    st.save()
    st.save()
    assert str(__import__("os").getpid()) in seen[0] and seen[0] != seen[1]


def test_state_ignores_partitions_with_the_wrong_shape(tmp_path):
    st = State(tmp_path, "h", "f", "job")
    st.path.parent.mkdir(parents=True)
    for bad in ('{"partitions": {"k": 1}}', '{"partitions": {"k": {"trials": []}}}',
                '{"partitions": {"k": {"trials": {"u": 3}}}}'):  # fmt: skip
        st.path.write_text(bad)
        assert State(tmp_path, "h", "f", "job").data == {"partitions": {}}


# ---------------------------------------------------------------- CLI contract
def test_malformed_arguments_exit_with_the_usage_code(capsys):
    with pytest.raises(SystemExit) as exc:
        cli.main(["import"])
    assert exc.value.code == cli.USAGE
    with pytest.raises(SystemExit) as exc:
        cli.main(["verify", "x", "--wait", "nan"])
    assert exc.value.code == cli.USAGE
    with pytest.raises(SystemExit) as exc:
        cli.main(["import", "x", "--wait", "-1"])
    assert exc.value.code == cli.USAGE


def test_help_still_exits_zero(capsys):
    with pytest.raises(SystemExit) as exc:
        cli.main(["--help"])
    assert exc.value.code == 0


class FakeApi:
    """In-memory stand-in for the public API (a unit-level fake, not the e2e result)."""

    host = "http://localhost:8000"
    fingerprint = "f" * 12

    def __init__(self, *, fail_status: int | None = None, visible: bool = True):
        self.fail_status, self.visible = fail_status, visible
        self.posted = 0
        self.runs: dict[str, dict] = {}
        self.results: dict[str, dict] = {}

    def close(self): ...
    def _maybe_fail(self):
        if self.fail_status:
            raise ApiError(self.fail_status, "denied")

    def upsert_dataset(self, *a, **k):
        self._maybe_fail()

    def get_dataset(self, *_):
        return {"current_dataset_version_id": None}

    def get_version_cases(self, *_):
        return []

    def publish_version(self, *a, **k):
        return {"dataset_version_id": "v1"}

    def register_run(self, body):
        self.runs["r1"] = body
        return {"evaluation_run_id": "r1"}

    def upsert_result(self, run_id, body):
        self.results[body["test_case_id"]] = body
        return {"evaluation_result_id": "res-" + body["test_case_id"]}

    def post_traces(self, payload):
        self.posted += 1

    def get_trace(self, tid):
        return {"spans": [{"span_id": str(i)} for i in range(1)]} if self.visible else None

    def complete_run(self, run_id, body):
        return {"status": body["status"]}

    def read_run(self, run_id):
        n = len(self.results)
        return {
            "status": "completed",
            "result_count": n,
            "errored_count": 0,
            "scored_count": n,
            "scores": [{"name": "reward", "value": 1.0, "observed_count": n}],
            "metrics": [],
        }


def _job(tmp_path):
    return write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}}])


def _run_cli(monkeypatch, tmp_path, api, *args):
    monkeypatch.setattr(cli, "_client", lambda: api)
    return cli.main([*args, "--state-dir", str(tmp_path / "st")])


def test_auth_failure_is_a_usage_error_not_a_retryable_sync_failure(monkeypatch, tmp_path, capsys):
    job = _job(tmp_path)
    assert (
        _run_cli(monkeypatch, tmp_path, FakeApi(fail_status=401), "import", str(job)) == cli.USAGE
    )
    assert (
        _run_cli(monkeypatch, tmp_path, FakeApi(fail_status=500), "import", str(job))
        == cli.SYNC_INCOMPLETE
    )


def test_import_json_is_one_document_with_the_verification_inside(monkeypatch, tmp_path, capsys):
    job = _job(tmp_path)
    rc = _run_cli(monkeypatch, tmp_path, FakeApi(), "import", str(job), "--json", "--wait", "0")
    doc = json.loads(capsys.readouterr().out)  # raises if two documents were printed
    assert rc == 0 and doc["sync"]["complete"] is True and doc["verify"]["exit_code"] == 0


def test_no_traces_import_still_verifies_results(monkeypatch, tmp_path, capsys):
    api = FakeApi()
    job = _job(tmp_path)
    api.read_run = lambda run_id: {  # a run that lost its result
        **FakeApi().read_run(run_id), "result_count": 0, "scores": [],
    }  # fmt: skip
    rc = _run_cli(monkeypatch, tmp_path, api, "import", str(job), "--no-traces", "--wait", "0")
    assert rc != 0 and api.posted == 0


def test_oversized_second_partition_fails_before_any_api_write(tmp_path):
    job = read_job(write_job(tmp_path, [{"task": "a", "agent": "a"}, {"task": "b", "agent": "b"}]))
    plan = build_plan(job)
    first, second = plan.partitions
    assert len(first.cases) == 1
    second.cases = {f"c{i}": {"input": "x", "metadata": {}} for i in range(MAX_VERSION_CHANGES + 1)}
    api = Mock(wraps=FakeApi())
    state = State(tmp_path / "state", FakeApi.host, FakeApi.fingerprint, job.id)

    with pytest.raises(
        ImportLimitError, match="has 1001 cases, exceeding the public limit of 1000"
    ):
        import_job(job, plan, api, state)

    assert api.mock_calls == []


# ---------------------------------------------------------------- import never duplicates traces
def _import(tmp_path, api, **kw):
    from traceroot_harbor.state import State as S

    job = read_job(_job(tmp_path))
    plan = build_plan(job)
    state = S(tmp_path / "st", api.host, api.fingerprint, job.id)
    return (
        import_job(job, plan, api, state, wait_seconds=kw.pop("wait", 0.0), **kw),
        job,
        plan,
        state,
    )  # type: ignore[arg-type]


def test_readable_trace_is_not_posted_again(tmp_path):
    api = FakeApi(visible=True)
    _import(tmp_path, api)
    assert api.posted == 0


def test_missing_trace_is_posted_once_and_marked(tmp_path):
    api = FakeApi(visible=False)
    _, _, _, state = _import(tmp_path, api)
    assert api.posted == 1
    assert all(
        t.get("trace_posted")
        for t in next(iter(state.data["partitions"].values()))["trials"].values()
    )


def test_trace_accepted_earlier_but_pending_is_awaited_not_reposted(tmp_path, monkeypatch):
    from traceroot_harbor.state import State as S

    api = FakeApi(visible=False)
    job = read_job(_job(tmp_path))
    plan = build_plan(job)
    state = S(tmp_path / "st", api.host, api.fingerprint, job.id)
    import_job(job, plan, api, state, stop_after="results")  # type: ignore[arg-type]
    state.partition(plan.partitions[0].key)["trials"][job.trials[0].uuid]["trace_posted"] = True
    calls = {"n": 0}
    visible = FakeApi(visible=True).get_trace

    def appearing(tid):  # becomes readable on the third look
        calls["n"] += 1
        return visible(tid) if calls["n"] >= 3 else None

    api.get_trace = appearing  # type: ignore[method-assign]
    monkeypatch.setattr("time.sleep", lambda _s: None)
    import_job(job, plan, api, state, wait_seconds=30.0)  # type: ignore[arg-type]
    assert api.posted == 0


def _failing_post(status):
    api = FakeApi(visible=False)

    def post(_payload):
        raise ApiError(status, "x")

    api.post_traces = post  # type: ignore[method-assign]
    return api


def _saved_state(tmp_path, api):
    from traceroot_harbor.state import State as S

    job = read_job(tmp_path / next(p.name for p in tmp_path.iterdir() if p.name != "st"))
    return S(tmp_path / "st", api.host, api.fingerprint, job.id)


def _posted_flags(state):
    return [
        t.get("trace_posted")
        for t in next(iter(state.data["partitions"].values()))["trials"].values()
    ]


def test_lost_reply_keeps_the_trace_marked_so_the_next_run_waits(tmp_path):
    api = _failing_post(0)  # transport error: the server may have accepted the trace
    with pytest.raises(ApiError):
        _import(tmp_path, api)
    assert _posted_flags(_saved_state(tmp_path, api)) == [True]


def test_refused_trace_is_not_marked_as_posted(tmp_path):
    api = _failing_post(400)
    with pytest.raises(ApiError):
        _import(tmp_path, api)
    assert _posted_flags(_saved_state(tmp_path, api)) == [None]


# ---------------------------------------------------------------- verify classification
class _Run(FakeApi):
    def __init__(self, **over):
        super().__init__()
        self.over = over

    def read_run(self, run_id):
        base = {
            "status": "completed", "result_count": 1, "errored_count": 0, "scored_count": 1,
            "scores": [{"name": "reward", "value": 1.0, "observed_count": 1}], "metrics": [],
        }  # fmt: skip
        return {**base, **self.over}


def _verify(tmp_path, api, built=None, **job_kw):
    job = read_job(
        write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}, "cost": 0.0}], **job_kw)
    )
    job.trials[0].cost_usd = None
    plan = build_plan(job)
    plan.partitions[0].expected["cost_total"] = None
    rep = VerifyReport()
    verify_partition(api, plan.partitions[0], "r1", rep, built or {}, 0.0, sleep=lambda _s: None)  # type: ignore[arg-type]
    return rep


def test_verify_reports_wrong_scored_data_as_a_data_mismatch(tmp_path):
    assert _verify(tmp_path, _Run()).exit_code == 0
    assert _verify(tmp_path / "c", _Run(errored_count=1)).exit_code == 2
    assert (
        _verify(
            tmp_path / "b", _Run(scores=[{"name": "reward", "value": 0.5, "observed_count": 1}])
        ).exit_code
        == 2
    )


def test_verify_treats_a_running_run_or_missing_results_as_sync_incomplete(tmp_path):
    assert _verify(tmp_path, _Run(status="running")).exit_code == 1
    rep = _verify(tmp_path / "b", _Run(result_count=0, scores=[], errored_count=0))
    assert rep.exit_code == 1 and all(c.kind == SYNC for c in rep.checks if not c.ok)


def test_verify_treats_more_results_than_planned_as_a_data_mismatch(tmp_path):
    rep = _verify(tmp_path, _Run(result_count=5))
    assert rep.exit_code == 2


def test_verify_flags_job_cost_below_the_trial_costs(tmp_path):
    job = read_job(
        write_job(tmp_path, [{"task": "a", "rewards": {"reward": 1}, "cost": 0.5}], job_cost=0.2)
    )
    rep = verify_job(
        job, build_plan(job), _Run(), State(tmp_path / "s", "h", "f", "j"), wait_seconds=0.0
    )
    failed = [c for c in rep.checks if not c.ok]
    assert any("job cost" in c.name and c.kind == DATA for c in failed)
