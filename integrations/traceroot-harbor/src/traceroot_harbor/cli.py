"""traceroot-harbor: plan | import | verify. Exit codes: 0 ok, 1 sync incomplete, 2 data mismatch, 3 usage."""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from pathlib import Path
from typing import Any, NoReturn

from .client import ApiError, Client
from .jobdir import JobReadError, read_job
from .plan import build_plan
from .state import State, default_state_dir
from .upload import STAGES, ImportLimitError, import_job
from .verify import VerifyReport, verify_job

OK, SYNC_INCOMPLETE, DATA_MISMATCH, USAGE = 0, 1, 2, 3


def _client() -> Client:
    host, key = os.environ.get("TRACEROOT_HOST_URL"), os.environ.get("TRACEROOT_API_KEY")
    if not host or not key:
        raise SystemExit(_usage("set TRACEROOT_HOST_URL and TRACEROOT_API_KEY"))
    try:
        return Client(host, key)
    except ValueError as exc:
        raise SystemExit(_usage(str(exc))) from exc


class _Parser(argparse.ArgumentParser):
    """argparse that reports malformed usage with the documented usage exit code."""

    def error(self, message: str) -> NoReturn:
        self.print_usage(sys.stderr)
        print(f"error: {message}", file=sys.stderr)
        raise SystemExit(USAGE)


def _seconds(text: str) -> float:
    value = float(text)
    if not math.isfinite(value) or value < 0:
        raise argparse.ArgumentTypeError("must be a finite number of seconds, 0 or more")
    return value


def _usage(msg: str) -> int:
    print(f"error: {msg}", file=sys.stderr)
    return USAGE


def _parser() -> argparse.ArgumentParser:
    p = _Parser(prog="traceroot-harbor", description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)
    pl = sub.add_parser("plan", help="compute every id offline; no network")
    pl.add_argument("job_dir")
    pl.add_argument("--out")
    im = sub.add_parser("import", help="import a finished Harbor job")
    im.add_argument("job_dir")
    im.add_argument("--dry-run", action="store_true")
    im.add_argument("--no-traces", action="store_true")
    im.add_argument("--stop-after", choices=STAGES)
    im.add_argument("--state-dir")
    im.add_argument(
        "--wait", type=_seconds, default=120.0, help="seconds to wait for traces to be readable"
    )
    im.add_argument("--json", action="store_true")
    vf = sub.add_parser("verify", help="read-only reconciliation against Harbor's own numbers")
    vf.add_argument("job_dir")
    vf.add_argument("--state-dir")
    vf.add_argument("--wait", type=_seconds, default=30.0)
    vf.add_argument("--no-traces", action="store_true")
    vf.add_argument("--json", action="store_true")
    return p


def main(argv: list[str] | None = None) -> int:
    """Entry point for the traceroot-harbor command.

    Args:
        argv: arguments; defaults to sys.argv.

    Returns:
        Exit code: 0 ok, 1 sync incomplete, 2 data mismatch, 3 usage.
    """
    args = _parser().parse_args(argv)
    try:
        job = read_job(args.job_dir)
        plan = build_plan(job)
    except (JobReadError, ValueError) as exc:
        return _usage(str(exc))
    if args.cmd == "plan":
        text = plan.to_json()
        if args.out:
            Path(args.out).write_text(text + "\n")
        else:
            print(text)
        return OK
    if args.cmd == "import" and args.dry_run:
        print(plan.to_json())
        return OK
    client = _client()
    state = State(
        Path(args.state_dir) if args.state_dir else default_state_dir(),
        client.host,
        client.fingerprint,
        job.id,
    )
    try:
        if args.cmd == "import":
            report = import_job(
                job,
                plan,
                client,
                state,
                stop_after=args.stop_after,
                no_traces=args.no_traces,
                wait_seconds=args.wait,
                log=lambda m: print(m, file=sys.stderr),
            )
            out = {
                "sync": {
                    "complete": report.sync_ok,
                    "stopped_after": report.stopped_after,
                    "missing_traces": [t for p in report.partitions for t in p.missing_traces],
                },
                "evaluation": {
                    p.key[:12]: {
                        "run_id": p.run_id,
                        "status": p.evaluation_status,
                        "cost_cases": p.cost_cases,
                    }
                    for p in report.partitions
                },
                "warnings": [w for p in report.partitions for w in p.warnings],
            }
            if not report.sync_ok:
                _print_import(out, None, args.json)
                return SYNC_INCOMPLETE
            vr = verify_job(
                job, plan, client, state, wait_seconds=args.wait, check_traces=not args.no_traces
            )
            _print_import(out, vr, args.json)
            return vr.exit_code
        vr = verify_job(
            job, plan, client, state, wait_seconds=args.wait, check_traces=not args.no_traces
        )
        _print_verify(vr, args.json)
        return vr.exit_code
    except ImportLimitError as exc:
        return _usage(str(exc))
    except ApiError as exc:
        print(f"error: {exc}", file=sys.stderr)
        # A bad or under-scoped key is configuration; everything else can be resumed.
        return USAGE if exc.is_auth_failure else SYNC_INCOMPLETE
    finally:
        client.close()


def _verify_dict(vr: VerifyReport) -> dict[str, Any]:
    return {
        "exit_code": vr.exit_code,
        "evaluation": vr.evaluation,
        "checks": [c.__dict__ for c in vr.checks],
    }


def _print_verify(vr: VerifyReport, as_json: bool) -> None:
    if as_json:
        print(json.dumps(_verify_dict(vr), indent=2, sort_keys=True))
        return
    _print_checks(vr)


def _print_checks(vr: VerifyReport) -> None:
    for c in vr.checks:
        print(
            f"{'ok  ' if c.ok else 'FAIL'} [{c.kind}] {c.name}" + ("" if c.ok else f": {c.detail}")
        )


def _print_import(out: dict[str, Any], vr: VerifyReport | None, as_json: bool) -> None:
    """One document on stdout: the import report with the verification nested inside."""
    if as_json:
        doc = dict(out)
        if vr is not None:
            doc["verify"] = _verify_dict(vr)
        print(json.dumps(doc, indent=2, sort_keys=True))
        return
    print(
        f"sync: {'complete' if out['sync']['complete'] else 'incomplete'}\n"
        f"evaluation: {json.dumps(out['evaluation'], sort_keys=True)}"
    )
    if vr is not None:
        _print_checks(vr)


if __name__ == "__main__":
    sys.exit(main())
