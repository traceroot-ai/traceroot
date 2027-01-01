"""Replay quarantined OTLP ingest batches stored under events/failed/.

Batches move to events/failed/ only after every processing retry fails or on a
permanent decode error. Dry-run by default: lists quarantined keys without
changing S3 or Celery. --apply enqueues process_s3_traces directly on each
events/failed/ key; the worker deletes the quarantine copy only after the
batch is stored, and leaves it in place if processing fails again. Wait for
the queue to drain before rerunning --apply (replay is at-least-once).

Configure S3_ENDPOINT_URL, S3_BUCKET_NAME, S3_ACCESS_KEY_ID,
S3_SECRET_ACCESS_KEY, and REDIS_URL, then run with optional --project-id and
--limit filters.
"""

import argparse
import sys
from pathlib import Path

from dotenv import load_dotenv

# Run directly, `rest` and `worker` resolve only with `backend` on sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))
# Load .env before importing settings-backed modules so S3 and Redis config apply.
load_dotenv()

from rest.services.s3 import get_s3_service  # noqa: E402
from worker.ingest_quarantine import FAILED_PREFIX, project_id_for_failed_key  # noqa: E402
from worker.ingest_tasks import process_s3_traces  # noqa: E402


def _positive_int(value: str) -> int:
    parsed = int(value)
    if parsed <= 0:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return parsed


def _project_id(value: str) -> str:
    if not value or "/" in value:
        raise argparse.ArgumentTypeError("must be a non-empty value without '/'")
    return value


def replay(s3_service, enqueue, project_id=None, limit=None, *, apply=False):
    """Yield (and with apply, enqueue) quarantined batch keys one by one."""
    prefix = f"{FAILED_PREFIX}{project_id}/" if project_id is not None else FAILED_PREFIX
    count = 0
    for key in s3_service.iter_keys(prefix):
        pid = project_id_for_failed_key(key)
        if pid is None:
            continue
        if apply:
            enqueue(s3_key=key, project_id=pid)
        yield key
        count += 1
        if limit is not None and count >= limit:
            break


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument(
        "--project-id", type=_project_id, help="only replay batches for this project"
    )
    parser.add_argument("--limit", type=_positive_int, help="maximum number of batches to replay")
    parser.add_argument("--apply", action="store_true", help="replay; without it, only list")
    args = parser.parse_args(argv)

    verb = "enqueued" if args.apply else "would enqueue (dry run; pass --apply)"
    count = 0
    try:
        for key in replay(
            get_s3_service(),
            process_s3_traces.delay,
            args.project_id,
            args.limit,
            apply=args.apply,
        ):
            print(key, flush=True)
            count += 1
    finally:
        print(f"{count} quarantined batch(es) {verb}", file=sys.stderr)


if __name__ == "__main__":
    main()
