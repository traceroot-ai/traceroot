import { describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Executor } from "../executors/interface.js";
import { createTools } from "../tools/index.js";
import { routeTurnTools } from "../intent-router.js";

const fakeAllTools = (): AgentTool<any>[] =>
  createTools({
    projectId: "p1",
    userId: "u1",
    workspaceId: "w1",
    agentSessionId: "s1",
    executor: {} as Executor,
  });

describe("routeTurnTools", () => {
  it("routes simple greetings and conceptual Q&A with zero heavy schemas", () => {
    const allTools = fakeAllTools();
    expect(allTools.length).toBeGreaterThanOrEqual(40);

    for (const msg of ["hello", "hi!", "What is OpenTelemetry?", "How does a detector work?"]) {
      const plan = routeTurnTools({ message: msg, allTools });
      expect(plan.intent, msg).toBe("simple_qa");
      expect(plan.tools).toHaveLength(0);
      expect(plan.domains.size).toBe(0);
    }
  });

  it("routes trace debugging queries to compact trace/finding/sandbox subset without widgets or GitHub", () => {
    const allTools = fakeAllTools();
    const plan = routeTurnTools({
      message: "Why did trace abc123 error last hour?",
      allTools,
      traceId: "abc123",
    });

    const names = plan.tools.map((t) => t.name);
    expect(plan.intent).toBe("trace_debug");
    expect(names).toContain("list_traces");
    expect(names).toContain("get_finding_by_trace");
    expect(names).toContain("download_traces");
    expect(names).toContain("bash");
    expect(names).not.toContain("create_widget");
    expect(names).not.toContain("update_widget");
    expect(names).not.toContain("git_clone");
    expect(plan.domains.has("dashboards")).toBe(false);
    expect(plan.domains.has("github")).toBe(false);
  });

  it("attaches relevant dashboard/alert/GitHub tools via BM25 when asked", () => {
    const allTools = fakeAllTools();

    const widgetPlan = routeTurnTools({
      message: "Create a p95 latency chart widget on my dashboard",
      allTools,
    });
    expect(widgetPlan.intent).toBe("domain_query");
    expect(widgetPlan.tools.map((t) => t.name)).toContain("create_widget");
    expect(widgetPlan.domains.has("dashboards")).toBe(true);
    expect(widgetPlan.domains.has("writes")).toBe(true);

    const ghPlan = routeTurnTools({
      message: "Check github access and inspect commit on trace abc123",
      allTools,
      traceId: "abc123",
    });
    expect(ghPlan.tools.map((t) => t.name)).toContain("check_github_access");
    expect(ghPlan.tools.map((t) => t.name)).toContain("git_clone");
    expect(ghPlan.domains.has("github")).toBe(true);
  });
});
