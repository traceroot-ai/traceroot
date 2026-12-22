import { REGISTRY, toolAnnotations, type RegistryEntry } from "@traceroot-ai/tools";
import { describe, expect, it } from "vitest";
import {
  EXPOSED_TOOLS,
  EXPOSED_WRITE_TOOLS,
  NOT_ON_MCP,
  SERVER_LOCAL_TOOLS,
  exposedEntries,
  exposedWriteEntries,
  writeCoverageGaps,
} from "../exposure.js";

const entry = (overrides: Partial<RegistryEntry>): RegistryEntry => ({
  name: "thing",
  description: "",
  method: "get",
  path: "/x/{id}",
  inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  ...overrides,
});

describe("exposure map", () => {
  it("exposes the 24 reads, each a live registry tool", () => {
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

describe("write exposure", () => {
  const projectWrite = { approvalClass: "confirm", minRole: "MEMBER", tenancy: "project" } as const;

  it("exposes exactly the pinned three, each a project write that asks first and needs MEMBER", () => {
    expect([...EXPOSED_WRITE_TOOLS]).toEqual([
      "set_signal_status",
      "create_detector",
      "create_widget",
    ]);
    const entries = exposedWriteEntries();
    expect(entries.map((e) => e.name)).toEqual([...EXPOSED_WRITE_TOOLS]);
    for (const e of entries) {
      expect(e.policy).toEqual(projectWrite);
      expect(toolAnnotations(e).readOnlyHint).toBe(false);
    }
  });

  it("refuses at startup a write the registry does not have", () => {
    expect(() => exposedWriteEntries(REGISTRY, ["make_thing"])).toThrow(/not in the registry/);
  });

  it.each([
    ["a read", entry({ name: "get_thing" })],
    [
      "a delete",
      entry({ method: "delete", policy: { ...projectWrite, approvalClass: "approval" } }),
    ],
    [
      "a write that does not ask first",
      entry({ method: "post", policy: { ...projectWrite, approvalClass: "none" } }),
    ],
    [
      "a workspace write",
      entry({ method: "post", policy: { ...projectWrite, tenancy: "workspace" } }),
    ],
    ["an ADMIN write", entry({ method: "post", policy: { ...projectWrite, minRole: "ADMIN" } })],
    ["a write with no policy", entry({ method: "post" })],
  ])("refuses %s at startup", (_name, e) => {
    expect(() => exposedWriteEntries([e], [e.name])).toThrow(/not a project write/);
  });

  it("places every registry write in exactly one of the two lists, each refusal with a reason", () => {
    expect(writeCoverageGaps()).toEqual([]);
    const writes = REGISTRY.filter((e) => !toolAnnotations(e).readOnlyHint).map((e) => e.name);
    expect([...EXPOSED_WRITE_TOOLS, ...Object.keys(NOT_ON_MCP)].sort()).toEqual(writes.sort());
  });

  it("names a write left out, a write in both lists, a stale refusal and a missing reason", () => {
    const registry = [
      entry({ name: "make_a", method: "post", policy: projectWrite }),
      entry({ name: "make_b", method: "post", policy: projectWrite }),
      entry({ name: "make_c", method: "post", policy: projectWrite }),
      entry({ name: "get_d" }),
    ];
    expect(
      writeCoverageGaps(registry, ["make_a"], { make_a: "x", make_c: " ", get_d: "x", gone: "x" }),
    ).toEqual([
      "make_a: both exposed and in NOT_ON_MCP; keep it in one",
      "make_b: a registry write in neither EXPOSED_WRITE_TOOLS nor NOT_ON_MCP; place it",
      "make_c: in NOT_ON_MCP without a reason",
      "get_d: in NOT_ON_MCP but not a registry write",
      "gone: in NOT_ON_MCP but not a registry write",
    ]);
  });

  it("keeps the reads and the writes apart", () => {
    const reads = new Set<string>(EXPOSED_TOOLS);
    expect(EXPOSED_WRITE_TOOLS.filter((name) => reads.has(name))).toEqual([]);
  });
});
