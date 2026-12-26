import { decodeKeepingDigits, writeJson } from "@/lib/eval/json-value";
import type { TraceListItem } from "@/types/api";

/** The whole `traceroot.` namespace is ours, not the user's; storage strips it too. */
const INTERNAL_METADATA_PREFIX = "traceroot.";

export interface MetadataEntry {
  key: string;
  /** Display text. Structured values are rendered as JSON and are not filterable. */
  value: string;
  /** The value as parsed, so round-tripping to JSON reproduces the source exactly. */
  rawValue: unknown;
  isFilterable: boolean;
}

type MetadataSource = string | Record<string, unknown> | null | undefined;

// Only a string is the stored text verbatim. Re-serializing a structured value here produces
// text that will not match what is stored, so it renders readably but is not filterable.
function displayMetadataValue(value: unknown): { value: string; isFilterable: boolean } {
  if (typeof value === "string") return { value, isFilterable: true };
  try {
    const serialized = JSON.stringify(value);
    return { value: serialized ?? "", isFilterable: false };
  } catch {
    return { value: String(value), isFilterable: false };
  }
}

export function parseMetadataEntries(source: MetadataSource): MetadataEntry[] {
  if (!source) return [];
  let parsed: unknown = source;
  if (typeof source === "string") {
    try {
      parsed = JSON.parse(source);
    } catch {
      return [];
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  return Object.entries(parsed as Record<string, unknown>)
    .filter(([key]) => !key.startsWith(INTERNAL_METADATA_PREFIX))
    .map(([key, value]) => ({ key, rawValue: value, ...displayMetadataValue(value) }));
}

export function unstructuredMetadataText(source: MetadataSource): string | null {
  if (typeof source !== "string" || source.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(source);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? null : source;
  } catch {
    return source;
  }
}

// Serializes rawValue, not the display text: a number displays as "0.9" but must copy back
// as 0.9, and stringifying the display text would quote every value in the document.
export function stringifyMetadataEntries(entries: readonly MetadataEntry[]): string {
  return JSON.stringify(Object.fromEntries(entries.map((e) => [e.key, e.rawValue])), null, 2);
}

export function traceMetadataEntries(trace: TraceListItem): MetadataEntry[] {
  return parseMetadataEntries(trace.metadata_map);
}

/** The keys a trace's span list carries in place of each span's stored metadata. */
const SPAN_PATH_KEYS = new Set(["traceroot.span.path", "traceroot.span.ids_path"]);

/**
 * True when a span's metadata is only the SDK's span path, as a trace's span list carries
 * it: a stand-in from which the stored value can't be told, since that is fetched per span.
 */
export function isPathOnlyMetadata(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const keys = Object.keys(JSON.parse(raw) ?? {});
    return keys.length > 0 && keys.every((k) => SPAN_PATH_KEYS.has(k));
  } catch {
    return false;
  }
}

/** Set by an SDK whose redaction function ran on this span before export. */
const REDACTED_ATTRIBUTE = "traceroot.redacted";

/**
 * Drop internal `traceroot.span.*` keys and the redaction marker (shown as a header chip) so
 * the Metadata panel shows only user metadata. Not the whole `traceroot.` namespace: SDK
 * helpers record user-set values such as `traceroot.llm.model_parameters` here too.
 */
export function splitInternalMetadata(raw: string | null | undefined): {
  metadata: string | null;
  redacted: boolean;
} {
  if (!raw) return { metadata: raw ?? null, redacted: false };
  try {
    const { value: parsed, mark } = decodeKeepingDigits(raw);
    // Only an object has keys to drop; any other JSON value is shown as stored.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { metadata: raw, redacted: false };
    }
    const filtered = Object.fromEntries(
      Object.entries(parsed).filter(
        ([k]) => !k.startsWith("traceroot.span.") && k !== REDACTED_ATTRIBUTE,
      ),
    );
    const redacted = (parsed as Record<string, unknown>)[REDACTED_ATTRIBUTE] === true;
    return { metadata: writeJson(filtered, mark), redacted };
  } catch {
    return { metadata: raw, redacted: false };
  }
}
