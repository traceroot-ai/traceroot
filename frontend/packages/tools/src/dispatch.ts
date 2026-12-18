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

export function fillPath(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{([^{}]+)\}/g, (_match, name: string) => {
    const value = args[name];
    if (value === undefined || value === null || value === "") {
      throw new Error(`Missing or empty path parameter "${name}" for path template "${template}"`);
    }
    return encodeURIComponent(String(value));
  });
}

export interface DispatchOptions {
  pathOverride?: string;
  signal?: AbortSignal;
}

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
