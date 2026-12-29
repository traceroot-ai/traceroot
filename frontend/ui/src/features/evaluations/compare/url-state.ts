/**
 * The comparison page's URL, which holds everything needed to land on the same view
 * again: the runs and baseline, the table's search, filters and sort, and the case open
 * in the trace panel with its two runs.
 *
 *   ?runs=<id,id,…>&baseline=<id>&q=<search>
 *    &f=<kind>:<scorer|any>:<run id|any>      (once per filter)
 *    &sort=regression:<scorer>:<run id>
 *    &case=<case token>&pair=<baseline id>,<candidate id>
 *
 * A filter's or sort's scorer and run are percent-encoded on their own, so a scorer name
 * with a colon survives; one written by hand is split on its first and last colon. A
 * scorer named `any` is written `%61ny`, so it never reads as any scorer.
 * Anything that can't be read is dropped, and parameters this page doesn't own are kept.
 */
import {
  BASELINE_ORDER,
  isFilterKind,
  sameFilter,
  type CaseFilter,
  type CaseSort,
} from "./filters";

export interface CompareUrlState {
  runs: string[];
  baseline: string | null;
  /** The table's search. */
  q: string;
  filters: CaseFilter[];
  sort: CaseSort;
  /** The case open in the trace panel, by its URL token. */
  case: string | null;
  /** The trace panel's two runs, `[baseline, candidate]`. */
  pair: [string, string] | null;
}

const OWNED = new Set(["runs", "baseline", "q", "f", "sort", "case", "pair"]);

/** The ids in a comma list, each once (a run listed twice is still one run). */
const ids = (text: string | null) => [
  ...new Set(
    (text ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];

/** `kind:scorer:run`, split on the first and last colon, scorer and run decoded (null for
 *  any scorer); null unless all three parts are there. */
function readTriple(text: string): [string, string | null, string] | null {
  const first = text.indexOf(":");
  const last = text.lastIndexOf(":");
  if (first <= 0 || last <= first + 1 || last === text.length - 1) return null;
  const scorer = text.slice(first + 1, last);
  try {
    return [
      text.slice(0, first),
      scorer === "any" ? null : decodeURIComponent(scorer),
      decodeURIComponent(text.slice(last + 1)),
    ];
  } catch {
    return null;
  }
}

/** Any scorer as `any`, and a scorer of that name with its first letter encoded. */
const writeScorer = (scorer: string | null) =>
  scorer === null ? "any" : scorer === "any" ? "%61ny" : encodeURIComponent(scorer);

const writeTriple = (head: string, scorer: string | null, runId: string) =>
  `${head}:${writeScorer(scorer)}:${encodeURIComponent(runId)}`;

function readFilter(text: string): CaseFilter | null {
  const parts = readTriple(text);
  if (!parts || !isFilterKind(parts[0])) return null;
  // Whether a run has the case doesn't depend on a scorer.
  return { kind: parts[0], scorer: parts[0] === "unmatched" ? null : parts[1], runId: parts[2] };
}

function readSort(text: string | null): CaseSort {
  const parts = text ? readTriple(text) : null;
  if (!parts || parts[0] !== "regression" || parts[1] === null || parts[2] === "any") {
    return BASELINE_ORDER;
  }
  return { kind: "regression", scorer: parts[1], runId: parts[2] };
}

export function parseCompareUrl(params: URLSearchParams): CompareUrlState {
  const filters: CaseFilter[] = [];
  for (const text of params.getAll("f")) {
    const filter = readFilter(text);
    if (filter && !filters.some((f) => sameFilter(f, filter))) filters.push(filter);
  }
  const pair = (params.get("pair") ?? "").split(",").map((s) => s.trim());
  return {
    runs: ids(params.get("runs")),
    baseline: params.get("baseline") || null,
    q: params.get("q") ?? "",
    filters,
    sort: readSort(params.get("sort")),
    case: params.get("case") || null,
    pair: pair.length === 2 && pair.every(Boolean) ? [pair[0], pair[1]] : null,
  };
}

// Colons and commas are fine in a query and keep the URL readable; the parts of a filter
// that need them encoded already are.
const encodeValue = (value: string) =>
  encodeURIComponent(value).replace(/%3A/gi, ":").replace(/%2C/gi, ",");

/** The query string for `state`, without the `?`: empty for the default view. The
 *  parameters of `current` this page doesn't own follow, in their order. */
export function serializeCompareUrl(state: CompareUrlState, current?: URLSearchParams): string {
  const entries: [string, string][] = [];
  if (state.runs.length) entries.push(["runs", state.runs.join(",")]);
  if (state.baseline) entries.push(["baseline", state.baseline]);
  const q = state.q.trim();
  if (q) entries.push(["q", q]);
  for (const f of state.filters) entries.push(["f", writeTriple(f.kind, f.scorer, f.runId)]);
  if (state.sort.kind === "regression") {
    entries.push(["sort", writeTriple("regression", state.sort.scorer, state.sort.runId)]);
  }
  if (state.case) entries.push(["case", state.case]);
  if (state.pair) entries.push(["pair", state.pair.join(",")]);
  current?.forEach((value, key) => {
    if (!OWNED.has(key)) entries.push([key, value]);
  });
  return entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeValue(v)}`).join("&");
}
