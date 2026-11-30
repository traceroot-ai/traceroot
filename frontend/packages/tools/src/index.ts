// The package's entire public surface: `exports` maps only this entry point,
// so consumers get exactly these names. REGISTRY is the generated tool data,
// dispatch/client the engine, pi/internal the per-surface adapters —
// everything not re-exported here is private implementation detail.
export type { InputSchema, ParamSchema, RegistryEntry, ToolMethod, ToolPolicy } from "./types.js";
export { humanizeName, toolAnnotations, type ToolAnnotations } from "./annotations.js";
export { callArgs, visibleSchema, type TextContent } from "./adapter.js";
export { generateRegistry, type OpenApiDocument } from "./generate.js";
export { REGISTRY } from "./registry.generated.js";
export { ApiClient, ApiError, bearerAuth, internalAuth, type ApiClientOptions } from "./client.js";
export { dispatch, fillPath, type DispatchOptions } from "./dispatch.js";
export {
  toPiAgentTool,
  type PiAgentTool,
  type PiToolResult,
  type PiToolResultContent,
  type ToPiAgentToolOptions,
} from "./pi.js";
export { INTERNAL_BINDINGS, INTERNAL_WRITE_BINDINGS } from "./internal.js";
export {
  DEFAULT_MAX_RESULT_CHARS,
  toMcpTool,
  type McpCallReport,
  type McpErrorKind,
  type McpTool,
  type McpToolResult,
  type ResultNotes,
  type McpToolResultContent,
  type ToMcpToolOptions,
} from "./mcp.js";
