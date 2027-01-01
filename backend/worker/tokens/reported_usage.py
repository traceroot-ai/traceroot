"""Choose which reported token counts a span is priced from."""

import dataclasses
from dataclasses import dataclass


@dataclass(frozen=True)
class ReportedUsage:
    """A span's reported counts, None where not reported. Fields match the usage JSON keys."""

    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_tokens: int | None = None
    cache_write_tokens: int | None = None
    cache_write_1h_tokens: int | None = None
    reasoning_tokens: int | None = None

    @property
    def has_totals(self) -> bool:
        return self.input_tokens is not None or self.output_tokens is not None

    def reported(self) -> dict[str, int]:
        # All counts are scalar. Reuse the field names instead of recursively
        # serializing the dataclass on every span.
        return {key: value for key in USAGE_FIELDS if (value := getattr(self, key)) is not None}


USAGE_FIELDS = tuple(f.name for f in dataclasses.fields(ReportedUsage))
CACHE_FIELDS = ("cache_read_tokens", "cache_write_tokens", "cache_write_1h_tokens")


@dataclass(frozen=True)
class IgnoredUsage:
    fields: list[str]
    reason: str


def resolve_usage(
    attrs: ReportedUsage, manual: ReportedUsage, input_is_net: bool | None
) -> tuple[ReportedUsage, IgnoredUsage | None]:
    """Return the counts to price and the usage JSON fields that were not used."""
    if not attrs.has_totals and manual.has_totals:
        return manual, None
    # A field the attribute counts repeat is covered, not ignored.
    unused = {
        k: v
        for k, v in manual.reported().items()
        if v > 0 and not (attrs.has_totals and (getattr(attrs, k) or 0) == v)
    }
    if not unused:
        return attrs, None
    cache = {k: v for k, v in unused.items() if k in CACHE_FIELDS}
    if not cache:
        reason = _leftover_reason(attrs, manual)
    elif rejection := _cache_rejection(attrs, manual, cache, input_is_net):
        reason = rejection
    else:
        attrs = dataclasses.replace(attrs, **cache)
        unused = {k: v for k, v in unused.items() if k not in cache}
        reason = "instrumentation_counts_used"
    return attrs, (IgnoredUsage(sorted(unused), reason) if unused else None)


def _leftover_reason(attrs: ReportedUsage, manual: ReportedUsage) -> str:
    if _totals_conflict(attrs, manual):
        return "usage_totals_conflict"
    if attrs.input_tokens is None:
        return "no_input_count"
    return "instrumentation_counts_used"


def _cache_rejection(
    attrs: ReportedUsage, manual: ReportedUsage, cache: dict[str, int], input_is_net: bool | None
) -> str | None:
    """The first reason the JSON cache group can't be priced, or None."""
    if attrs.input_tokens is None:
        return "no_input_count"
    if any(getattr(attrs, k) is not None for k in CACHE_FIELDS):
        return "instrumentation_cache_present"
    if _totals_conflict(attrs, manual):
        return "usage_totals_conflict"
    write = cache.get("cache_write_tokens", 0)
    if cache.get("cache_write_1h_tokens", 0) > write:
        return "invalid_cache_group"
    if input_is_net is None:
        return "input_convention_unknown"
    if not input_is_net and cache.get("cache_read_tokens", 0) + write > attrs.input_tokens:
        return "cache_exceeds_gross_input"
    return None


def _totals_conflict(attrs: ReportedUsage, manual: ReportedUsage) -> bool:
    # A missing output attribute counts as 0; a JSON input is compared only with an input attribute.
    output = manual.output_tokens
    if output is not None and output != (attrs.output_tokens or 0):
        return True
    reported_input = manual.input_tokens
    return None not in (reported_input, attrs.input_tokens) and reported_input != attrs.input_tokens
