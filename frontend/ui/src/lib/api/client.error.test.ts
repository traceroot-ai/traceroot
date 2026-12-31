import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));

import { fetchTraceApi } from "./client";
import { ApiError } from "./errors";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("fetchTraceApi error classification", () => {
  it("throws ApiError carrying the HTTP status and backend detail", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ detail: "Trace not found" }),
      }),
    );

    const err = await fetchTraceApi("/x", {}, { id: "u1" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    expect((err as ApiError).message).toBe("Trace not found");
  });

  it("falls back to a generic message when the error body is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        json: () => Promise.reject(new Error("not json")),
      }),
    );

    const err = await fetchTraceApi("/x", {}, { id: "u1" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(502);
    expect((err as ApiError).message).toBe("Unknown error");
  });
});

it("never sends trace credentials to a network-path reference", async () => {
  vi.stubEnv("NEXT_PUBLIC_API_URL", "//untrusted.example.com");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(fetchTraceApi("/x", {}, { id: "u1" })).rejects.toThrow("NEXT_PUBLIC_API_URL");
  expect(fetch).not.toHaveBeenCalled();
});
