import { beforeEach, expect, it, vi } from "vitest";

vi.mock("./client", () => ({ fetchNextApi: vi.fn().mockResolvedValue({}) }));

import { fetchNextApi } from "./client";
import { ApiError } from "./errors";
import { createAccessKey } from "./access-keys";

beforeEach(() => {
  vi.mocked(fetchNextApi).mockClear();
});

function sentBody() {
  const init = vi.mocked(fetchNextApi).mock.calls[0][1] as RequestInit;
  return JSON.parse(init.body as string);
}

it("asks for an ingest key when no scope is given", async () => {
  await createAccessKey("p-1", "Production");
  expect(vi.mocked(fetchNextApi).mock.calls[0][0]).toBe("/projects/p-1/api-keys");
  expect(sentBody()).toEqual({ name: "Production", scope: "ingest" });
});

it("uses the dedicated route for read-only creation and returns the confirmed key", async () => {
  const response = { scope: "read", key: "test-key" };
  vi.mocked(fetchNextApi).mockResolvedValueOnce(response);
  await expect(createAccessKey("p-1", undefined, "read")).resolves.toEqual({ data: response });
  expect(vi.mocked(fetchNextApi).mock.calls[0][0]).toBe("/projects/p-1/api-keys/read-only");
  expect(sentBody()).toEqual({ name: null, scope: "read" });
});

it("explains a 405 on the read-only route without falling back to the collection", async () => {
  vi.mocked(fetchNextApi).mockRejectedValueOnce(new ApiError(405, "Unknown error"));
  await expect(createAccessKey("p-1", "Exports", "read")).rejects.toMatchObject({
    status: 405,
    message: "Read-only keys aren't available on this server yet. Reload the page and try again.",
  });
  expect(vi.mocked(fetchNextApi).mock.calls.map(([path]) => path)).toEqual([
    "/projects/p-1/api-keys/read-only",
  ]);
});

it.each([
  ["ingest", 405],
  ["read", 403],
] as const)("preserves the server error for %s scope and HTTP %s", async (scope, status) => {
  const error = new ApiError(status, "Original error");
  vi.mocked(fetchNextApi).mockRejectedValueOnce(error);
  await expect(createAccessKey("p-1", "Exports", scope)).rejects.toBe(error);
});

it.each([{}, { scope: "ingest" }, { scope: "admin" }])(
  "requires an explicit read scope before returning a read-only key",
  async (response) => {
    vi.mocked(fetchNextApi).mockResolvedValueOnce({ key: "test-key", ...response });
    await expect(createAccessKey("p-1", "Exports", "read")).rejects.toThrow(
      "The server did not confirm read-only access",
    );
    expect(fetchNextApi).toHaveBeenCalledTimes(1);
  },
);
