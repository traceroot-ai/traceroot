"""The real price catalog, loaded the way production loads it.

standard-model-prices.json becomes one price row per rate, as the TS sync
(syncStandardPrices) writes them: the key is the usage type, a long-context rate is
<key>_long, and the price is stored as Decimal(18, 12). worker.tokens.pricing then
reads the rows back with its own loader, through a fake database cursor.
"""

import json
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

from worker.tokens import pricing

CATALOG_PATH = (
    Path(__file__).resolve().parents[2]
    / "frontend"
    / "packages"
    / "core"
    / "src"
    / "standard-model-prices.json"
)
# standard_model_prices.price is Decimal(18, 12).
_PRICE_SCALE = Decimal("0.000000000001")


def catalog_entries() -> list[dict]:
    return json.loads(CATALOG_PATH.read_text())


def synced_rows(entries: list[dict]) -> list[tuple]:
    """(model_name, match_pattern, regional_premium, threshold, usage_type, price) for
    every price the sync writes, in the worker's query order."""
    rows = []
    for entry in entries:
        long = entry.get("longContext")
        premium = entry.get("regionalPremium")
        head = (
            entry["modelName"],
            entry["matchPattern"],
            None if premium is None else Decimal(str(premium)),
            long["thresholdTokens"] if long else None,
        )
        rates = list(entry["prices"].items())
        if long:
            rates += [(f"{key}_long", price) for key, price in long["prices"].items()]
        rows += [
            (*head, usage_type, Decimal(str(price)).quantize(_PRICE_SCALE))
            for usage_type, price in rates
            if price is not None
        ]
    return sorted(rows, key=lambda row: (row[0], row[4]))


class _Cursor:
    def __init__(self, rows):
        self._rows = rows

    def execute(self, *_args, **_kwargs):
        return None

    def fetchall(self):
        return self._rows

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


class _Conn:
    def __init__(self, rows):
        self._rows = rows

    def cursor(self):
        return _Cursor(self._rows)

    def close(self):
        return None


def load_cache(rows: list[tuple]) -> list[dict]:
    """What pricing._load_cache builds from these database rows."""
    with (
        patch.object(pricing.psycopg2, "connect", lambda _url: _Conn(rows)),
        patch.object(pricing, "_cache", None),
    ):
        return pricing._load_cache()


def catalog_cache() -> list[dict]:
    """The worker's price cache for the real catalog."""
    return load_cache(synced_rows(catalog_entries()))
