import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";

const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "to",
  "of",
  "in",
  "for",
  "on",
  "with",
  "and",
  "or",
  "is",
  "are",
  "be",
  "by",
  "as",
  "at",
  "it",
  "this",
  "that",
  "from",
  "into",
  "can",
  "use",
  "me",
  "my",
  "we",
  "our",
  "you",
  "your",
  "what",
  "which",
  "how",
  "show",
  "get",
]);

/** Extra domain synonyms appended per tool name to improve natural-language recall. */
const TOOL_SYNONYM_TAGS: Array<[RegExp, string]> = [
  [/widget|dashboard/, "chart graph metric latency p95 p99 cost tokens breakdown plot query"],
  [/^create_|^update_|^delete_|^set_alert/, "modify edit configure change setup add remove"],
  [/alert/, "threshold notify notification page paging slack trigger breach"],
  [/detector|finding/, "rule rca root cause failure safety hallucination error bug"],
  [/dataset|evaluation/, "eval benchmark scorer score version accuracy case test"],
  [/git|github/, "repo repository branch commit pull request pr source code"],
  [/bash|read|write|download/, "file jsonl spans inspect grep jq workspace shell sandbox"],
  [/trace|session/, "span telemetry latency duration status error user"],
];

function stemToken(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

export function tokenizeForBm25(text: string): string[] {
  const splitCamel = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const raw = splitCamel.toLowerCase().split(/[^a-z0-9]+/);
  const tokens: string[] = [];
  for (const part of raw) {
    if (part.length < 2 || STOPWORDS.has(part)) continue;
    tokens.push(stemToken(part));
  }
  return tokens;
}

interface IndexedTool {
  tool: AgentTool<any>;
  tf: Map<string, number>;
  length: number;
}

function buildToolDocumentText(tool: AgentTool<any>): string {
  const props =
    tool.parameters &&
    typeof tool.parameters === "object" &&
    "properties" in tool.parameters &&
    tool.parameters.properties &&
    typeof tool.parameters.properties === "object"
      ? Object.keys(tool.parameters.properties as Record<string, unknown>).join(" ")
      : "";
  const extraTags = TOOL_SYNONYM_TAGS.filter(([re]) => re.test(tool.name))
    .map(([, tags]) => tags)
    .join(" ");
  // Weight tool name tokens strongly so explicit tool references rank first.
  return `${tool.name} ${tool.name} ${tool.name} ${tool.description} ${props} ${extraTags}`;
}

/**
 * In-memory Okapi BM25 retriever over agent tool schemas.
 * Enables turning a 42-tool registry into a tiny always-on set plus query-matched tools.
 */
export class ToolBm25Index {
  private readonly docs: IndexedTool[] = [];
  private readonly df = new Map<string, number>();
  private readonly avgDocLen: number;
  private readonly k1 = 1.5;
  private readonly b = 0.75;

  constructor(tools: readonly AgentTool<any>[]) {
    let totalLen = 0;
    for (const tool of tools) {
      const tokens = tokenizeForBm25(buildToolDocumentText(tool));
      const tf = new Map<string, number>();
      const seen = new Set<string>();
      for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
        if (!seen.has(tok)) {
          seen.add(tok);
          this.df.set(tok, (this.df.get(tok) ?? 0) + 1);
        }
      }
      this.docs.push({ tool, tf, length: tokens.length });
      totalLen += tokens.length;
    }
    this.avgDocLen = this.docs.length > 0 ? totalLen / this.docs.length : 1;
  }

  search(
    query: string,
    opts?: { limit?: number; exclude?: ReadonlySet<string> },
  ): Array<{ tool: AgentTool<any>; score: number }> {
    const queryTokens = tokenizeForBm25(query);
    if (queryTokens.length === 0 || this.docs.length === 0) return [];

    const limit = opts?.limit ?? 6;
    const exclude = opts?.exclude;
    const n = this.docs.length;
    const scored: Array<{ tool: AgentTool<any>; score: number }> = [];

    for (const doc of this.docs) {
      if (exclude?.has(doc.tool.name)) continue;
      let score = 0;
      for (const q of queryTokens) {
        const tf = doc.tf.get(q) ?? 0;
        if (tf === 0) continue;
        const df = this.df.get(q) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        const norm = tf + this.k1 * (1 - this.b + this.b * (doc.length / this.avgDocLen));
        score += idf * ((tf * (this.k1 + 1)) / norm);
      }
      if (score > 0) {
        scored.push({ tool: doc.tool, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }
}

const searchToolsParams = Type.Object({
  query: Type.String({
    description:
      "Keywords describing the needed capability (e.g. 'create dashboard widget', 'alert rules', 'github clone', 'dataset evaluation run').",
  }),
  limit: Type.Optional(
    Type.Number({
      description: "Maximum tools to unlock (1-10, default 6).",
    }),
  ),
});

export const SEARCH_TOOLS_TOOL_NAME = "search_tools";

/**
 * Creates a dynamic tool-discovery meta-tool backed by BM25. When invoked mid-turn,
 * newly discovered tools are appended to `activeTools` and forwarded to `onUnlock`
 * so the model can call them on the next ReAct step.
 */
export function createSearchToolsTool(
  allTools: readonly AgentTool<any>[],
  activeTools: AgentTool<any>[],
  onUnlock?: (unlocked: AgentTool<any>[]) => void,
): AgentTool<any> {
  const index = new ToolBm25Index(allTools);

  return {
    name: SEARCH_TOOLS_TOOL_NAME,
    label: "Search tools",
    description:
      "Discover and unlock specialized traceroot tools not currently loaded (dashboards, widgets, alerts, detectors, datasets, evaluations, GitHub, write actions). Call this whenever you need a capability outside your current tools.",
    parameters: searchToolsParams,
    execute: async (
      _id: string,
      rawParams: unknown,
    ): Promise<AgentToolResult<undefined>> => {
      const { query, limit: rawLimit } = rawParams as Static<typeof searchToolsParams>;
      const limit = Math.max(1, Math.min(10, Math.floor(rawLimit ?? 6)));
      const loaded = new Set(activeTools.map((t) => t.name));
      const allMatches = index.search(query, { limit: Math.max(limit, 8) });
      const alreadyLoaded = allMatches
        .filter((m) => loaded.has(m.tool.name) && m.score >= 1.0)
        .map((m) => m.tool.name);
      const matches = allMatches
        .filter((m) => !loaded.has(m.tool.name) && m.score >= 1.5)
        .slice(0, limit);

      if (matches.length === 0) {
        const remaining = allTools
          .filter((t) => !loaded.has(t.name))
          .map((t) => t.name);
        const alreadyNote =
          alreadyLoaded.length > 0
            ? `Matching tool(s) already loaded and ready to call directly: ${alreadyLoaded.join(", ")}. `
            : "";
        return {
          content: [
            {
              type: "text",
              text:
                remaining.length === 0
                  ? `${alreadyNote}All tools are already loaded.`
                  : `${alreadyNote}No additional unloaded tools matched "${query}". Remaining unloaded tools: ${remaining.join(", ")}.`,
            },
          ],
          details: undefined,
        };
      }

      const unlocked = matches.map((m) => m.tool);
      for (const tool of unlocked) {
        activeTools.push(tool);
      }
      onUnlock?.(unlocked);

      const summary = unlocked
        .map((t) => `- ${t.name}: ${t.description.split("\n")[0]?.slice(0, 140)}`)
        .join("\n");
      const alreadyNote =
        alreadyLoaded.length > 0
          ? `Already loaded: ${alreadyLoaded.join(", ")}.\n`
          : "";
      return {
        content: [
          {
            type: "text",
            text: `${alreadyNote}Unlocked ${unlocked.length} tool(s) for immediate use:\n${summary}`,
          },
        ],
        details: undefined,
      };
    },
  };
}
