import { describe, expect, it } from "vitest";
import { EXPOSED_TOOLS } from "../src/exposure.js";
import { CASES, coverageGaps } from "./parity-cases.js";
import { runParityMock } from "./parity-mock.js";
import { runParity } from "./parity.js";

describe("parity harness against fixtures", () => {
  it("passes all 24 tools, 20 against the CLI and 4 against plain HTTP", async () => {
    const verdicts = await runParityMock();
    expect(verdicts.filter((v) => v.status !== "PASS")).toEqual([]);
    const tools = (baseline: string) =>
      new Set(verdicts.filter((v) => v.baseline === baseline).map((v) => v.tool));
    expect(tools("cli").size).toBe(20);
    expect(tools("http").size).toBe(4);
  }, 60_000);

  it("refuses an --only name that matches no tool", async () => {
    const options = { url: "http://127.0.0.1:1/mcp", key: "tr-x", host: "http://127.0.0.1:1" };
    await expect(runParity({ ...options, only: "get_trce" })).rejects.toThrow("matches no tool");
  });
});

describe("parity coverage", () => {
  it("has a case for every exposed tool and none for anything else", () => {
    expect(
      coverageGaps(
        EXPOSED_TOOLS,
        CASES.map((c) => c.tool),
      ),
    ).toEqual([]);
  });

  it("names an exposed tool with no verdict and a case for an unexposed tool", () => {
    expect(coverageGaps(["get_trace", "list_traces"], ["get_trace", "delete_trace"])).toEqual([
      "list_traces: exposed but has no parity verdict; add a case",
      "delete_trace: has a parity case but is not exposed",
    ]);
  });
});
