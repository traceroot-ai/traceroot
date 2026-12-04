"""traceroot-harbor: plan | import | verify. Exit codes: 0 ok, 1 sync incomplete, 2 data mismatch, 3 usage."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from .client import ApiError, Client
from .jobdir import JobReadError, read_job
from .plan import build_plan
from .state import State, default_state_dir
from .upload import STAGES, import_job
from .verify import verify_job

OK, SYNC_INCOMPLETE, DATA_MISMATCH, USAGE = 0, 1, 2, 3


def _client() -> Client:
    host, key = os.environ.get("TRACEROOT_HOST_URL"), os.environ.get("TRACEROOT_API_KEY")
    if not host or not key:
        raise SystemExit(_usage("set TRACEROOT_HOST_URL and TRACEROOT_API_KEY"))
    try:
        return Client(host, key)
    except ValueError as exc:
        raise SystemExit(_usage(str(exc))) from exc


def _usage(msg: str) -> int:
    print(f"error: {msg}", file=sys.stderr)
    return USAGE


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="traceroot-harbor", description=__doc__)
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
        "--wait", type=float, default=120.0, help="seconds to wait for traces to be readable"
    )
    im.add_argument("--json", action="store_true")
    vf = sub.add_parser("verify", help="read-only reconciliation against Harbor's own numbers")
    vf.add_argument("job_dir")
    vf.add_argument("--state-dir")
    vf.add_argument("--wait", type=float, default=30.0)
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
            print(
                json.dumps(out, indent=2, sort_keys=True)
                if args.json
                else f"sync: {'complete' if report.sync_ok else 'incomplete'}\n"
                f"evaluation: {json.dumps(out['evaluation'], sort_keys=True)}"
            )
            if not report.sync_ok:
                return SYNC_INCOMPLETE
            if args.no_traces:
                return OK
            vr = verify_job(job, plan, client, state, wait_seconds=30.0)
            _print_verify(vr, args.json)
            return vr.exit_code
        vr = verify_job(
            job, plan, client, state, wait_seconds=args.wait, check_traces=not args.no_traces
        )
        _print_verify(vr, args.json)
        return vr.exit_code
    except ApiError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return SYNC_INCOMPLETE
    finally:
        client.close()


def _print_verify(vr, as_json: bool) -> None:  # type: ignore[no-untyped-def]
    if as_json:
        print(
            json.dumps(
                {
                    "exit_code": vr.exit_code,
                    "evaluation": vr.evaluation,
                    "checks": [c.__dict__ for c in vr.checks],
                },
                indent=2,
                sort_keys=True,
            )
        )
        return
    for c in vr.checks:
        print(
            f"{'ok  ' if c.ok else 'FAIL'} [{c.kind}] {c.name}" + ("" if c.ok else f": {c.detail}")
        )


if __name__ == "__main__":
    sys.exit(main())
