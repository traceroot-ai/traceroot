import { describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Executor } from "../../executors/interface.js";
import { createTools } from "../index.js";
import {
  ToolBm25Index,
  createSearchToolsTool,
  SEARCH_TOOLS_TOOL_NAME,
} from "../bm25-search.js";
import { compactToolForChat } from "../compact-schema.js";

const buildAllTools = (): AgentTool<any>[] =>
  createTools({
    projectId: "p1",
    userId: "u1",
    workspaceId: "w1",
    agentSessionId: "s1",
    executor: {} as Executor,
  });

describe("ToolBm25Index & createSearchToolsTool", () => {
  it("ranks alert, dashboard, and evaluation tools accurately from natural language queries", () => {
    const index = new ToolBm25Index(buildAllTools());

    const alertHits = index.search("create latency threshold notification rule", { limit: 5 });
    expect(alertHits.map((h) => h.tool.name)).toContain("create_alert");

    const evalHits = index.search("dataset version evaluation run cases", { limit: 5 });
    expect(
      evalHits.some((h) => h.tool.name === "get_evaluation_run" || h.tool.name === "list_datasets"),
    ).toBe(true);
  });

  it("unlocks missing tools into activeTools and invokes onUnlock mid-turn", async () => {
    const allTools = buildAllTools();
    const activeTools = allTools.filter((t) => t.name === "list_traces");
    const unlockedLog: string[] = [];

    const searchTool = createSearchToolsTool(allTools, activeTools, (unlocked) => {
      unlockedLog.push(...unlocked.map((t) => t.name));
    });
    expect(searchTool.name).toBe(SEARCH_TOOLS_TOOL_NAME);

    const res = await searchTool.execute("tc-1", { query: "clone github repo pr", limit: 3 });
    expect((res.content[0] as { text: string }).text).toContain("Unlocked");
    expect(unlockedLog).toContain("git_clone");
    expect(activeTools.map((t) => t.name)).toContain("git_clone");
  });

  it("reports already-loaded matches instead of unlocking unrelated tools", async () => {
    const allTools = buildAllTools();
    const activeTools = allTools.filter(
      (t) => t.name === "list_datasets" || t.name === "get_dataset",
    );
    const unlockedLog: string[] = [];

    const searchTool = createSearchToolsTool(allTools, activeTools, (unlocked) => {
      unlockedLog.push(...unlocked.map((t) => t.name));
    });

    const res = await searchTool.execute("tc-2", { query: "list datasets", limit: 3 });
    const text = (res.content[0] as { text: string }).text;
    expect(text).toMatch(/already loaded/i);
    expect(text).toContain("list_datasets");
    expect(unlockedLog).not.toContain("update_alert");
  });
});

describe("compactToolForChat", () => {
  it("shrinks oversized tool schema descriptions while preserving property names and types", () => {
    const allTools = buildAllTools();
    const listTraces = allTools.find((t) => t.name === "list_traces")!;
    const rawSize = JSON.stringify({
      name: listTraces.name,
      description: listTraces.description,
      parameters: listTraces.parameters,
    }).length;

    const compacted = compactToolForChat(listTraces);
    const compactSize = JSON.stringify({
      name: compacted.name,
      description: compacted.description,
      parameters: compacted.parameters,
    }).length;

    expect(compactSize).toBeLessThan(rawSize);
    expect(
      Object.keys((compacted.parameters as { properties: Record<string, unknown> }).properties),
    ).toEqual(
      Object.keys((listTraces.parameters as { properties: Record<string, unknown> }).properties),
    );
  });
});
