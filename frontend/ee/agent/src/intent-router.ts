import type { AgentTool } from "@earendil-works/pi-agent-core";
import { SEARCH_TOOLS_TOOL_NAME, ToolBm25Index } from "./tools/bm25-search.js";

export type PromptDomain =
  | "traces_sandbox"
  | "detectors"
  | "dashboards"
  | "alerts"
  | "datasets_evals"
  | "writes"
  | "github";

export type QueryIntent = "simple_qa" | "trace_debug" | "domain_query";

export interface TurnRoutingPlan {
  intent: QueryIntent;
  tools: AgentTool<any>[];
  domains: Set<PromptDomain>;
}

const GREETING_ONLY =
  /^\s*(?:hi+|hey+|hello+|yo+|hola|good\s+(?:morning|afternoon|evening)|thanks?(?:\s+you)?|ok(?:ay)?|cool|great|test(?:ing)?)[!?.]*\s*$/i;

const CONCEPTUAL_QUESTION =
  /^\s*(?:what\s+(?:is|are)|how\s+(?:does|do|can|to)|explain|define|tell\s+me\s+about|why\s+use)\b/i;

const TELEMETRY_OR_ACTION_SIGNAL =
  /\b(?:trace_id|session_id|detector_id|dashboard_id|widget_id|alert_id|dataset|evaluation|finding|recent|latest|today|yesterday|last\s+\d+|list|show|fetch|find|search|create|update|edit|delete|remove|pause|resume|clone|download|inspect|debug|why\s+did|failed|failing|errors?|exceptions?|broken|slow|latency|cost|tokens?|[a-f0-9]{16,32})\b/i;

const TRACE_DEBUG_SIGNAL =
  /\b(?:trace|span|session|error|fail|exception|bug|slow|latency|timeout|rca|finding|download|logs?|grep|bash|json)\b/i;

const GITHUB_SIGNAL = /\b(?:github|repo|repository|commit|branch|pr|pull\s+request|source\s+code|git)\b/i;

const ACTION_OR_DOMAIN_EXTRA_SIGNAL =
  /\b(?:detector|model|template|dashboard|widget|chart|graph|alert|threshold|notify|dataset|eval|evaluation|create|add|update|edit|delete|remove|pause|resume)\b/i;

const TRACE_CORE_NAMES = [
  "list_traces",
  "list_sessions",
  "get_session",
  "get_finding_by_trace",
  "list_findings",
  "download_traces",
  "bash",
  "read",
];

const GENERAL_CORE_NAMES = ["list_traces", "get_session", "get_finding_by_trace"];

/** Map the actually-attached tools to minimal required system prompt sections. */
export function inferDomainsFromTools(tools: readonly AgentTool<any>[]): Set<PromptDomain> {
  const domains = new Set<PromptDomain>();
  for (const tool of tools) {
    const n = tool.name;
    if (
      n === "list_traces" ||
      n === "list_sessions" ||
      n === "get_session" ||
      n === "download_traces" ||
      n === "download_session" ||
      n === "bash" ||
      n === "read" ||
      n === "write"
    ) {
      domains.add("traces_sandbox");
    }
    if (
      n.includes("detector") ||
      n.includes("finding")
    ) {
      domains.add("detectors");
    }
    if (n.includes("dashboard") || n.includes("widget")) {
      domains.add("dashboards");
    }
    if (n.includes("alert")) {
      domains.add("alerts");
    }
    if (n.includes("dataset") || n.includes("evaluation")) {
      domains.add("datasets_evals");
    }
    if (
      n.startsWith("create_") ||
      n.startsWith("update_") ||
      n.startsWith("delete_") ||
      n === "set_alert_status"
    ) {
      domains.add("writes");
    }
    if (n === "check_github_access" || n === "git_clone") {
      domains.add("github");
    }
  }
  return domains;
}

function classifyIntent(
  message: string,
  context: { traceId?: string; traceSessionId?: string },
): QueryIntent {
  const trimmed = message.trim();
  if (!context.traceId && !context.traceSessionId) {
    if (GREETING_ONLY.test(trimmed)) {
      return "simple_qa";
    }
    if (CONCEPTUAL_QUESTION.test(trimmed) && !TELEMETRY_OR_ACTION_SIGNAL.test(trimmed)) {
      return "simple_qa";
    }
  }

  if (context.traceId || context.traceSessionId) {
    return "trace_debug";
  }

  // Prefer trace_debug unless query points strongly to dashboards, alerts, datasets, or writes.
  const nonTraceDomainSignal =
    /\b(?:dashboard|widget|chart|graph|plot|alert|threshold|notify|dataset|eval|evaluation|create|update|delete|edit|pause|resume)\b/i;
  if (TRACE_DEBUG_SIGNAL.test(trimmed) && !nonTraceDomainSignal.test(trimmed)) {
    return "trace_debug";
  }

  return "domain_query";
}

/**
 * Deterministically select a minimal toolset and matching prompt domains for one turn.
 * `searchTool` is always attached when provided so the agent can unlock extra tools mid-turn.
 */
export function routeTurnTools(params: {
  message: string;
  allTools: readonly AgentTool<any>[];
  searchTool?: AgentTool<any>;
  traceId?: string;
  traceSessionId?: string;
  bm25TopK?: number;
}): TurnRoutingPlan {
  const { message, allTools, searchTool, traceId, traceSessionId, bm25TopK = 6 } = params;
  const intent = classifyIntent(message, { traceId, traceSessionId });
  const byName = new Map(allTools.map((t) => [t.name, t]));
  const selected: AgentTool<any>[] = [];
  const added = new Set<string>();

  const pushIfExists = (name: string) => {
    const tool = byName.get(name);
    if (tool && !added.has(tool.name)) {
      added.add(tool.name);
      selected.push(tool);
    }
  };

  if (intent === "simple_qa") {
    if (searchTool && !added.has(searchTool.name)) {
      selected.push(searchTool);
    }
    return { intent, tools: selected, domains: new Set() };
  }

  if (intent === "trace_debug") {
    for (const name of TRACE_CORE_NAMES) pushIfExists(name);
    if (traceSessionId) pushIfExists("download_session");
    if (GITHUB_SIGNAL.test(message)) {
      pushIfExists("check_github_access");
      pushIfExists("git_clone");
    }
    if (ACTION_OR_DOMAIN_EXTRA_SIGNAL.test(message)) {
      const extraMatches = new ToolBm25Index(allTools).search(message, {
        limit: 3,
        exclude: added,
      });
      for (const match of extraMatches) {
        added.add(match.tool.name);
        selected.push(match.tool);
      }
    }
  } else {
    for (const name of GENERAL_CORE_NAMES) pushIfExists(name);
    const bm25Matches = new ToolBm25Index(allTools).search(message, {
      limit: bm25TopK,
      exclude: added,
    });
    for (const match of bm25Matches) {
      added.add(match.tool.name);
      selected.push(match.tool);
    }
  }

  if (searchTool && !added.has(searchTool.name) && searchTool.name === SEARCH_TOOLS_TOOL_NAME) {
    selected.push(searchTool);
  }

  return {
    intent,
    tools: selected,
    domains: inferDomainsFromTools(selected),
  };
}
