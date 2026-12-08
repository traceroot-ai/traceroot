import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from replay import CASES, replay


class ReplayTests(unittest.TestCase):
    def test_verdicts_and_scores(self):
        rows, _ = replay()
        self.assertEqual(
            [r["observed"] for r in rows[::2]],
            ["healthy", "healthy", "healthy", "weak", "healthy"],
        )
        self.assertEqual(
            [r["observed"] for r in rows[1::2]], [c.expected for c in CASES]
        )
        self.assertEqual(sum(r["passed"] for r in rows[::2]), 3)
        self.assertEqual(sum(r["passed"] for r in rows[1::2]), 5)

    def test_trace_contains_the_decision(self):
        _, roots = replay()
        self.assertEqual(len(roots), 10)
        for root in roots:
            self.assertEqual(root["name"], "ground_station_agent")
            self.assertEqual(
                [span["name"] for span in root["children"]],
                ["read_latest_packet", "classify_link", "format_response"],
            )
            self.assertTrue(all(not span["children"] for span in root["children"]))
        baseline, fixed = roots[:2]
        self.assertEqual(baseline["children"][0]["output"]["age_s"], 97)
        self.assertEqual(baseline["children"][1]["output"]["reason"], "snr_only")
        self.assertEqual(fixed["children"][1]["output"]["reason"], "stale_packet")
        self.assertIsNone(roots[4]["children"][0]["output"]["age_s"])
        self.assertEqual(
            roots[5]["children"][1]["output"]["reason"], "missing_timestamp"
        )

    def test_cli_runs_offline_even_with_a_key_in_environment(self):
        script = Path(__file__).with_name("replay.py")
        env = {**os.environ, "TRACEROOT_API_KEY": "not-a-real-key"}
        with tempfile.TemporaryDirectory() as dirname:
            out = Path(dirname) / "traces.json"
            proc = subprocess.run(
                [sys.executable, "-S", str(script), "--trace-json", str(out)],
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )
            self.assertIn("Baseline: 3/5", proc.stdout)
            self.assertIn("Fixed: 5/5", proc.stdout)
            self.assertEqual(len(json.loads(out.read_text())), 10)

    def test_cli_export_requires_key(self):
        script = Path(__file__).with_name("replay.py")
        env = {**os.environ, "TRACEROOT_API_KEY": ""}
        proc = subprocess.run(
            [sys.executable, str(script), "--export"],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 2)
        self.assertIn("requires TRACEROOT_API_KEY", proc.stderr)


if __name__ == "__main__":
    unittest.main()
