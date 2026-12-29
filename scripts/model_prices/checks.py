"""Compare the price file with the catalogs: the row production prices an ID with and the
rates it bills, flagged rates, missing models, model IDs a row misses, overlapping
patterns, problems in the file itself and long-context rates."""

import functools
import re
from collections.abc import Iterator
from datetime import datetime

from .catalogs import FIELD_LABELS, FIELDS, OUR_PROVIDERS, CheckError, _number

TOLERANCE = 0.03

# Per-token rates outside this range are a unit slip, such as a per-million price.
MAX_RATE = 1e-3

# Rows compared on a normal day are well above this; far fewer means a catalog's IDs or
# layout changed, which must fail the run rather than report a quiet day.
MIN_COMPARED = 80

# A model with at least this context window is also called with a [1m] suffix.
ONE_MILLION = 1_000_000

# Bedrock's regional and country inference profiles, such as us.anthropic.claude-x, and
# its in-region IDs, which carry only the vendor, such as anthropic.claude-x. The worker
# bills an ID that starts with one of these at its row's rates times the row's
# regionalPremium; a global. ID or one with no Bedrock prefix bills the row's own rates.
# Must match the lists in the worker's pricing (backend/worker/tokens/pricing.py).
REGIONAL_PREFIXES = ("us", "eu", "apac", "jp", "au", "in", "ca")
IN_REGION_VENDORS = ("anthropic", "openai", "xai")
REGIONAL_PROFILE = re.compile(
    rf"^(?:{'|'.join(REGIONAL_PREFIXES + IN_REGION_VENDORS)})\.", re.IGNORECASE
)
# The highest regionalPremium a row may set.
MAX_PREMIUM = 2

# Providers that bill the long-context card from the listed size itself ("reaches
# 200K"), not above it: their rows set thresholdTokens one below the size. Every other
# provider's rows set the size.
BILLS_LONG_FROM_SIZE = frozenset({"xai"})

# The values of a flag a reviewed entry must copy to settle it.
REVIEWED_MATCH = ("model", "field", "ours", "billed", "litellm", "modelsdev")

# What a host adds around a model's own ID: a region, a vendor, a version or a date.
HOST_PREFIX = re.compile(
    r"^(?:[a-z]+(?:-[a-z]+)*\.)?"
    r"(?:anthropic|openai|xai|x-ai|google|deepseek|moonshot|moonshotai|zai|z-ai)[./]"
)
HOST_SUFFIX = re.compile(r"(?:-\d{8})?(?:-v\d+(?::\d+)?)?(?:@\d{8})?$")

# Names left out of the missing-models list even when a catalog files them as text:
# fine-tuned model prefixes, and embedding, image, audio and music models.
IGNORED_MODELS = re.compile(
    r"^ft:|embed|tts|whisper|transcribe|moderation|image|dall-e|imagen|audio|lyria",
    re.IGNORECASE,
)

# Where a person confirms a flagged rate.
PRICING_PAGES = {
    "openai": "https://developers.openai.com/api/docs/pricing",
    "anthropic": "https://platform.claude.com/docs/en/about-claude/pricing",
    "google": "https://aistudio.google.com/docs/pricing",
    "xai": "https://docs.x.ai/developers/models",
    # The HTML pricing page renders client-side; its Markdown copy has the rates.
    "deepseek": "https://api-docs.deepseek.com/quick_start/pricing.md",
    "zai": "https://docs.z.ai/guides/overview/pricing",
    "moonshot": "https://platform.kimi.ai/docs/pricing/chat",
    # Its tables render client-side: each model's rates and API IDs are in the page source.
    "mistral": "https://docs.mistral.ai/inference/pricing",
}

# Regex syntax Python accepts that JavaScript's RegExp rejects or reads differently, so
# the UI drops the pattern or matches other IDs: Python's named groups, \A, \Z and \z,
# comments, atomic groups, possessive quantifiers, conditionals, {,n}, and inline flag
# groups such as (?s), (?i:...) or a second (?i). One leading (?i) is fine; the UI
# strips it.
JS_INCOMPATIBLE = re.compile(
    r"\(\?P[<=>]|\\[AZz]|\(\?#|\(\?>|\(\?\(|\{,\d*\}|(?!^\(\?i\))\(\?[-aiLmsux]+[:)]"
    # A possessive quantifier such as *+ or {2}+, unless an odd number of backslashes
    # escapes its first character, as in \++.
    r"|(?:^|[^\\])(?:\\\\)*[*+?}]\+"
)

# Missing models shown in small type under the main list: -latest aliases, dated
# snapshots, and realtime, live and search models, which follow a base model's price.
_ALIAS_OR_DATE = r"-latest$|-\d{4}(-\d{2}-\d{2})?$|-\d{2}-\d{4}$"
MINOR_MODELS = re.compile(rf"{_ALIAS_OR_DATE}|-\d{{4}}-\d+k$|realtime|-live|search", re.IGNORECASE)

# The end of a -latest alias or a dated snapshot's name, with the date written either way.
SNAPSHOT_SUFFIX = re.compile(rf"{_ALIAS_OR_DATE}|-\d{{8}}$", re.IGNORECASE)


@functools.cache
def _compile(pattern: str) -> re.Pattern[str] | None:
    """The pattern as production reads it, or None when Python can't compile it,
    including a repeat count too large or groups nested too deep."""
    try:
        return re.compile(pattern, re.IGNORECASE)
    except (re.error, OverflowError, RecursionError):
        return None


def _matches(row: dict, model_id: str) -> bool:
    pattern = _compile(row["matchPattern"])
    return pattern is not None and pattern.search(model_id) is not None


def _by_name(rows: list[dict]) -> list[dict]:
    return sorted(rows, key=lambda row: row["modelName"])


def lookup(rows: list[dict], model_id: str) -> dict | None:
    """The row the worker prices model_id with: an exact modelName match first, then
    the first matchPattern hit in modelName order, the order it reads rows in. A
    pattern that will not compile is skipped, as production skips it. The UI reads rows
    in database order instead, so an ID two patterns match is reported as an overlap."""
    for row in rows:
        if row["modelName"] == model_id:
            return row
    return next((row for row in _by_name(rows) if _matches(row, model_id)), None)


def billed_rates(prices: dict) -> dict[str, float]:
    """The rates production bills a row's prices at: a missing or null rate as 0, and a
    1-hour cache write with no nonzero rate of its own at the cacheWrite rate."""
    rates = {field: _number(prices.get(field)) or 0.0 for field in FIELDS}
    rates["cacheWrite1h"] = rates["cacheWrite1h"] or rates["cacheWrite"]
    return rates


def regional_premium(row: dict, model_id: str) -> float | None:
    """What the worker multiplies row's rates by for model_id: the row's regionalPremium
    when model_id is a regional profile or in-region ID (see REGIONAL_PROFILE), otherwise
    None. Like the worker, it skips a premium that is not a number or is 0."""
    premium = _number(row.get("regionalPremium"))
    return premium if premium and REGIONAL_PROFILE.match(model_id) else None


def prices_for(row: dict, model_id: str) -> dict[str, float | None]:
    """The row's rates for model_id, each as a number or None: times the row's
    regionalPremium for a regional profile ID."""
    premium = regional_premium(row, model_id) or 1
    rates = {field: _number(row["prices"].get(field)) for field in FIELDS}
    return {field: None if rate is None else rate * premium for field, rate in rates.items()}


def billed_for(row: dict, model_id: str) -> dict[str, float]:
    """The rates production bills model_id at when row prices it (see billed_rates)."""
    return billed_rates(prices_for(row, model_id))


def long_context(row: dict) -> dict | None:
    """The row's longContext: its thresholdTokens, and its prices for prompts above that
    many tokens, each as a number, or None when it is not one. None when the row has no
    longContext object with a prices object."""
    long = row.get("longContext")
    if not isinstance(long, dict) or not isinstance(long.get("prices"), dict):
        return None
    threshold = _number(long.get("thresholdTokens"))
    if threshold is not None and float(threshold).is_integer():
        threshold = int(threshold)
    return {
        "thresholdTokens": threshold,
        "prices": {field: _number(long["prices"].get(field)) for field in FIELDS},
    }


def long_billed_rates(row: dict, card: dict) -> dict[str, float]:
    """The rates production bills at above the threshold of card, row's longContext. A
    long rate the card leaves out bills the row's own."""
    long = {field: rate for field, rate in card["prices"].items() if rate is not None}
    return billed_rates({**row["prices"], **long})


def billing_for(row: dict, model_id: str) -> tuple[float, ...]:
    """Everything that decides what production bills model_id when row prices it, to
    compare with another row's: the rates billed_for gives, then the threshold and rates
    of the row's longContext when it changes any of them."""
    short = tuple(billed_for(row, model_id).values())
    card = long_context(row)
    if card is None or card["thresholdTokens"] is None:
        return short
    premium = regional_premium(row, model_id) or 1
    long = tuple(rate * premium for rate in long_billed_rates(row, card).values())
    return short if long == short else (*short, card["thresholdTokens"], *long)


def differs(ours: float, theirs: float, tolerance: float = TOLERANCE) -> bool:
    """True when two rates differ by more than tolerance, relative to the larger."""
    return abs(ours - theirs) > tolerance * max(abs(ours), abs(theirs))


def _disagreements(billed: dict[str, float], found: dict[str, dict]) -> Iterator[tuple[str, dict]]:
    """Each field whose billed rate every catalog in found that lists it disagrees with,
    and those catalogs' rates."""
    for field in FIELDS:
        theirs = {name: rates[field] for name, rates in found.items() if rates[field] is not None}
        if theirs and all(differs(billed[field], value) for value in theirs.values()):
            yield field, theirs


def _flag_rates(
    row: dict, provider: str, model: str, found: dict[str, dict], *, priced_as: str | None
) -> list[dict]:
    """A flag for each of the row's rates that every catalog listing model disagrees with,
    the row's rates times its regionalPremium when model is a regional profile ID. fix
    says what clears it: "rate" to change the row's rate, or "pattern" to narrow the
    row's pattern when the row absorbs another model, one that is not a dated snapshot or
    -latest alias of its own."""
    flags = []
    # A rate our row leaves out or sets to null is compared as production bills it, and
    # so is a regional profile ID's.
    prices = prices_for(row, model)
    billed = billed_rates(prices)
    # Only a -latest alias or a dated snapshot is the row's own model; a -live or
    # realtime model keeps its suffix and is another model the pattern absorbs.
    snapshot = priced_as is None or _family(SNAPSHOT_SUFFIX.sub("", model)) == _family(priced_as)
    for field, theirs in _disagreements(billed, found):
        flags.append(
            {
                "model": model,
                "provider": provider,
                "field": field,
                "ours": prices[field],
                "billed": billed[field],
                "litellm": theirs.get("litellm"),
                "modelsdev": theirs.get("modelsdev"),
                "pricing_page": PRICING_PAGES.get(provider),
                "priced_as": priced_as,
                "fix": "rate" if snapshot else "pattern",
                "catalogs_agree": (
                    not differs(theirs["litellm"], theirs["modelsdev"])
                    if len(theirs) == 2
                    else None
                ),
            }
        )
    return flags


def _live_text_models(
    catalogs: dict[str, dict], today: datetime
) -> dict[tuple[str, str], dict[str, dict]]:
    """Each live text model's rates by catalog. A model either catalog marks as retired
    is left out: LiteLLM's deprecation_date on or before today, or models.dev's status
    "deprecated". So are fine-tuned, embedding, image, audio and music models."""
    found: dict[tuple[str, str], dict[str, dict]] = {}
    retired: set[tuple[str, str]] = set()
    for name, index in catalogs.items():
        for key, entry in index.items():
            if entry["retired_from"] is not None and entry["retired_from"] <= today:
                retired.add(key)
            elif entry["text"] and not IGNORED_MODELS.search(key[1]):
                found.setdefault(key, {})[name] = entry["rates"]
    return {key: rates for key, rates in sorted(found.items()) if key not in retired}


def _dotted_models(
    catalogs: dict[str, dict], today: datetime
) -> dict[tuple[str, str], dict[str, dict]]:
    """The live text models with a dotted version, such as gpt-5.5, whose dash spelling
    gateways send, with their rates by catalog. Dated snapshots and aliases are left
    out: they would only repeat what the base model's spelling shows."""
    return {
        (provider, model): found
        for (provider, model), found in _live_text_models(catalogs, today).items()
        if "." in model and not MINOR_MODELS.search(model)
    }


def find_shadowed(rows: list[dict], catalogs: dict[str, dict], today: datetime) -> list[dict]:
    """Flags for catalog models that production prices through another row's
    matchPattern, compared with that row's rates. An older row's pattern can also match
    a newer version at a different price, which a by-name comparison never sees. So can
    the dash spelling of a dotted version, such as gpt-5-5 for gpt-5.5, which gateways
    send: a date group on the gpt-5 row's pattern also matches it. Only rows of the
    model's own provider are compared: Mistral also serves Z.ai's and DeepSeek's models,
    at times under their bare IDs, and its price is no reason to change their rows."""
    flags = []
    dotted = _dotted_models(catalogs, today)
    for (provider, model), found in _live_text_models(catalogs, today).items():
        row = lookup(rows, model)
        if row is not None and row["modelName"] != model and row["provider"] == provider:
            flags += _flag_rates(row, provider, model, found, priced_as=row["modelName"])
        if (provider, model) not in dotted:
            continue
        # The provider-prefixed spelling is tried only when the bare one finds no other
        # row, so each model is reported once.
        for dashed in (_family(model), f"{provider}/{_family(model)}"):
            other = lookup(rows, dashed)
            if other is not None and other is not row and other["provider"] == provider:
                flags += _flag_rates(other, provider, dashed, found, priced_as=other["modelName"])
                break
    return flags


def priced_dash_spellings(rows: list[dict], catalogs: dict[str, dict], today: datetime) -> dict:
    """The row that prices each dotted model's dash spelling, such as grok-4-20 for
    grok-4.20. No finding lists a dash spelling that no row prices, so --baseline and
    --track compare these to catch an edit that stops pricing one."""
    priced = {}
    for _, model in _dotted_models(catalogs, today):
        row = lookup(rows, _family(model))
        if row is not None:
            priced[_family(model)] = row["modelName"]
    return dict(sorted(priced.items()))


def find_missing(rows: list[dict], catalogs: dict[str, dict], today: datetime) -> list[dict]:
    """Live text models a catalog prices for one of our providers that no row matches."""
    missing = []
    for (provider, model_id), found in _live_text_models(catalogs, today).items():
        names = sorted(
            name
            for name, rates in found.items()
            if rates["input"] is not None or rates["output"] is not None
        )
        if names and lookup(rows, model_id) is None:
            missing.append({"model": model_id, "provider": provider, "in": names})
    return missing


def _family(model_id: str) -> str:
    """A model's name with version dots as hyphens: OpenRouter's claude-sonnet-5.5 is
    our claude-sonnet-5-5."""
    return model_id.lower().replace(".", "-")


def _live_hosted(hosted: dict[str, dict], today: datetime) -> list[tuple[str, dict]]:
    """The host IDs of live text models, sorted, leaving out the kinds of model the
    missing-models list leaves out."""
    return [
        (model_id, entry)
        for model_id, entry in sorted(hosted.items())
        if (entry["retired_from"] is None or entry["retired_from"] > today)
        and entry["text"]
        and not IGNORED_MODELS.search(model_id)
    ]


def _hosted_model(model_id: str) -> str:
    """The model a host ID serves: the ID without the host's region, vendor, version or
    date, as grok-4.6 for us.xai.grok-4.6."""
    return HOST_SUFFIX.sub("", HOST_PREFIX.sub("", model_id.rsplit("/", 1)[-1]))


def _host_row(priced_by: dict, model_id: str, hosted: dict[str, dict]) -> bool:
    """Whether priced_by is the host's own row for host ID model_id: named that ID, or
    another ID the same host serves the same model under, as a global.xai.grok-4.6 row
    prices us.xai.grok-4.6."""
    name = priced_by["modelName"]
    other = hosted.get(name)
    return name == model_id or (
        other is not None
        and other["host"] == hosted[model_id]["host"]
        and _family(_hosted_model(name)) == _family(_hosted_model(model_id))
    )


def _variant_ids(
    rows: list[dict], catalogs: dict[str, dict], hosted: dict[str, dict], today: datetime
) -> list[tuple[str, str, dict]]:
    """(ID, where it comes from, the row it belongs to) for each ID a row should price
    besides its own name: the model's live IDs on other hosts, and its [1m] ID when a
    catalog gives it a context window of 1M tokens or more."""
    by_family = {_family(row["modelName"]): row for row in rows}
    variants = []
    for model_id, entry in _live_hosted(hosted, today):
        row = by_family.get(_family(_hosted_model(model_id)))
        if row is not None and model_id != row["modelName"]:
            variants.append((model_id, entry["host"], row))
    for row in rows:
        contexts = [
            index[(row["provider"], row["modelName"])]["context"] or 0
            for index in catalogs.values()
            if (row["provider"], row["modelName"]) in index
        ]
        if row["provider"] == "anthropic" and max(contexts, default=0) >= ONE_MILLION:
            variants.append((f"{row['modelName']}[1m]", "1M context", row))
    return variants


def find_unpriced_ids(
    rows: list[dict], catalogs: dict[str, dict], hosted: dict[str, dict], today: datetime
) -> list[dict]:
    """IDs a row should price that no row matches, so their spans record no cost, or that
    another row billed at different rates matches, so they get the wrong price. A row named
    exactly a host ID prices it on purpose, and so do the host's other IDs of the model it
    matches (see _host_row), so each counts as priced: mispriced_host_ids compares that
    row's rates with the host's. No catalog lists a [1m] ID, so a row named one prices it
    right only at the model's own rates. The two rows are compared on all they bill the
    ID, long-context rates included (see billing_for)."""
    found = []
    checked = {model_id for model_id, _ in _live_hosted(hosted, today)}
    for model_id, source, row in _variant_ids(rows, catalogs, hosted, today):
        priced_by = lookup(rows, model_id)
        if model_id in checked and priced_by is not None and _host_row(priced_by, model_id, hosted):
            continue
        if priced_by is None or billing_for(priced_by, model_id) != billing_for(row, model_id):
            found.append(
                {
                    "model": model_id,
                    "row": row["modelName"],
                    "provider": row["provider"],
                    "source": source,
                    "priced_as": priced_by and priced_by["modelName"],
                }
            )
    return found


def mispriced_host_ids(
    rows: list[dict], catalogs: dict[str, dict], hosted: dict[str, dict], today: datetime
) -> dict:
    """Each live host ID a row prices at an input or output rate that every catalog
    listing that exact ID disagrees with, as a row at the model's own rates does for
    Bedrock's GovCloud profiles, and for its regional ones unless the row sets the
    regionalPremium they cost: the row, each such rate, and the premium when the row's
    rates are multiplied by one for the ID (see billed_for). No finding lists these, so
    --baseline and --track compare them to catch an edit that newly prices such an ID. A
    row named the ID that a catalog lists under the row's provider is compared by name
    instead; one named after a GovCloud ID is compared here."""
    found = {}
    for model_id, entry in _live_hosted(hosted, today):
        row = lookup(rows, model_id)
        if row is None:
            continue
        key = (row["provider"], row["modelName"])
        if row["modelName"] == model_id and any(key in index for index in catalogs.values()):
            continue
        flags = _flag_rates(row, row["provider"], model_id, entry["rates"], priced_as=None)
        rates = [
            {key: flag[key] for key in ("field", "ours", "litellm", "modelsdev")}
            for flag in flags
            if flag["field"] in ("input", "output")
        ]
        if rates:
            found[model_id] = {"row": row["modelName"], "rates": rates}
            premium = regional_premium(row, model_id)
            if premium:
                found[model_id]["premium"] = premium
    return found


def find_overlaps(
    rows: list[dict], catalogs: dict[str, dict], hosted: dict[str, dict], today: datetime
) -> list[dict]:
    """Model IDs that two or more rows' patterns match at different rates, long-context
    ones included (see billing_for), with no row named exactly that. The worker picks the
    first by modelName; the UI picks by database order, so the two can disagree."""
    names = {row["modelName"] for row in rows}
    candidates = {model for _, model in _live_text_models(catalogs, today)}
    candidates |= {model_id for model_id, _, _ in _variant_ids(rows, catalogs, hosted, today)}
    overlaps = []
    for model_id in sorted(candidates - names):
        matched = [row for row in _by_name(rows) if _matches(row, model_id)]
        prices = {billing_for(row, model_id) for row in matched}
        if len(matched) > 1 and len(prices) > 1:
            overlaps.append({"model": model_id, "rows": [row["modelName"] for row in matched]})
    return overlaps


def row_keys(rows: list[dict]) -> list[str]:
    """What the report calls each row: its modelName, the name the worker prices with the
    first row that has it, or, for each later row with that name, whose pattern can still
    price other IDs, "<name> (2)", "<name> (3)" and so on, in file order. If another row
    already has that name, one of the two would be hidden, so the run fails."""
    names = {row["modelName"] for row in rows}
    listed: dict[str, int] = {}
    keys = []
    for row in rows:
        name = row["modelName"]
        listed[name] = listed.get(name, 0) + 1
        key = name if listed[name] == 1 else f"{name} ({listed[name]})"
        if key != name and key in names:
            raise CheckError(
                f'a later "{name}" row is compared as "{key}", the name of another row'
            )
        keys.append(key)
    return keys


def find_row_problems(rows: list[dict]) -> list[dict]:
    """Problems in the price file itself, found without a catalog, so rows no catalog
    lists are checked too. Each names its row as row_keys does, and, in fields, the parts
    of the row it is about."""
    problems = []
    seen: set[str] = set()
    for row, key in zip(rows, row_keys(rows), strict=True):
        name, pattern = row["modelName"], row["matchPattern"]
        found: list[tuple[str, list[str]]] = []
        if name.lower() in seen:
            found.append(("modelName is listed twice", []))
        seen.add(name.lower())
        if _compile(pattern) is None:
            found.append(
                (
                    "matchPattern does not compile, so the row matches its exact name only",
                    ["matchPattern"],
                )
            )
        else:
            if JS_INCOMPATIBLE.search(pattern):
                found.append(
                    (
                        "matchPattern uses regex syntax the UI cannot read the same way",
                        ["matchPattern"],
                    )
                )
            if not _matches(row, name):
                found.append(
                    ("matchPattern does not match the row's own modelName", ["matchPattern"])
                )
        rates = {field: _number(row["prices"].get(field)) for field in FIELDS}
        for field, rate in rates.items():
            if rate is not None and not 0 <= rate <= MAX_RATE:
                found.append(
                    (f"{FIELD_LABELS[field]} rate is outside $0-$1,000 per 1M tokens", [field])
                )
        cache_read, input_ = rates["cacheRead"], rates["input"]
        if cache_read is not None and input_ is not None and cache_read > input_:
            found.append(("cache read rate is above the input rate", ["cacheRead", "input"]))
        premium = row.get("regionalPremium")
        if premium is not None and not 1 < (_number(premium) or 0) <= MAX_PREMIUM:
            found.append(
                ("regionalPremium is not a number above 1 and up to 2", ["regionalPremium"])
            )
        if row.get("longContext") is not None:
            found += [(problem, ["longContext"]) for problem in _long_context_problems(row)]
        problems += [
            {"row": key, "problem": problem, "fields": fields} for problem, fields in found
        ]
    return problems


def _long_context_problems(row: dict) -> list[str]:
    """Problems in a row's longContext: no prices object, a threshold that is not a whole
    number of tokens above 0, a rate that is not a number or is out of range, and an input
    or output rate that is missing or below the row's own."""
    card = long_context(row)
    if card is None:
        return ["longContext has no prices object"]
    found = []
    threshold = card["thresholdTokens"]
    if threshold is None or threshold <= 0 or not float(threshold).is_integer():
        found.append("longContext thresholdTokens is not a whole number above 0")
    for field, rate in card["prices"].items():
        label = FIELD_LABELS[field]
        if rate is None and row["longContext"]["prices"].get(field) is not None:
            found.append(f"long-context {label} rate is not a number")
        elif rate is not None and not 0 <= rate <= MAX_RATE:
            found.append(f"long-context {label} rate is outside $0-$1,000 per 1M tokens")
        elif field in ("input", "output") and rate is None:
            found.append(f"long-context {label} rate is missing")
        elif field in ("input", "output") and rate < (_number(row["prices"][field]) or 0):
            found.append(f"long-context {label} rate is below the row's own")
    return found


def find_long_context(rows: list[dict], catalogs: dict[str, dict]) -> list[dict]:
    """Rows whose model a catalog charges more for above a prompt size. A row with no
    longContext is listed with that size, as its long prompts are recorded at its lower
    rates. A row with one is listed only where it disagrees with the catalogs that list
    its model, once for each part of it, as _flag_long_context finds."""
    found = []
    for row in rows:
        key = (row["provider"], row["modelName"])
        listed = {name: index[key] for name, index in catalogs.items() if key in index}
        # LiteLLM names the threshold in its keys; models.dev lists it in its cost tiers.
        tiers = [entry["long_context"] for entry in listed.values()]
        above = next((tier for tier in tiers if tier), None)
        card = long_context(row)
        if card is None and above:
            found.append({"model": row["modelName"], "provider": row["provider"], "above": above})
        elif card is not None and listed:
            found += _flag_long_context(row, card, listed, above)
    return found


def _flag_long_context(
    row: dict, card: dict, listed: dict[str, dict], above: float | None
) -> list[dict]:
    """A flag for the row's long-context threshold when every catalog listing the model
    gives another one or none, and one for each long rate, compared as production bills
    it, that every catalog listing that rate disagrees with. Each names the part in
    field (thresholdTokens or a rate) with our value, the value we bill, and each
    catalog's.

    Production bills the long card above thresholdTokens. A provider in
    BILLS_LONG_FROM_SIZE bills it from the size itself, so its threshold is one below the
    size the catalogs give, which name only the size, and only that threshold agrees
    with them. Any other provider's agrees only at the size."""
    base = {"model": row["modelName"], "provider": row["provider"], "above": above}
    flags = []
    ours = card["thresholdTokens"]
    thresholds = {
        name: entry["long_context"] for name, entry in listed.items() if entry["long_context"]
    }
    below = 1 if row["provider"] in BILLS_LONG_FROM_SIZE else 0
    if not any(ours == theirs - below for theirs in thresholds.values()):
        flags.append(
            {
                **base,
                "field": "thresholdTokens",
                "ours": ours,
                "billed": ours,
                "litellm": thresholds.get("litellm"),
                "modelsdev": thresholds.get("modelsdev"),
            }
        )
    billed = long_billed_rates(row, card)
    found = {name: entry["long_rates"] for name, entry in listed.items() if entry["long_rates"]}
    return flags + [
        {
            **base,
            "field": field,
            "ours": card["prices"][field],
            "billed": billed[field],
            "litellm": theirs.get("litellm"),
            "modelsdev": theirs.get("modelsdev"),
        }
        for field, theirs in _disagreements(billed, found)
    ]


def _checked_row(row: dict) -> dict:
    """A row as the report keeps it: its name, provider, pattern and rates, then its
    regionalPremium and longContext (see long_context) only when it has a readable one."""
    checked = {
        "modelName": row["modelName"],
        "provider": row["provider"],
        "matchPattern": row["matchPattern"],
        "prices": {field: _number(row["prices"].get(field)) for field in FIELDS},
    }
    premium = _number(row.get("regionalPremium"))
    if premium is not None:
        checked["regionalPremium"] = premium
    card = long_context(row)
    if card is not None:
        checked["longContext"] = card
    return checked


def build_report(
    rows: list[dict],
    litellm: dict,
    modelsdev: dict,
    *,
    date: str,
    hosted: dict[str, dict] | None = None,
    min_compared: int = MIN_COMPARED,
    reviewed: list[dict] | None = None,
) -> dict:
    """Compare every row by exact model ID, then every catalog model a row of its provider
    prices through its matchPattern. A rate is flagged only when every catalog that lists
    the model and has that rate disagrees with ours; a flag that copies a reviewed entry's
    model, field and rates moves to reviewed, with that entry's reason and PR. Then check
    the IDs each row should match, and the price file itself."""
    catalogs = {"litellm": litellm, "modelsdev": modelsdev}
    hosted = hosted or {}
    today = datetime.fromisoformat(date)
    flagged: list[dict] = []
    compared: list[str] = []
    no_match: list[str] = []
    unmapped: set[str] = set()
    for row in rows:
        provider, model = row["provider"], row["modelName"]
        if provider not in OUR_PROVIDERS:
            unmapped.add(provider)
            no_match.append(model)
            continue
        found = {
            name: index[(provider, model)]["rates"]
            for name, index in catalogs.items()
            if (provider, model) in index
        }
        if not found:
            no_match.append(model)
            continue
        compared.append(model)
        flagged += _flag_rates(row, provider, model, found, priced_as=None)
    if len(compared) < min_compared:
        raise CheckError(
            f"only {len(compared)} of {len(rows)} rows matched a catalog, below the floor of "
            f"{min_compared}; a catalog's model IDs or format may have changed"
        )
    flagged += find_shadowed(rows, catalogs, today)
    settled = {tuple(entry[key] for key in REVIEWED_MATCH): entry for entry in reviewed or []}
    kept, left_as_is = [], []
    for flag in flagged:
        entry = settled.get(tuple(flag[key] for key in REVIEWED_MATCH))
        if entry is None:
            kept.append(flag)
        else:
            left_as_is.append({**flag, "reason": entry["reason"], "pr": entry["pr"]})
    # Each row as it was checked, so --baseline can list a change no finding shows and
    # price an ID as the worker does.
    checked = {key: _checked_row(row) for row, key in zip(rows, row_keys(rows), strict=True)}
    return {
        "date": date,
        "status": "ok",
        "total": len(rows),
        "compared": len(compared),
        "flagged": kept,
        "reviewed": left_as_is,
        "unpriced_ids": find_unpriced_ids(rows, catalogs, hosted, today),
        "overlaps": find_overlaps(rows, catalogs, hosted, today),
        "row_problems": find_row_problems(rows),
        "missing": find_missing(rows, catalogs, today),
        "long_context": find_long_context(rows, catalogs),
        "dash_spellings": priced_dash_spellings(rows, catalogs, today),
        "host_rates": mispriced_host_ids(rows, catalogs, hosted, today),
        "compared_rows": compared,
        "no_match": no_match,
        "unmapped_providers": sorted(unmapped),
        "rows": checked,
    }
