import type { RegistryEntry } from "./types.js";

/** "list_traces" -> "List traces", a tool's human-readable label. */
export function humanizeName(name: string): string {
  const words = name.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Behavior hints a surface may pass on to its client (the MCP tool annotations). */
export interface ToolAnnotations {
  title: string;
  /** The tool changes nothing: a GET, or a POST the curation marks `readOnly`. */
  readOnlyHint: boolean;
  /** The tool deletes or otherwise destroys data (DELETE, or `approvalClass: "approval"`). */
  destructiveHint: boolean;
  /** The tool reaches beyond TraceRoot's own API. Always false. */
  openWorldHint: boolean;
}

/** A tool's behavior hints, derived from its name, method, policy and `readOnly` mark. */
export function toolAnnotations(
  entry: Pick<RegistryEntry, "name" | "method" | "policy" | "readOnly">,
): ToolAnnotations {
  return {
    title: humanizeName(entry.name),
    readOnlyHint: entry.method === "get" || entry.readOnly === true,
    destructiveHint: entry.method === "delete" || entry.policy?.approvalClass === "approval",
    openWorldHint: false,
  };
}
