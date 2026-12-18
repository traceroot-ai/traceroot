import { beforeEach, expect, it, vi } from "vitest";

vi.mock("./client", () => ({ fetchNextApi: vi.fn().mockResolvedValue({}) }));

import { fetchNextApi } from "./client";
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

it("sends a read scope when asked for one", async () => {
  await createAccessKey("p-1", undefined, "read");
  expect(sentBody()).toEqual({ name: null, scope: "read" });
});
