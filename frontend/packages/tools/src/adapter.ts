// What every model-facing adapter of a registry entry does the same way: the
// schema it shows and the args it dispatches with.
import { stripOversizedNumericBounds } from "./sanitize.js";
import type { InputSchema, RegistryEntry } from "./types.js";

/** One text block of a tool result. */
export interface TextContent {
  type: "text";
  text: string;
}

/**
 * The entry's input schema as a model sees it: `hidden` params gone from the
 * properties and the required list, oversized numeric bounds stripped.
 */
export function visibleSchema(entry: RegistryEntry, hidden: ReadonlySet<string>): InputSchema {
  const properties: InputSchema["properties"] = {};
  for (const [name, schema] of Object.entries(entry.inputSchema.properties)) {
    if (!hidden.has(name)) {
      // Generated entries are already clean; this also covers hand-authored ones.
      properties[name] = stripOversizedNumericBounds(schema);
    }
  }
  return {
    type: "object",
    properties,
    required: entry.inputSchema.required.filter((name) => !hidden.has(name)),
    additionalProperties: false,
  };
}

/**
 * The args a call dispatches with: the caller's values over `defaults`, with
 * every `hidden` param dropped whoever supplied it (the schema says it does not
 * exist), then `fixed` over everything. A value sent as undefined counts as
 * omitted. `defaults` sees only the caller's visible args.
 */
export function callArgs(
  raw: Readonly<Record<string, unknown>>,
  hidden: ReadonlySet<string>,
  defaults: (supplied: Readonly<Record<string, unknown>>) => Record<string, unknown> = () => ({}),
  fixed: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  const visible = (args: Readonly<Record<string, unknown>>) =>
    Object.fromEntries(
      Object.entries(args).filter(([name, value]) => value !== undefined && !hidden.has(name)),
    );
  const supplied = visible(raw);
  return { ...visible({ ...defaults(supplied), ...supplied }), ...fixed };
}
