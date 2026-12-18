import type { ApiClient } from "./client.js";
import type { ParamSchema, RegistryEntry } from "./types.js";

const SCALAR_TYPES = new Set(["string", "number", "integer", "boolean"]);

function isScalarArraySchema(propSchema: ParamSchema | undefined): boolean {
  if (propSchema?.type !== "array") return false;
  const items = propSchema.items;
  return (
    typeof items === "object" &&
    items !== null &&
    "type" in items &&
    typeof items.type === "string" &&
    SCALAR_TYPES.has(items.type)
  );
}

/** Substitute `{param}` placeholders in a path template with URI-encoded arg values. */
export function fillPath(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{([^{}]+)\}/g, (_match, name: string) => {
    const value = args[name];
    // Reject empty segments so paths like `/traces/` don't redirect to list routes.
    if (value === undefined || value === null || value === "") {
      throw new Error(`Missing or empty path parameter "${name}" for path template "${template}"`);
    }
    return encodeURIComponent(String(value));
  });
}

export interface DispatchOptions {
  /** Alternative path template (extra path params beyond the schema are read from args). */
  pathOverride?: string;
  signal?: AbortSignal;
}

/**
 * Call a registry entry through `client`: fill path params, route `bodyParams` into
 * the JSON body, send remaining schema params as query params (scalar arrays as
 * repeated keys, other objects JSON-serialized, null/undefined dropped), ignore unknowns.
 */
export async function dispatch(
  entry: RegistryEntry,
  args: Record<string, unknown>,
  client: ApiClient,
  options: DispatchOptions = {},
): Promise<unknown> {
  const template = options.pathOverride ?? entry.path;
  const path = fillPath(template, args);
  const pathParams = new Set([...template.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]));
  const bodyParams = new Set(entry.bodyParams ?? []);

  const query: Record<string, string | string[]> = {};
  for (const [name, propSchema] of Object.entries(entry.inputSchema.properties)) {
    if (pathParams.has(name) || bodyParams.has(name)) {
      continue;
    }
    const value = args[name];
    if (value === undefined || value === null) {
      continue;
    }
    if (Array.isArray(value) && isScalarArraySchema(propSchema)) {
      query[name] = value.map(String);
    } else {
      query[name] = typeof value === "object" ? JSON.stringify(value) : String(value);
    }
  }

  if (bodyParams.size === 0) {
    return client.request(entry.method, path, { params: query, signal: options.signal });
  }

  // PATCH forwards explicit null to clear fields; POST drops null alongside undefined.
  const forwardNull = entry.method === "patch";
  const body: Record<string, unknown> = {};
  for (const name of bodyParams) {
    const value = args[name];
    if (value === undefined || (value === null && !forwardNull)) {
      continue;
    }
    body[name] = value;
  }

  return client.request(entry.method, path, { params: query, body, signal: options.signal });
}
