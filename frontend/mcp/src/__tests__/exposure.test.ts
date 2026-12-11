import { REGISTRY, toolAnnotations, type RegistryEntry } from "@traceroot-ai/tools";
import { describe, expect, it } from "vitest";
import { EXPOSED_TOOLS, SERVER_LOCAL_TOOLS, exposedEntries } from "../exposure.js";

const entry = (overrides: Partial<RegistryEntry>): RegistryEntry => ({
  name: "thing",
  description: "",
  method: "get",
  path: "/x/{id}",
  inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  ...overrides,
});

describe("exposure map", () => {
  it("exposes the 24 milestone-1 tools, each a live registry tool", () => {
    expect(EXPOSED_TOOLS).toHaveLength(24);
    expect(new Set(EXPOSED_TOOLS).size).toBe(24);
    expect(exposedEntries().map((e) => e.name)).toEqual([...EXPOSED_TOOLS]);
  });

  it("exposes only GETs and the two annotated read-only POSTs", () => {
    const posts = exposedEntries().filter((e) => e.method !== "get");
    expect(posts.map((e) => e.name).sort()).toEqual(["run_sql", "run_widget_query"]);
    for (const e of exposedEntries()) {
      expect(toolAnnotations(e)).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it("fails on a name the registry does not have", () => {
    expect(() => exposedEntries(REGISTRY, ["no_such_tool"])).toThrow(/not in the registry/);
  });

  it("fails on a delete and a POST not marked readOnly", () => {
    const policy = { approvalClass: "none", minRole: "MEMBER", tenancy: "project" } as const;
    const del = entry({ name: "delete_thing", method: "delete", policy });
    const post = entry({ name: "make_thing", method: "post", policy });
    for (const e of [del, post]) {
      expect(() => exposedEntries([e], [e.name]), e.name).toThrow(/not annotated read-only/);
    }
  });

  it("keeps the server-local exception out of reach of registry tools", () => {
    const policy = { approvalClass: "none", minRole: "MEMBER", tenancy: "project" } as const;
    // A registry write cannot borrow the server-local name...
    const shadow = entry({ name: "submit_feedback", method: "post", policy });
    expect(() => exposedEntries([...REGISTRY, shadow])).toThrow(/server-local/);
    // ...and listing the server-local name does not make it a registry tool.
    expect(() => exposedEntries(REGISTRY, [...SERVER_LOCAL_TOOLS])).toThrow(/not in the registry/);
    expect(REGISTRY.map((e) => e.name)).not.toContain("submit_feedback");
  });
});
