/**
 * Pure rules for external (https) image and video URLs in span I/O.
 *
 * Classification never touches the network: a value qualifies from its own text
 * (its pathname extension) or from a type the enclosing content block declares.
 * Kept free of React so the rules can be unit-tested without a DOM.
 */

export type ExternalMediaKind = "image" | "video";

export type ExternalMedia = {
  /** The original string, query string included, used verbatim as the load URL. */
  url: string;
  kind: ExternalMediaKind;
  /** Short label for the panel header, e.g. "PNG". */
  format: string;
};

/** One step from the root of a span's I/O: an object key or an array index. */
export type PathSegment = string | number;

const EXTENSIONS: Record<string, { kind: ExternalMediaKind; format: string }> = {
  png: { kind: "image", format: "PNG" },
  jpg: { kind: "image", format: "JPEG" },
  jpeg: { kind: "image", format: "JPEG" },
  webp: { kind: "image", format: "WEBP" },
  mp4: { kind: "video", format: "MP4" },
  webm: { kind: "video", format: "WEBM" },
};

const HTTPS_PREFIX = /^https:\/\//i;

/** A value longer than this is never treated as a media URL (bounds the work on large blobs). */
const MAX_URL_LENGTH = 8192;

/**
 * Returns the media a whole string refers to, or null.
 *
 * Only an https URL qualifies. The type comes from `declaredKind` (a recognised
 * content block such as `input_image`) or else from the pathname extension; a
 * field name never decides it.
 */
export function classifyExternalMedia(
  value: string,
  declaredKind?: ExternalMediaKind,
): ExternalMedia | null {
  // Cheap prefix test first: this runs for every string leaf of a large payload.
  if (value.length > MAX_URL_LENGTH || !HTTPS_PREFIX.test(value)) return null;
  if (/\s/.test(value)) return null;

  let pathname: string;
  try {
    const parsed = new URL(value);
    // Credentials in a URL are never part of a media link an agent should record.
    if (parsed.protocol !== "https:" || !parsed.hostname) return null;
    if (parsed.username || parsed.password) return null;
    pathname = parsed.pathname;
  } catch {
    return null;
  }

  const ext = /\.([a-z0-9]+)$/i.exec(pathname)?.[1].toLowerCase();
  // Own properties only: "constructor" or "toString" must not look like an extension.
  if (ext && Object.prototype.hasOwnProperty.call(EXTENSIONS, ext)) {
    return { url: value, ...EXTENSIONS[ext] };
  }
  // A declared type covers a URL with no extension; it does not widen the supported formats.
  if (declaredKind && !/\.[^/]*$/.test(pathname)) {
    return { url: value, kind: declaredKind, format: declaredKind.toUpperCase() };
  }
  return null;
}

/** MIME types a declared kind may name; a block naming any other type is left untyped. */
const MIME_TYPES: Record<string, ExternalMediaKind> = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "video/mp4": "video",
  "video/webm": "video",
};

/**
 * The media kind a recognised content block declares for one of its fields, or
 * undefined. Anything else is untyped. Covers:
 *
 * - OpenAI: `{type: "input_image" | "image_url" | "image", image_url}`, where the
 *   value is the URL string or an object whose `url` is the URL;
 * - Anthropic: `{type: "image", source: {type: "url", url}}`;
 * - OpenTelemetry GenAI semantic conventions (`gen_ai.input.messages` and
 *   `gen_ai.output.messages` parts): `{type: "uri", modality, mime_type?, uri}`.
 *
 * When the field holds an object, the caller passes the kind down to its `url` key.
 */
export function declaredKindForField(
  parent: Record<string, unknown>,
  key: string,
): ExternalMediaKind | undefined {
  const type = parent["type"];
  if (typeof type !== "string") return undefined;
  if ((type === "input_image" || type === "image_url" || type === "image") && key === "image_url") {
    return "image";
  }
  if (type === "image" && key === "source" && isUrlSource(parent["source"])) {
    return "image";
  }
  if (type === "uri" && key === "uri") {
    return uriPartKind(parent);
  }
  return undefined;
}

function isUrlSource(source: unknown): boolean {
  return (
    typeof source === "object" &&
    source !== null &&
    !Array.isArray(source) &&
    (source as Record<string, unknown>)["type"] === "url"
  );
}

/**
 * The kind a GenAI semconv `uri` part declares through its `modality`. A
 * `mime_type`, when given, must be a supported format of that modality, so a
 * declared type never widens the formats an extension would allow.
 */
function uriPartKind(part: Record<string, unknown>): ExternalMediaKind | undefined {
  const modality = part["modality"];
  if (modality !== "image" && modality !== "video") return undefined;
  const mimeType = part["mime_type"];
  if (mimeType === undefined || mimeType === null) return modality;
  if (typeof mimeType !== "string") return undefined;
  // Parameters such as "; codecs=..." do not change the format.
  const essence = mimeType.split(";")[0]!.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_TYPES, essence) &&
    MIME_TYPES[essence] === modality
    ? modality
    : undefined;
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** `steps[0].frame` style label for a field; keys that are not identifiers are bracketed. */
export function formatFieldPath(path: readonly PathSegment[]): string {
  return path
    .map((segment, index) => {
      if (typeof segment === "number") return `[${segment}]`;
      if (IDENTIFIER.test(segment)) return index === 0 ? segment : `.${segment}`;
      return `[${JSON.stringify(segment)}]`;
    })
    .join("");
}
