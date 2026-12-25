"""Replay the PocketQube Telemetry Lab's five synthetic cases twice."""

import argparse
import json
import os
from dataclasses import asdict, dataclass
from functools import wraps
from pathlib import Path

MAX_AGE_S = 60
MIN_HEALTHY_SNR_DB = 10  # Illustrative only, not a flight-system threshold.


@dataclass(frozen=True)
class Case:
    key: str
    age_s: int | None
    snr_db: int
    expected: str


CASES = (
    Case("stale", 97, 17, "unknown"),
    Case("fresh", 24, 17, "healthy"),
    Case("missing", None, 17, "unknown"),
    Case("weak", 12, 4, "weak"),
    Case("boundary", 60, 17, "healthy"),
)


class ReplayTrace:
    """Capture a local trace tree and, when enabled, wrap each call with the SDK."""

    def __init__(self, observe=None):
        self.observe = observe
        self.roots = []
        self.active = []

    def operation(self, name, kind):
        def decorate(fn):
            traced = self.observe(name=name, type=kind)(fn) if self.observe else fn

            @wraps(fn)
            def record(*args):
                span = {"name": name, "input": args, "children": []}
                siblings = self.active[-1]["children"] if self.active else self.roots
                siblings.append(span)
                self.active.append(span)
                try:
                    result = traced(*args)
                    span["output"] = result
                    return result
                finally:
                    self.active.pop()

            return record

        return decorate


def replay(observe=None):
    trace = ReplayTrace(observe)

    @trace.operation("read_latest_packet", "tool")
    def read_latest_packet(case):
        return {"age_s": case["age_s"], "snr_db": case["snr_db"]}

    @trace.operation("classify_link", "span")
    def classify_link(packet, mode):
        if mode == "fixed":
            age = packet["age_s"]
            if age is None:
                return {"verdict": "unknown", "reason": "missing_timestamp"}
            if age > MAX_AGE_S:
                return {"verdict": "unknown", "reason": "stale_packet"}
        verdict = "healthy" if packet["snr_db"] >= MIN_HEALTHY_SNR_DB else "weak"
        reason = "freshness_checked_then_snr" if mode == "fixed" else "snr_only"
        return {"verdict": verdict, "reason": reason}

    @trace.operation("format_response", "span")
    def format_response(verdict):
        return f"Link status: {verdict}."

    @trace.operation("ground_station_agent", "agent")
    def ground_station_agent(case, mode):
        packet = read_latest_packet(case)
        decision = classify_link(packet, mode)
        response = format_response(decision["verdict"])
        return {
            "case": case["key"],
            "mode": mode,
            "expected": case["expected"],
            "observed": decision["verdict"],
            "passed": decision["verdict"] == case["expected"],
            "response": response,
        }

    rows = [
        ground_station_agent(asdict(case), mode)
        for case in CASES
        for mode in ("baseline", "fixed")
    ]
    return rows, trace.roots


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--trace-json", type=Path, help="Write local replay trace trees."
    )
    parser.add_argument(
        "--export", action="store_true", help="Send synthetic spans to TraceRoot."
    )
    args = parser.parse_args()
    sdk = None
    if args.export:
        api_key = os.getenv("TRACEROOT_API_KEY")
        if not api_key:
            parser.error(
                "--export requires TRACEROOT_API_KEY for your TraceRoot project"
            )
        try:
            import traceroot as sdk
        except ImportError:
            parser.error("--export requires: python -m pip install -r requirements.txt")
        sdk.initialize(api_key=api_key, integrations=[])
    try:
        results, traces = replay(observe=sdk.observe if sdk else None)
    finally:
        if sdk:
            sdk.shutdown()

    print(f"{'Case':<12} {'Expected':<10} {'Baseline':<10} Fixed")
    for baseline, fixed in zip(results[::2], results[1::2], strict=True):
        print(
            f"{baseline['case']:<12} {baseline['expected']:<10} "
            f"{baseline['observed']:<10} {fixed['observed']}"
        )
    for mode in ("baseline", "fixed"):
        passed = sum(row["passed"] for row in results if row["mode"] == mode)
        print(f"{mode.capitalize()}: {passed}/{len(CASES)}")
    print(
        f"Recorded {len(traces)} runs and {sum(len(t['children']) for t in traces)} child spans."
    )
    if args.trace_json:
        args.trace_json.write_text(
            json.dumps(traces, indent=2) + "\n", encoding="utf-8"
        )


if __name__ == "__main__":
    main()
