"""Unit tests for scripts/replay_quarantined_batches.py."""

from unittest.mock import MagicMock, call, create_autospec

import pytest

from rest.services.s3 import S3Service
from scripts.replay_quarantined_batches import main, replay
from worker.ingest_tasks import process_s3_traces

KEY_PB = "events/failed/proj-1/2026/10/29/12/a.pb.gz"
KEY_JSON = "events/failed/proj-1/2026/10/29/12/b.json"


def _fake_s3(keys):
    s3 = create_autospec(S3Service, instance=True)
    s3.iter_keys.return_value = iter(keys)
    return s3


def test_dry_run_lists_valid_keys_and_enqueues_nothing():
    s3 = _fake_s3(["events/failed/proj-1/notes.txt", KEY_PB, KEY_JSON])
    enqueue = MagicMock()

    keys = list(replay(s3, enqueue))

    s3.iter_keys.assert_called_once_with("events/failed/")
    enqueue.assert_not_called()
    assert keys == [KEY_PB, KEY_JSON]


def test_apply_enqueues_quarantined_keys_directly():
    s3 = _fake_s3([KEY_PB, KEY_JSON])
    enqueue = MagicMock()

    keys = list(replay(s3, enqueue, project_id="proj-1", apply=True))

    s3.iter_keys.assert_called_once_with("events/failed/proj-1/")
    assert keys == [KEY_PB, KEY_JSON]
    assert enqueue.mock_calls == [
        call(s3_key=KEY_PB, project_id="proj-1"),
        call(s3_key=KEY_JSON, project_id="proj-1"),
    ]


def test_limit_stops_without_pulling_past_the_match():
    def guarded_keys():
        yield "events/failed/proj-1/notes.txt"
        yield KEY_PB
        raise AssertionError("pulled past limit")

    s3 = create_autospec(S3Service, instance=True)
    s3.iter_keys.return_value = guarded_keys()
    enqueue = MagicMock()

    keys = list(replay(s3, enqueue, limit=1, apply=True))

    assert keys == [KEY_PB]
    enqueue.assert_called_once_with(s3_key=KEY_PB, project_id="proj-1")


def test_main_prints_enqueued_keys_before_mid_run_error(monkeypatch, capsys):
    s3 = _fake_s3([KEY_PB, KEY_JSON])
    enqueue = MagicMock(side_effect=[None, RuntimeError("redis down")])
    monkeypatch.setattr("scripts.replay_quarantined_batches.get_s3_service", lambda: s3)
    monkeypatch.setattr("scripts.replay_quarantined_batches.process_s3_traces.delay", enqueue)

    with pytest.raises(RuntimeError, match="redis down"):
        main(["--apply"])

    captured = capsys.readouterr()
    assert captured.out.strip() == KEY_PB
    assert "1 quarantined batch(es) enqueued" in captured.err


def test_main_wires_s3_and_task_delay(monkeypatch, capsys):
    s3 = object()
    replay_mock = MagicMock(return_value=iter([KEY_PB]))
    monkeypatch.setattr("scripts.replay_quarantined_batches.get_s3_service", lambda: s3)
    monkeypatch.setattr("scripts.replay_quarantined_batches.replay", replay_mock)

    main(["--project-id", "proj-1", "--limit", "5", "--apply"])

    replay_mock.assert_called_once_with(s3, process_s3_traces.delay, "proj-1", 5, apply=True)
    captured = capsys.readouterr()
    assert captured.out.strip() == KEY_PB
    assert "1 quarantined batch(es) enqueued" in captured.err


@pytest.mark.parametrize("argv", [["--project-id", ""], ["--project-id", "a/b"], ["--limit", "0"]])
def test_invalid_cli_arguments_fail_before_creating_services(monkeypatch, argv):
    get_s3 = MagicMock()
    monkeypatch.setattr("scripts.replay_quarantined_batches.get_s3_service", get_s3)

    with pytest.raises(SystemExit) as exc:
        main(argv)

    assert exc.value.code == 2
    get_s3.assert_not_called()
