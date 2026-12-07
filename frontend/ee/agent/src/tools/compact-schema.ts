import type { AgentTool } from "@earendil-works/pi-agent-core";

function truncateProse(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  const firstBreak = singleLine.search(/\.\s/);
  if (firstBreak > 20 && firstBreak + 1 <= maxChars) {
    return singleLine.slice(0, firstBreak + 1);
  }
  return `${singleLine.slice(0, maxChars - 1)}…`;
}

function compactSchemaNode(node: unknown, depth = 0): unknown {
  if (!node || typeof node !== "object" || Array.isArray(node) || depth > 5) {
    return node;
  }
  const obj = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (key === "description" && typeof val === "string") {
      out[key] = truncateProse(val, depth === 0 ? 180 : 90);
    } else if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
      const nextProps: Record<string, unknown> = {};
      for (const [pKey, pVal] of Object.entries(val as Record<string, unknown>)) {
        nextProps[pKey] = compactSchemaNode(pVal, depth + 1);
      }
      out[key] = nextProps;
    } else if (key === "items" && val && typeof val === "object") {
      out[key] = compactSchemaNode(val, depth + 1);
    } else if ((key === "anyOf" || key === "oneOf") && Array.isArray(val)) {
      out[key] = val.map((item) => compactSchemaNode(item, depth + 1));
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Return a shallow copy of `tool` with concise descriptions for LLM prompt efficiency
 * while preserving every parameter name, type, required array, enum, and executor.
 */
export function compactToolForChat(tool: AgentTool<any>): AgentTool<any> {
  return {
    ...tool,
    description: truncateProse(tool.description, 220),
    parameters: compactSchemaNode(tool.parameters, 0) as AgentTool<any>["parameters"],
  };
}
