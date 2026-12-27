import { describe, expect, it } from "vitest";
import {
  assembleCatalog,
  catalogId,
  catalogListEntry,
  decodeCatalogId,
  type CatalogInput,
  type CatalogManifest,
  type CatalogScore,
} from "./catalog";

const at = new Date("2026-12-20T12:00:00Z");
const empty = (): CatalogInput => ({
  manifests: [],
  scores: [],
  detectors: [],
  replays: [],
  replayCases: [],
});
const manifest = (descriptor: unknown, hash = "hash-a"): CatalogManifest => ({
  runId: "run1",
  evaluationId: "evaluation1",
  startedAt: at,
  descriptor,
  definitionHash: hash,
});
const score = (overrides: Partial<CatalogScore> = {}): CatalogScore => ({
  id: "score1",
  scorerName: "quality",
  scorerVersion: "v1",
  numericValue: 0,
  boolValue: null,
  stringValue: null,
  passed: false,
  error: null,
  explanation: "missed",
  createTime: at,
  runId: "run1",
  resultId: "result1",
  testCaseId: "case1",
  traceId: "trace1",
  resultStatus: "failed",
  owners: [{ key: "grade", name: "grade", version: "v1", definitionHash: "hash-a" }],
  ...overrides,
});

describe("source-aware scorer catalog", () => {
  it("keeps a multi-metric definition together, including manifest-only versions", () => {
    const data = empty();
    data.manifests = [
      manifest({
        name: "grade",
        key: "grade",
        version: "v1",
        scorer_type: "code",
        emitted_metrics: [{ name: "quality" }, { name: "format" }],
      }),
      manifest({ name: "grade", key: "grade", version: "v2" }, "hash-b"),
    ];
    data.scores = [score()];
    const [entry] = assembleCatalog("p1", data);
    expect(entry.key).toBe("grade");
    expect(entry.versions).toHaveLength(2);
    expect(entry.versions.find((v) => v.version === "v1")?.metrics.map((m) => m.name)).toEqual([
      "quality",
      "format",
    ]);
    expect(entry.results[0]).toMatchObject({
      value: 0,
      passed: false,
      attribution: "exact",
      definitionHash: "hash-a",
    });
    expect(entry.usageLinks.some((l) => l.href === "/projects/p1/evaluations/run1")).toBe(true);
  });

  it("uses per-run owners and marks ambiguous attribution instead of latest-wins assignment", () => {
    const data = empty();
    data.manifests = [
      manifest({ name: "first", version: "v1" }),
      manifest({ name: "second", version: "v1" }, "hash-b"),
    ];
    data.scores = [
      score({
        owners: [
          { key: "first", name: "first", version: "v1", definitionHash: "hash-a" },
          { key: "second", name: "second", version: "v1", definitionHash: "hash-b" },
        ],
      }),
    ];
    const entries = assembleCatalog("p1", data);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.results[0].attribution).toBe("ambiguous");
      expect(entry.results[0].definitionHash).toBeNull();
      expect(entry.warnings.join()).toContain("ambiguous");
    }
  });

  it("retains legacy result-only observations separately from similarly named definitions", () => {
    const data = empty();
    data.manifests = [manifest({ name: "quality", version: "v1" })];
    data.scores = [score({ owners: [], boolValue: false, numericValue: null })];
    const entries = assembleCatalog("p1", data);
    expect(entries).toHaveLength(2);
    const legacy = entries.find((e) => e.id === catalogId("quality", true))!;
    expect(legacy.method).toBe("unknown");
    expect(legacy.requiredInputs).toBeNull();
    expect(legacy.results[0]).toMatchObject({ value: false, attribution: "missing" });
    expect(legacy.sourceAvailable).toBe(false);
  });

  it("preserves reported versions/fingerprints and does not order v9 above v10 semantically", () => {
    const data = empty();
    data.manifests = [
      manifest({ name: "grade", version: "v1" }),
      manifest({ name: "grade", version: "v1" }, "changed"),
    ];
    const [entry] = assembleCatalog("p1", data);
    expect(entry.definitionCount).toBe(2);
    expect(entry.warnings.join()).toContain("same version");
    expect(entry.versions.every((v) => v.requiredInputs === null)).toBe(true);
  });

  it("separates SDK and detector names and retains deleted captured detector evidence", () => {
    const data = empty();
    data.manifests = [manifest({ name: "policy", version: "v1", scorer_type: "code" })];
    data.replays = [
      {
        id: "replay1",
        detectorId: "d1",
        detectorName: "policy",
        configurationHash: "captured1",
        configuration: { detector: { prompt: "Check policy", detectionModel: "model" } },
        status: "completed",
        createTime: at,
      },
    ];
    data.replayCases = [
      {
        id: "rc1",
        runId: "replay1",
        detectorId: "d1",
        configurationHash: "captured1",
        testCaseId: "c1",
        sourceTraceId: "trace1",
        status: "completed",
        decision: { identified: true, summary: "Issue found" },
        error: null,
        createTime: at,
      },
    ];
    const entries = assembleCatalog("p1", data);
    expect(entries.map((e) => e.source).sort()).toEqual(["detector", "sdk"]);
    const detector = entries.find((e) => e.source === "detector")!;
    expect(detector.sourceAvailable).toBe(false);
    expect(detector.warnings.join()).toContain("no longer exists");
    expect(detector.results[0]).toMatchObject({
      value: true,
      passed: null,
      definitionHash: "captured1",
    });
  });

  it("marks current detector configuration separately from historical production evidence", () => {
    const data = empty();
    data.detectors = [
      {
        id: "d1",
        name: "policy",
        prompt: "criteria",
        outputSchema: [],
        template: "blank",
        detectionModel: null,
        detectionProvider: null,
        detectionSource: null,
        updateTime: at,
      },
    ];
    const [entry] = assembleCatalog("p1", data);
    expect(entry.versions[0]).toMatchObject({
      provenance: "current",
      version: null,
      requiredInputs: ["trace"],
    });
    expect(entry.lastUsed).toBeNull();
    expect(entry.sourceAvailable).toBe(true);
    expect(entry.warnings.join()).toContain("historical production");
    expect(catalogListEntry(entry).versions[0].prompt).toBeNull();
  });

  it("never turns an explicit empty error into a successful observation", () => {
    const data = empty();
    data.scores = [score({ error: "", owners: [] })];
    expect(assembleCatalog("p1", data)[0].results[0].status).toBe("errored");
  });

  it("uses a scorer's own judgment rather than the case status or a missing value", () => {
    const data = empty();
    data.scores = [
      score({ resultStatus: "passed", passed: false }),
      score({ id: "empty", numericValue: null, passed: true, resultStatus: "passed" }),
    ];
    const results = assembleCatalog("p1", data)[0].results;
    expect(results.find((r) => r.id === "score1")).toMatchObject({
      status: "failed",
      passed: false,
    });
    expect(results.find((r) => r.id === "empty")).toMatchObject({
      status: "not_scored",
      passed: null,
      value: null,
    });
  });

  it("uses canonical safe identity segments and rejects malformed or mismatched identity shapes", () => {
    const id = catalogId("policy/@é");
    expect(decodeCatalogId(id)).toEqual({ key: "policy/@é", resultOnly: false });
    for (const bad of [
      "../",
      Buffer.from("{}").toString("base64url"),
      Buffer.from('["definition","",1]').toString("base64url"),
      id + "=",
    ])
      expect(decodeCatalogId(bad)).toBeNull();
  });
});
