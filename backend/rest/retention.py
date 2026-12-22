"""Retention access-window gate.

Enforces plan-based data retention by restricting query time ranges.
Plans never delete data; they only restrict query access. A project's
``trace_ttl_days`` is what deletes old traces (``rest.services.trace_ttl``).

Plan-to-days mapping syncs with frontend/packages/core/src/ee/billing/plans.ts
ENTITLEMENT_CONFIG (15d/30d/90d/custom-retention).
"""

from datetime import UTC, datetime, timedelta

from fastapi import HTTPException, status

_PLAN_RETENTION_DAYS: dict[str, int | None] = {
    "free": 15,
    "starter": 30,
    "pro": 90,
    "enterprise": None,
}

_FAIL_CLOSED_DAYS = 15


def _to_naive_utc(dt: datetime) -> datetime:
    if dt.tzinfo is not None:
        return dt.astimezone(UTC).replace(tzinfo=None)
    return dt


def _retention_duration(billing_plan: str) -> timedelta | None:
    days = _PLAN_RETENTION_DAYS.get(billing_plan, _FAIL_CLOSED_DAYS)
    return None if days is None else timedelta(days=days, hours=1)


def get_trace_retention_expiration(billing_plan: str, timestamp: datetime) -> datetime | None:
    """Return the UTC expiry corresponding to the same read-access cutoff."""
    duration = _retention_duration(billing_plan)
    return None if duration is None else _to_naive_utc(timestamp) + duration


def get_retention_cutoff(billing_plan: str) -> datetime | None:
    """Return the cutoff datetime (naive UTC) for a plan, or None if unlimited.

    Adds a 1-hour buffer so "Last N days" filters don't race against the
    server clock and falsely 403 at the exact boundary.
    """
    duration = _retention_duration(billing_plan)
    if duration is None:
        return None
    return datetime.now(UTC).replace(tzinfo=None) - duration


def _retention_403(billing_plan: str, cutoff: datetime) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail={
            "message": "Data outside retention window",
            "retention_days": _PLAN_RETENTION_DAYS.get(billing_plan, _FAIL_CLOSED_DAYS),
            "cutoff": cutoff.isoformat(),
            "plan": billing_plan,
        },
    )


def clamp_retention_window(
    billing_plan: str,
    start_after: datetime | None,
    end_before: datetime | None = None,
) -> tuple[datetime | None, datetime | None]:
    """Silently clamp start_after to the retention cutoff for list endpoints.

    Lists never 403 — the UI date picker prevents out-of-window selections,
    and this clamp is the server-side safety net. Returns the (possibly
    adjusted) start_after and end_before.
    """
    cutoff = get_retention_cutoff(billing_plan)
    if cutoff is None:
        return start_after, end_before

    if start_after is None or _to_naive_utc(start_after) < cutoff:
        start_after = cutoff

    return start_after, end_before


def enforce_retention_by_time(
    billing_plan: str,
    timestamp: datetime | None,
) -> None:
    """For by-id endpoints: 403 if the resource's timestamp is outside the window."""
    cutoff = get_retention_cutoff(billing_plan)
    if cutoff is None:
        return
    if timestamp is not None and _to_naive_utc(timestamp) < cutoff:
        raise _retention_403(billing_plan, cutoff)
