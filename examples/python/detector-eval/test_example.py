"""Acceptance tests with independent fixture expectations and no network/model calls."""

import copy
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from grading import classify, summarize
from main import FIXTURES, read_json
from replay_client import ReplayClient, member_session, normalize_host


class GradingTests(unittest.TestCase):
    def setUp(self):
        self.dataset = read_json(FIXTURES / "reviewed-dataset.json")
        self.replay = read_json(FIXTURES / "retained-replay.json")

    def test_default_fixture_is_offline_even_with_a_reporting_key_in_the_environment(self):
        from main import main

        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.dict(
                "os.environ",
                {
                    "TRACEROOT_API_KEY": "tr-synthetic-never-send",
                    "TRACEROOT_HOST_URL": "http://127.0.0.1:9",
                },
            ),
            patch(
                "socket.socket.connect",
                side_effect=AssertionError("Offline fixture attempted network"),
            ) as connect,
        ):
            main(["--out-dir", tmp])
            connect.assert_not_called()
            result = json.loads((Path(tmp) / "eval-run.json").read_text())
            self.assertIsNone(result["run_id"])
            self.assertEqual(result["counts"]["case_count"], 7)

    def test_reviewed_confusion_matrix_and_coverage(self):
        self.assertEqual(
            summarize(self.dataset, self.replay), read_json(FIXTURES / "expected-summary.json")
        )

    def test_errors_missing_labels_and_nonboolean_decisions_never_become_negatives(self):
        clean = self.replay["cases"][3]
        self.assertEqual(classify(clean, False), "tn")
        for label in (None, 0, "false"):
            with self.assertRaises(ValueError):
                classify(clean, label)
        malformed = copy.deepcopy(clean)
        malformed["decision"]["identified"] = "false"
        with self.assertRaises(ValueError):
            classify(malformed, False)
        for case in self.replay["cases"][4:6]:
            with self.assertRaises(ValueError):
                classify(case, False)

    def test_no_judged_denominator_returns_null(self):
        replay = {**self.replay, "cases": [self.replay["cases"][4]]}
        dataset = {**self.dataset, "cases": [self.dataset["cases"][4]]}
        result = summarize(dataset, replay)
        self.assertIsNone(result["precision"])
        self.assertIsNone(result["recall"])
        self.assertIsNone(result["agreement"])
        self.assertEqual(result["coverage"], 0)

    def test_duplicate_missing_and_unrelated_cases_are_rejected(self):
        duplicate = copy.deepcopy(self.replay)
        duplicate["cases"].append(duplicate["cases"][0])
        with self.assertRaises(ValueError):
            summarize(self.dataset, duplicate)
        missing = {**self.replay, "cases": self.replay["cases"][:-1]}
        with self.assertRaises(ValueError):
            summarize(self.dataset, missing)
        wrong_label = copy.deepcopy(self.dataset)
        wrong_label["cases"][0]["expected"] = 1
        with self.assertRaises(ValueError):
            summarize(wrong_label, self.replay)


class MemberAndReplayTests(unittest.TestCase):
    def test_saved_session_is_opt_in_host_scoped_and_split_auth_host_is_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "credentials.json"
            path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "hosts": {
                            "https://api.example.test": {
                                "session_token": "selected-session",
                                "auth_host": "https://auth.example.test",
                            },
                            "https://other.example.test": {"session_token": "other-session"},
                        },
                    }
                )
            )
            env = {"TRACEROOT_CREDENTIALS_PATH": str(path)}
            with self.assertRaises(ValueError):
                member_session("https://api.example.test", None, False, env)
            self.assertEqual(
                member_session("https://api.example.test/", None, True, env),
                ("selected-session", "https://auth.example.test"),
            )
            with self.assertRaises(ValueError):
                member_session("https://unknown.example.test", None, True, env)
            with self.assertRaises(ValueError):
                member_session("https://api.example.test", "https://wrong.example.test", True, env)
            path.write_text(json.dumps({"version": 2, "hosts": {}}))
            with self.assertRaises(ValueError):
                member_session("https://api.example.test", None, True, env)

    def test_environment_session_does_not_inherit_saved_auth_host_or_accept_ingest_keys(self):
        self.assertEqual(
            member_session(
                "https://api.example.test", None, False, {"TRACEROOT_TOKEN": "env-session"}
            ),
            ("env-session", "https://api.example.test"),
        )
        with self.assertRaises(ValueError):
            member_session("https://api.example.test", None, True, {"TRACEROOT_TOKEN": "tr-ingest"})
        for host in (
            "http://remote.example.test",
            "https://user:secret@example.test",
            "https://example.test/path",
        ):
            with self.assertRaises(ValueError):
                normalize_host(host)

    def test_fresh_session_mints_and_refreshes_while_polling_without_second_submit(self):
        clock = [0.0]
        calls = []
        polls = [0]

        def request(method, url, headers, body):
            calls.append((method, url, headers, body))
            if url.endswith("/api/cli/token"):
                self.assertEqual(headers["Authorization"], "Bearer member-session")
                return {"accessToken": "temporary-access", "expiresIn": 120}
            self.assertEqual(headers["Authorization"], "Bearer temporary-access")
            if method == "POST":
                self.assertEqual(
                    set(body),
                    {"project_id", "detector_id", "dataset_version_id", "idempotency_key"},
                )
                return {"replay_id": "one-replay"}
            polls[0] += 1
            clock[0] = 61
            return {
                "replay_id": "one-replay",
                "status": "running" if polls[0] == 1 else "completed",
                "configuration_hash": "pinned",
                "dataset_version_id": "version",
                "detector_id": "detector",
                "cases": [],
                "next_cursor": None,
            }

        client = ReplayClient(
            "https://api.example.test",
            "https://auth.example.test",
            "member-session",
            request=request,
            clock=lambda: clock[0],
            sleep=lambda t: clock.__setitem__(0, clock[0] + t),
        )
        self.assertEqual(
            client.submit("project", "detector", "version", "stable-key"), "one-replay"
        )
        self.assertEqual(client.poll("one-replay", "project")["status"], "completed")
        self.assertEqual(
            sum(method == "POST" and not url.endswith("/token") for method, url, _, _ in calls), 1
        )
        self.assertEqual(sum(url.endswith("/token") for _, url, _, _ in calls), 2)

    def test_pagination_identity_change_and_revocation_do_not_resubmit(self):
        calls = []

        def request(method, url, headers, body):
            calls.append((method, url))
            if url.endswith("/token"):
                return {"accessToken": "access", "expiresIn": 600}
            return {
                "replay_id": "replay",
                "status": "completed",
                "configuration_hash": "changed" if "cursor=" in url else "original",
                "dataset_version_id": "v",
                "detector_id": "d",
                "cases": [],
                "next_cursor": None if "cursor=" in url else "next",
            }

        client = ReplayClient(
            "https://api.example.test", "https://auth.example.test", "session", request=request
        )
        with self.assertRaisesRegex(ValueError, "provenance"):
            client.poll("replay", "project")
        self.assertFalse(
            any(method == "POST" and not url.endswith("/token") for method, url in calls)
        )

        def revoked(*_):
            raise ValueError("Member access denied; run traceroot login and resume this replay")

        client = ReplayClient(
            "https://api.example.test", "https://auth.example.test", "session", request=revoked
        )
        with self.assertRaisesRegex(ValueError, "resume"):
            client.poll("replay", "project")


if __name__ == "__main__":
    unittest.main()
