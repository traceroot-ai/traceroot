import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("./client", () => ({ fetchTraceApi: vi.fn().mockResolvedValue({ fields: [] }) }));

import { fetchTraceApi } from "./client";
import { getFilterFields, getFilterValues, getMetadataKeys } from "./traces";

const mockFetch = vi.mocked(fetchTraceApi);

beforeEach(() => mockFetch.mockClear());

describe("filter meta API", () => {
  it("getFilterFields hits the filter-fields endpoint", async () => {
    await getFilterFields("p1");
    expect(mockFetch.mock.calls[0][0]).toBe("/projects/p1/traces/filter-fields");
  });

  it("getFilterValues encodes the field and omits the query when no window", async () => {
    await getFilterValues("p1", "model_name", undefined, undefined);
    expect(mockFetch.mock.calls[0][0]).toBe("/projects/p1/traces/filter-values/model_name");
  });

  it("getFilterValues appends an encoded start_after when present", async () => {
    await getFilterValues("p1", "model_name", "2026-06-01T00:00:00Z", undefined);
    expect(mockFetch.mock.calls[0][0]).toBe(
      "/projects/p1/traces/filter-values/model_name?start_after=2026-06-01T00%3A00%3A00Z",
    );
  });

  it("getFilterValues appends both bounds so options match the active window", async () => {
    await getFilterValues("p1", "model_name", "2026-06-01T00:00:00Z", "2026-06-02T00:00:00Z");
    expect(mockFetch.mock.calls[0][0]).toBe(
      "/projects/p1/traces/filter-values/model_name" +
        "?start_after=2026-06-01T00%3A00%3A00Z&end_before=2026-06-02T00%3A00%3A00Z",
    );
  });

  it("getMetadataKeys hits the metadata-keys endpoint with no query when no window", async () => {
    await getMetadataKeys("p1", undefined, undefined);
    expect(mockFetch.mock.calls[0][0]).toBe("/projects/p1/traces/metadata-keys");
  });

  it("getMetadataKeys appends both bounds so the keys match the active window", async () => {
    // Suggestions gathered outside the window the user is looking at would offer keys
    // that return zero rows the moment they are picked.
    await getMetadataKeys("p1", "2026-06-01T00:00:00Z", "2026-06-02T00:00:00Z");
    expect(mockFetch.mock.calls[0][0]).toBe(
      "/projects/p1/traces/metadata-keys" +
        "?start_after=2026-06-01T00%3A00%3A00Z&end_before=2026-06-02T00%3A00%3A00Z",
    );
  });

  it("getMetadataKeys appends a lone start_after", async () => {
    await getMetadataKeys("p1", "2026-06-01T00:00:00Z", undefined);
    expect(mockFetch.mock.calls[0][0]).toBe(
      "/projects/p1/traces/metadata-keys?start_after=2026-06-01T00%3A00%3A00Z",
    );
  });

  it("threads span_end into both discovery requests, but never sends the default", async () => {
    await getFilterValues(
      "p1",
      "model_name",
      "2026-06-01T00:00:00Z",
      "2026-06-02T00:00:00Z",
      undefined,
      "span_end",
    );
    expect(mockFetch.mock.calls[0][0]).toContain("span_time_basis=span_end");
    await getMetadataKeys(
      "p1",
      "2026-06-01T00:00:00Z",
      "2026-06-02T00:00:00Z",
      undefined,
      "span_end",
    );
    expect(mockFetch.mock.calls[1][0]).toContain("span_time_basis=span_end");
    await getFilterValues(
      "p1",
      "model_name",
      "2026-06-01T00:00:00Z",
      "2026-06-02T00:00:00Z",
      undefined,
      "span_start",
    );
    expect(mockFetch.mock.calls[2][0]).not.toContain("span_time_basis");
  });
});
